import * as THREE from 'three';
import { FullscreenPass, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';

/**
 * Ground-Truth Ambient Occlusion (Jimenez et al. 2016), full resolution.
 *
 * Carves the millimetre-scale contact darkness that half-resolution GI cannot hold: grout seams,
 * inner corners, object bases. The result multiplies *indirect diffuse only*; sunlight is never
 * dirtied. A coloured multi-bounce curve keeps bright materials from turning sooty.
 */
const TRACE = COMMON + VIEW + NOISE + GBUFFER + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform float uAoRadius;
uniform int uAoSlices, uAoSteps;

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	float z = texelFetch( tLinear, px, 0 ).r;
	outColor = vec4( 1.0 );
	if ( z >= SKY_Z ) return;
	vec3 P = viewPosition( vUv, z ), V = normalize( - P );
	vec3 N = normalize( texelFetch( tNormal, px, 0 ).xyz );
	P += N * z * 0.0006;
	float pixels = uAoRadius * uProj[ 1 ][ 1 ] * 0.5 * uRes.y / z;
	if ( pixels < 1.2 ) return;
	pixels = min( pixels, uRes.y * 0.35 );
	vec2 xi = noise2( px, 30, uFrame );
	float visibility = 0.0;
	float n = float( uAoSteps );
	for ( int s = 0; s < uAoSlices; s ++ ) {
		float phi = ( float( s ) + xi.x ) * PI / float( uAoSlices );
		vec2 o = vec2( cos( phi ), sin( phi ) );
		vec3 dir = vec3( o, 0.0 );
		vec3 ortho = dir - dot( dir, V ) * V;
		vec3 axis = normalize( cross( ortho, V ) );
		vec3 projected = N - axis * dot( N, axis );
		float len = max( length( projected ), 1e-4 );
		float gamma = sign( dot( ortho, projected ) ) * acos( clamp( dot( projected, V ) / len, - 1.0, 1.0 ) );
		float low0 = cos( gamma + 0.5 * PI ), low1 = cos( gamma - 0.5 * PI );
		float h0 = low0, h1 = low1;
		for ( int i = 0; i < uAoSteps; i ++ ) {
			float t = ( float( i ) + fract( xi.y + float( s ) * 0.618 ) ) / n;
			vec2 d = o * ( t * t * pixels + 1.0 );
			for ( int side = 0; side < 2; side ++ ) {
				ivec2 q = px + ivec2( side == 0 ? d : - d );
				if ( q.x < 0 || q.y < 0 || q.x >= int( uRes.x ) || q.y >= int( uRes.y ) ) continue;
				vec3 delta = viewPosition( ( vec2( q ) + 0.5 ) * uInvRes, texelFetch( tLinear, q, 0 ).r ) - P;
				float dist = length( delta );
				float weight = saturate( 1.6 - 1.6 * dist / uAoRadius );
				float c = dot( delta / dist, V );
				if ( side == 0 ) h0 = max( h0, mix( low0, c, weight ) );
				else h1 = max( h1, mix( low1, c, weight ) );
			}
		}
		float a0 = - acos( clamp( h1, - 1.0, 1.0 ) ), a1 = acos( clamp( h0, - 1.0, 1.0 ) );
		float sg = sin( gamma ), cg = cos( gamma );
		visibility += len * 0.25 * ( ( cg + 2.0 * a0 * sg - cos( 2.0 * a0 - gamma ) ) + ( cg + 2.0 * a1 * sg - cos( 2.0 * a1 - gamma ) ) );
	}
	outColor = vec4( saturate( visibility / float( uAoSlices ) ) );
}`;

const BLUR = COMMON + VIEW + GBUFFER + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tAo;
void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	float z = texelFetch( tLinear, px, 0 ).r;
	outColor = vec4( 1.0 );
	if ( z >= SKY_Z ) return;
	vec3 N = texelFetch( tNormal, px, 0 ).xyz;
	vec3 P = viewPosition( vUv, z );
	float sum = 0.0, total = 0.0;
	for ( int y = - 1; y <= 2; y ++ ) for ( int x = - 1; x <= 2; x ++ ) {
		ivec2 q = clamp( px + ivec2( x, y ), ivec2( 0 ), ivec2( uRes ) - 1 );
		vec3 Q = viewPosition( ( vec2( q ) + 0.5 ) * uInvRes, texelFetch( tLinear, q, 0 ).r );
		float w = exp( - abs( dot( Q - P, N ) ) / ( 0.003 * z + 1e-4 ) );
		sum += texelFetch( tAo, q, 0 ).r * w;
		total += w;
	}
	outColor = vec4( sum / max( total, 1e-4 ) );
}`;

export class GTAOPass {

	constructor( width, height, uniformsIn ) {

		const options = { type: THREE.HalfFloatType, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
		this.raw = createTarget( width, height, options );
		this.target = createTarget( width, height, options );
		this.uniforms = uniforms( { uAoRadius: 0.35, uAoSlices: 2, uAoSteps: 5 } );
		this.trace = new FullscreenPass( 'gtao', TRACE, { ...uniformsIn, ...this.uniforms } );
		this.blur = new FullscreenPass( 'gtao-denoise', BLUR, { ...uniformsIn, tAo: { value: this.raw.texture } } );

	}

	render( renderer ) {

		this.trace.render( renderer, this.raw );
		this.blur.render( renderer, this.target );

	}

	setSize( width, height ) {

		this.raw.setSize( width, height );
		this.target.setSize( width, height );

	}

	dispose() {

		this.raw.dispose();
		this.target.dispose();
		this.trace.dispose();
		this.blur.dispose();

	}

}
