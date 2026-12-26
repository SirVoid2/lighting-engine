import * as THREE from 'three';
import { FullscreenPass, PingPong, createMRT, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE } from '../shaders/common.glsl.js';

/**
 * Spatio-temporal reconstruction for half-resolution irradiance.
 *   1  reproject last frame with motion vectors, reject taps whose plane or normal disagree
 *   2  accumulate: alpha = 1 / history length, so a still camera converges to the exact mean
 *   3  edge-stopping bilateral blur on spun, widening rings that narrows as history grows
 */

const TEMPORAL = COMMON + VIEW + /* glsl */`
in vec2 vUv;
layout( location = 0 ) out vec4 outColor;
layout( location = 1 ) out vec4 outMeta;      // history length, linear depth, octahedral view normal
uniform sampler2D tCurrent, tHistory, tMeta, tNormal, tMotion, tLinear;
uniform ivec2 uGiStride;
uniform mat4 uPrevView;
uniform float uMaxHistory, uReset;

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), full = px * uGiStride;
	vec2 uv = ( vec2( full ) + 0.5 ) * uInvRes;
	float z = texelFetch( tLinear, full, 0 ).r;
	vec4 current = texelFetch( tCurrent, px, 0 );
	if ( z >= 1.0e5 ) { outColor = vec4( 0.0, 0.0, 0.0, 1.0 ); outMeta = vec4( 0.0, z, 0.0, 0.0 ); return; }
	vec3 Nv = normalize( texelFetch( tNormal, full, 0 ).xyz );
	vec3 N = mat3( uInvView ) * Nv;
	vec3 P = ( uInvView * vec4( viewPosition( uv, z ), 1.0 ) ).xyz;
	float expected = - ( uPrevView * vec4( P, 1.0 ) ).z;
	vec2 size = vec2( textureSize( tHistory, 0 ) );
	vec2 prev = uv - texelFetch( tMotion, full, 0 ).xy;
	/* texel centres of the half-resolution grid sit on full-resolution pixel ( stride · i ) */
	vec2 grid = ( prev * uRes - 0.5 ) / vec2( uGiStride );
	ivec2 base = ivec2( floor( grid + 1e-3 ) );
	vec2 f = saturate( grid - vec2( base ) );
	vec4 sum = vec4( 0.0 );
	float weight = 0.0, history = 0.0;
	if ( uReset < 0.5 && prev.x > 0.0 && prev.y > 0.0 && prev.x < 1.0 && prev.y < 1.0 ) for ( int i = 0; i < 4; i ++ ) {
		ivec2 o = ivec2( i & 1, i >> 1 ), q = base + o;
		if ( q.x < 0 || q.y < 0 || q.x >= int( size.x ) || q.y >= int( size.y ) ) continue;
		vec4 m = texelFetch( tMeta, q, 0 );
		if ( abs( m.y - expected ) > 0.02 * expected + 0.02 ) continue;
		if ( dot( octDecode( m.zw ), N ) < 0.8 ) continue;
		float w = ( o.x == 1 ? f.x : 1.0 - f.x ) * ( o.y == 1 ? f.y : 1.0 - f.y ) + 1e-4;
		sum += texelFetch( tHistory, q, 0 ) * w;
		history += m.x * w;
		weight += w;
	}
	float n = weight > 0.01 ? min( history / weight, uMaxHistory ) : 0.0;
	vec4 past = weight > 0.01 ? sum / weight : current;
	outColor = sane( mix( past, current, 1.0 / ( n + 1.0 ) ) );
	outMeta = vec4( n + 1.0, z, octEncode( N ) );
}`;

const ATROUS = COMMON + VIEW + NOISE + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tInput, tMeta, tAo;
uniform ivec2 uGiStride;
uniform int uLevel;
uniform float uStrength;

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), size = textureSize( tInput, 0 );
	vec4 meta = texelFetch( tMeta, px, 0 ), centre = texelFetch( tInput, px, 0 );
	outColor = centre;
	if ( meta.y >= 1.0e5 || uStrength <= 0.0 ) return;

	/* Monte Carlo noise falls with 1/√n, so the blur does too. Close to an occluder the light changes
	   over centimetres: there the radius shrinks further, or contact shadows would be smeared flat. */
	float noise = inversesqrt( max( meta.x, 1.0 ) );
	float open = smoothstep( 0.35, 0.97, texelFetch( tAo, px * uGiStride, 0 ).r );
	float reach = 1.0 + 26.0 * uStrength * noise * mix( 0.12, 1.0, open );
	float radius = float( 1 << uLevel );
	if ( radius > reach ) return;

	float lumC = luma( centre.rgb );
	if ( uLevel == 0 ) {
		float mean = 0.0, square = 0.0;
		for ( int i = 0; i < 8; i ++ ) {
			ivec2 o = ivec2( i < 3 ? i - 1 : i < 5 ? ( i - 3 ) * 2 - 1 : i - 6, i < 3 ? - 1 : i < 5 ? 0 : 1 );
			float l = luma( texelFetch( tInput, clamp( px + o, ivec2( 0 ), size - 1 ), 0 ).rgb );
			mean += l * 0.125; square += l * l * 0.125;
		}
		/* a lone spark brighter than its whole neighbourhood is a sampling accident, not light */
		float limit = mean + 1.2 * sqrt( max( square - mean * mean, 0.0 ) );
		centre.rgb *= mix( 1.0, min( 1.0, limit / max( lumC, 1e-6 ) ), saturate( 4.0 * noise - 0.4 ) );
		lumC = max( luma( centre.rgb ), mean * saturate( 2.0 * noise ) );
	}

	vec3 N = octDecode( meta.zw );
	vec3 P = ( uInvView * vec4( viewPosition( ( vec2( px * uGiStride ) + 0.5 ) * uInvRes, meta.y ), 1.0 ) ).xyz;
	float footprint = meta.y * uInvRes.y * float( uGiStride.y ) * radius * 1.4 / uProj[ 1 ][ 1 ];
	/* accept differences this pixel's own noise could explain, stop at anything larger */
	float root = sqrt( lumC + 1e-6 ), sigma = root * ( 1.1 * noise + 0.04 ) + 1e-4;
	float trust = 1.0 - smoothstep( 0.4, 0.9, noise );
	vec4 sum = centre;
	float total = 1.0;

	/* eight taps on two rings, spun per pixel and frame: no regular kernel, no printed grid */
	float spin = noise1( px, 80 + uLevel, uFrame ) * TAU;
	for ( int i = 0; i < 8; i ++ ) {
		float a = spin + float( i ) * 2.399963, r = min( radius * ( i < 4 ? 1.05 : 1.95 ), reach );
		ivec2 q = px + ivec2( round( vec2( cos( a ), sin( a ) ) * r ) );
		if ( q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y ) continue;
		vec4 m = texelFetch( tMeta, q, 0 );
		if ( m.y >= 1.0e5 ) continue;
		vec3 Q = ( uInvView * vec4( viewPosition( ( vec2( q * uGiStride ) + 0.5 ) * uInvRes, m.y ), 1.0 ) ).xyz;
		vec4 c = texelFetch( tInput, q, 0 );
		float plane = abs( dot( Q - P, N ) ) / ( footprint + 1e-4 );
		float facing = pow( saturate( dot( octDecode( m.zw ), N ) ), 24.0 );
		float light = abs( sqrt( luma( c.rgb ) + 1e-6 ) - root ) / sigma;
		float w = ( i < 4 ? 0.9 : 0.55 ) * facing * exp( - plane * plane * 0.7 - light * trust );
		sum += c * w;
		total += w;
	}
	outColor = sum / total;
}`;

export class Denoiser {

	/** @param {THREE.Texture} occlusion  Full-resolution AO of the same frame; it marks where detail lives. */
	constructor( width, height, scale, view, occlusion ) {

		this.scale = scale;
		const nearest = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
		const w = width * scale, h = height * scale;
		this.history = new PingPong( () => createMRT( w, h, 2, { ...nearest, type: THREE.FloatType } ) );
		this.blur = new PingPong( () => createTarget( w, h, nearest ) );
		this.uniforms = uniforms( { tCurrent: null, tHistory: null, tMeta: null, uMaxHistory: 255, uReset: 1 } );
		this.filter = uniforms( { tInput: null, tMeta: null, uLevel: 0, uStrength: 0.8 } );
		this.temporal = new FullscreenPass( 'gi-temporal', TEMPORAL, { ...view, ...this.uniforms } );
		this.atrous = new FullscreenPass( 'gi-atrous', ATROUS, { ...view, ...this.filter, tAo: { value: occlusion } } );
		this.reset = true;

	}

	get texture() {

		return this.output;

	}

	/** Forget most of the past, e.g. after a light changed. */
	invalidate() {

		this.reset = true;

	}

	render( renderer, input, { strength, maxHistory } ) {

		const u = this.uniforms;
		u.tCurrent.value = input;
		u.tHistory.value = this.history.read.textures[ 0 ];
		u.tMeta.value = this.history.read.textures[ 1 ];
		u.uMaxHistory.value = this.reset ? 0 : maxHistory;
		u.uReset.value = 0;
		if ( this.fresh !== false ) { u.uReset.value = 1; this.fresh = false; }
		this.reset = false;
		this.temporal.render( renderer, this.history.write );
		this.history.swap();

		const f = this.filter;
		f.tMeta.value = this.history.read.textures[ 1 ];
		f.uStrength.value = strength;
		let source = this.history.read.textures[ 0 ];
		for ( let i = 0; i < 5; i ++ ) {

			f.tInput.value = source;
			f.uLevel.value = i;
			this.atrous.render( renderer, this.blur.write );
			this.blur.swap();
			source = this.blur.read.texture;

		}

		this.output = source;

	}

	setSize( width, height, scale = this.scale ) {

		this.scale = scale;
		this.history.setSize( width * scale, height * scale );
		this.blur.setSize( width * scale, height * scale );
		this.fresh = true;

	}

	dispose() {

		this.history.dispose();
		this.blur.dispose();
		this.temporal.dispose();
		this.atrous.dispose();

	}

}
