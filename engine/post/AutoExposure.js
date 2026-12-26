import * as THREE from 'three';
import { FullscreenPass, PingPong, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW } from '../shaders/common.glsl.js';

/**
 * Camera iris. Centre-weighted log-average metering on a jittered 40 × 24 grid, then an exponential
 * adaptation whose reach is limited by `minEV` / `maxEV`. Lives entirely on the GPU: the adapted
 * scene EV is a 1 × 1 texture, so there is never a read-back stall.
 *
 * EV 0 means "the scene average already sits at the metering target (0.25)".
 */
const FRAGMENT = COMMON + VIEW + /* glsl */`
out vec4 outColor;
/* log2( 0.25 ): a touch above middle grey, the way architecture is usually exposed */
const float METER_TARGET = - 2.0;
uniform sampler2D tColor, tPrevious;
uniform float uMinEV, uMaxEV, uRate, uAuto, uManualEV;
uniform ivec2 uGrid;
void main() {
	if ( uAuto < 0.5 ) { outColor = vec4( uManualEV ); return; }
	vec2 jitter = fract( vec2( float( uFrame ) ) * vec2( 0.7548776662, 0.5698402910 ) );
	float sum = 0.0, total = 0.0;
	for ( int y = 0; y < uGrid.y; y ++ ) for ( int x = 0; x < uGrid.x; x ++ ) {
		vec2 uv = ( vec2( x, y ) + jitter ) / vec2( uGrid );
		vec2 d = uv - 0.5;
		float w = 0.25 + exp( - dot( d, d ) * 7.0 );
		sum += log2( clamp( luma( textureLod( tColor, uv, 0.0 ).rgb ), 1e-6, 60.0 ) ) * w;
		total += w;
	}
	float ev = clamp( sum / total - METER_TARGET, uMinEV, uMaxEV );
	float previous = texelFetch( tPrevious, ivec2( 0 ), 0 ).r;
	outColor = vec4( uRate >= 1.0 ? ev : mix( previous, ev, uRate ) );
}`;

export class AutoExposure {

	constructor( view ) {

		const options = { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
		this.targets = new PingPong( () => createTarget( 1, 1, options ) );
		this.uniforms = uniforms( { tColor: null, tPrevious: null, uMinEV: - 6, uMaxEV: 6, uRate: 1, uAuto: 1, uManualEV: 0, uGrid: new THREE.Vector2( 40, 24 ) } );
		this.pass = new FullscreenPass( 'auto-exposure', FRAGMENT, { ...view, ...this.uniforms } );
		this.snap = 3;

	}

	get texture() {

		return this.targets.read.texture;

	}

	render( renderer, colorTexture, config, delta ) {

		const u = this.uniforms;
		u.tColor.value = colorTexture;
		u.tPrevious.value = this.targets.read.texture;
		u.uAuto.value = config.auto ? 1 : 0;
		u.uManualEV.value = config.manualEV;
		u.uMinEV.value = Math.min( config.minEV, config.maxEV );
		u.uMaxEV.value = Math.max( config.minEV, config.maxEV );
		u.uRate.value = this.snap > 0 ? 1 : 1 - Math.exp( - Math.min( delta, 0.1 ) * config.speed );
		this.snap = Math.max( 0, this.snap - 1 );
		this.pass.render( renderer, this.targets.write );
		this.targets.swap();

	}

	/** Skip the fade and expose correctly at once (scene cuts, first frame). */
	jump() {

		this.snap = 3;

	}

	dispose() {

		this.targets.dispose();
		this.pass.dispose();

	}

}
