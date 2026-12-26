import { FullscreenPass, createTarget, uniforms } from '../core/Pass.js';
import { COMMON } from '../shaders/common.glsl.js';

/**
 * Optical bloom: only light above the HDR threshold scatters inside the lens. Six-level
 * down/up-sample chain, so highlights glow with a long smooth tail and nothing else is hazed.
 */
const LEVELS = 6;

const PREFILTER = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tInput, tExposure;
uniform float uThreshold, uEV;
void main() {
	float exposure = exp2( uEV - texelFetch( tExposure, ivec2( 0 ), 0 ).r );
	vec2 px = 1.0 / vec2( textureSize( tInput, 0 ) );
	vec3 sum = vec3( 0.0 ); float total = 0.0;
	for ( int i = 0; i < 4; i ++ ) {
		vec2 o = ( vec2( i & 1, i >> 1 ) * 2.0 - 1.0 ) * px;
		vec3 c = min( textureLod( tInput, vUv + o, 0.0 ).rgb * exposure, vec3( 400.0 ) );
		float w = 1.0 / ( 1.0 + maxOf( c ) );
		sum += c * w; total += w;
	}
	vec3 c = sum / total;
	float peak = maxOf( c ), knee = uThreshold * 0.35;
	float soft = clamp( peak - uThreshold + knee, 0.0, 2.0 * knee );
	soft = soft * soft / ( 4.0 * knee + 1e-4 );
	outColor = vec4( c * max( soft, peak - uThreshold ) / max( peak, 1e-4 ), 1.0 );
}`;

const DOWN = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tInput;
void main() {
	vec2 p = 1.0 / vec2( textureSize( tInput, 0 ) );
	vec3 s = textureLod( tInput, vUv, 0.0 ).rgb * 0.125;
	for ( int i = 0; i < 4; i ++ ) {
		vec2 d = vec2( i & 1, i >> 1 ) * 2.0 - 1.0;
		s += textureLod( tInput, vUv + d * p, 0.0 ).rgb * 0.125;
		s += textureLod( tInput, vUv + d * p * 2.0, 0.0 ).rgb * 0.03125;
		s += textureLod( tInput, vUv + ( i < 2 ? vec2( d.x, 0.0 ) : vec2( 0.0, d.x ) ) * p * 2.0, 0.0 ).rgb * 0.0625;
	}
	outColor = vec4( s, 1.0 );
}`;

const UP = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tInput, tBase;
uniform float uSpread;
void main() {
	vec2 p = 1.0 / vec2( textureSize( tInput, 0 ) );
	vec3 s = textureLod( tInput, vUv, 0.0 ).rgb * 4.0;
	s += ( textureLod( tInput, vUv + vec2( p.x, 0.0 ), 0.0 ).rgb + textureLod( tInput, vUv - vec2( p.x, 0.0 ), 0.0 ).rgb + textureLod( tInput, vUv + vec2( 0.0, p.y ), 0.0 ).rgb + textureLod( tInput, vUv - vec2( 0.0, p.y ), 0.0 ).rgb ) * 2.0;
	s += textureLod( tInput, vUv + p, 0.0 ).rgb + textureLod( tInput, vUv - p, 0.0 ).rgb + textureLod( tInput, vUv + vec2( p.x, - p.y ), 0.0 ).rgb + textureLod( tInput, vUv + vec2( - p.x, p.y ), 0.0 ).rgb;
	outColor = vec4( mix( textureLod( tBase, vUv, 0.0 ).rgb, s / 16.0, uSpread ), 1.0 );
}`;

export class Bloom {

	constructor( width, height ) {

		this.down = [];
		this.up = [];
		for ( let i = 0; i < LEVELS; i ++ ) { this.down.push( createTarget( 1, 1 ) ); if ( i < LEVELS - 1 ) this.up.push( createTarget( 1, 1 ) ); }
		this.prefilter = new FullscreenPass( 'bloom-threshold', PREFILTER, uniforms( { tInput: null, tExposure: null, uThreshold: 1.25, uEV: 0 } ) );
		this.reduce = new FullscreenPass( 'bloom-down', DOWN, uniforms( { tInput: null } ) );
		this.expand = new FullscreenPass( 'bloom-up', UP, uniforms( { tInput: null, tBase: null, uSpread: 0.62 } ) );
		this.setSize( width, height );

	}

	get texture() {

		return this.up[ 0 ].texture;

	}

	render( renderer, colorTexture, exposureTexture, ev, config ) {

		const p = this.prefilter.uniforms;
		p.tInput.value = colorTexture;
		p.tExposure.value = exposureTexture;
		p.uThreshold.value = config.threshold;
		p.uEV.value = ev;
		this.prefilter.render( renderer, this.down[ 0 ] );

		for ( let i = 1; i < LEVELS; i ++ ) {

			this.reduce.uniforms.tInput.value = this.down[ i - 1 ].texture;
			this.reduce.render( renderer, this.down[ i ] );

		}

		for ( let i = LEVELS - 2; i >= 0; i -- ) {

			this.expand.uniforms.tInput.value = i === LEVELS - 2 ? this.down[ i + 1 ].texture : this.up[ i + 1 ].texture;
			this.expand.uniforms.tBase.value = this.down[ i ].texture;
			this.expand.render( renderer, this.up[ i ] );

		}

	}

	setSize( width, height ) {

		for ( let i = 0; i < LEVELS; i ++ ) {

			const w = Math.max( 1, width >> ( i + 1 ) ), h = Math.max( 1, height >> ( i + 1 ) );
			this.down[ i ].setSize( w, h );
			this.up[ i ]?.setSize( w, h );

		}

	}

	dispose() {

		for ( const target of [ ...this.down, ...this.up ] ) target.dispose();
		for ( const pass of [ this.prefilter, this.reduce, this.expand ] ) pass.dispose();

	}

}
