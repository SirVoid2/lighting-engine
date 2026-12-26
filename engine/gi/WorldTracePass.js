import * as THREE from 'three';
import { FullscreenPass, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { LTC } from '../shaders/brdf.glsl.js';
import { BVH, PROBES, LIGHTS, HIT_RADIANCE } from '../shaders/tracing.glsl.js';
import { SCREEN_RAY } from './SSGIPass.js';

/**
 * Off-screen directional bounce.
 *
 * Continues the rays SSGI could not answer: through the scene BVH, out of windows into the baked
 * sky, up to ceilings and under arches. Sky portals (RectAreaLight with userData.portal) are
 * importance-sampled and combined with the hemisphere rays by the balance heuristic, so a small
 * skylight in a dark room converges as quickly as an open field.
 *
 * Alpha carries the stochastic visibility of rectangle and point lights (soft area shadows).
 */
const FRAGMENT = COMMON + VIEW + NOISE + GBUFFER + SKY + SHADOWS + SPOT_SHADOWS + LTC + BVH + PROBES + LIGHTS + HIT_RADIANCE + SCREEN_RAY + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tScreen;
uniform ivec2 uGiStride;
uniform int uWorldRays, uPortalCount, uMirrorSteps;
uniform float uGlare;
uniform vec4 uPortalA[ 4 ], uPortalU[ 4 ], uPortalV[ 4 ];
uniform vec4 uOffscreen;       // rgb tint, a intensity of light arriving from below
uniform float uSkyDiffuse, uUseScreen, uMaxRadiance;

float portalPdf( vec3 P, vec3 rd ) {
	float pdf = 0.0;
	for ( int i = 0; i < uPortalCount; i ++ ) {
		vec3 hu = uPortalU[ i ].xyz, hv = uPortalV[ i ].xyz;
		vec3 n = normalize( cross( hu, hv ) );
		float c = dot( rd, n );
		if ( abs( c ) < 1e-4 ) continue;
		float t = dot( uPortalA[ i ].xyz - P, n ) / c;
		if ( t <= 0.0 ) continue;
		vec3 q = P + rd * t - uPortalA[ i ].xyz;
		if ( abs( dot( q, hu ) ) > dot( hu, hu ) || abs( dot( q, hv ) ) > dot( hv, hv ) ) continue;
		pdf += t * t / ( uPortalA[ i ].w * abs( c ) );
	}
	return pdf;
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), full = px * uGiStride;
	vec2 uv = ( vec2( full ) + 0.5 ) * uInvRes;
	float z = texelFetch( tLinear, full, 0 ).r;
	outColor = vec4( 0.0, 0.0, 0.0, 1.0 );
	if ( z >= SKY_Z ) return;
	outColor.rgb = texelFetch( tScreen, px, 0 ).rgb * uUseScreen;

	vec3 Pv = viewPosition( uv, z );
	mat3 toWorld = mat3( uInvView );
	vec3 Nv = normalize( texelFetch( tNormal, full, 0 ).xyz ), Gv = octDecode( texelFetch( tMotion, full, 0 ).zw );
	vec3 N = toWorld * Nv, G = toWorld * Gv;
	vec3 P = ( uInvView * vec4( Pv, 1.0 ) ).xyz + G * ( 0.002 + 0.0015 * z );

	vec3 E = vec3( 0.0 );
	float shadowed = 0.0, unshadowed = 0.0;
	int total = uWorldRays + uPortalCount + uLightCount;

	for ( int r = 0; r < total; r ++ ) {
		vec3 rd; float tMax = 1.0e4, weight = 0.0; bool any = true;
		int portal = r - uWorldRays, light = portal - uPortalCount;

		if ( r < uWorldRays ) {
			int n = uFrame * uWorldRays + r;
			vec3 dv = cosineDirection( Nv, noise2( px, 10, n ) );
			rd = toWorld * dv;
			if ( dot( rd, G ) <= 0.01 ) continue;
			vec2 h; float t;
			if ( uUseScreen > 0.5 && screenRay( Pv + Gv * 0.003 * z, dv, noise1( px, 12, n ), h, t ) ) continue;
			any = false;
		} else if ( light < 0 ) {
			vec2 u = noise2( px, 14 + portal * 2, uFrame ) * 2.0 - 1.0;
			vec3 d = uPortalA[ portal ].xyz + uPortalU[ portal ].xyz * u.x + uPortalV[ portal ].xyz * u.y - P;
			rd = normalize( d );
			if ( dot( rd, N ) <= 0.0 || dot( rd, G ) <= 0.01 ) continue;
		} else {
			int type = int( uLightA[ light ].w );
			if ( type == 0 ) continue;
			vec2 u = noise2( px, 24 + light * 2, uFrame ) * 2.0 - 1.0;
			vec3 c = uLightA[ light ].xyz, target;
			if ( type == 2 ) {
				if ( dot( P - c, uLightB[ light ].xyz ) <= 0.0 ) continue;
				target = c + uLightD[ light ].xyz * u.x + uLightE[ light ].xyz * u.y;
				weight = luma( uLightC[ light ].rgb ) * ltcRect( N, normalize( uCamPos - P ), P, mat3( 1.0 ), c, uLightD[ light ].xyz, uLightE[ light ].xyz );
			} else {
				target = c + normalize( vec3( u, noise1( px, 60 + light, uFrame ) * 2.0 - 1.0 ) + 1e-4 ) * uLightD[ light ].x;
				vec3 d = c - P;
				weight = luma( uLightC[ light ].rgb ) * max( dot( N, normalize( d ) ), 0.0 ) * inverseSquare( dot( d, d ) );
			}
			if ( weight <= 0.0 ) continue;
			vec3 d = target - P;
			/* stop short of a bulb's own glass */
			tMax = type == 1 ? length( c - P ) - 1.8 * uLightD[ light ].x * uLightD[ light ].w - 0.02 : length( d ) - 0.02;
			rd = normalize( d );
			unshadowed += weight;
			if ( dot( rd, G ) <= 0.0 ) continue;
		}

		/* a metal in the way passes the ray on like the mirror it is: that is what fills the shadow under a brass ball */
		RayHit hit;
		bool found = false;
		vec3 from = P, aim = rd, carry = vec3( 1.0 );
		for ( int i = 0; i < uMirrorSteps; i ++ ) {
			found = traceBvh( from, aim, tMax, any, hit );
			if ( ! found || any || hit.back || i + 1 == uMirrorSteps || bvhMaterial( hit.mat, 1 ).a < 0.5 ) break;
			carry *= bvhMaterial( hit.mat, 0 ).rgb;
			from += aim * hit.t + hit.n * 0.003;
			aim = reflect( aim, hit.n );
		}
		bool mirrored = carry.r < 1.0;

		if ( light >= 0 ) { if ( ! found ) shadowed += weight; continue; }

		float cosine = max( dot( N, rd ), 0.0 );
		vec3 bounce = mix( vec3( 1.0 ), uOffscreen.rgb * uOffscreen.a, 1.0 - smoothstep( - 0.35, 0.15, rd.y ) );
		if ( ! found ) {
			vec3 L = min( sampleSky( aim, 0.65 * uMieG ) * uSkyDiffuse, vec3( mirrored ? min( uGlare, uMaxRadiance ) : uMaxRadiance ) ) * carry;
			E += L * cosine / max( float( uWorldRays ) * cosine * INV_PI + ( mirrored ? 0.0 : portalPdf( P, rd ) ), 1e-5 );
			continue;
		}
		if ( any || hit.back ) continue;

		vec4 m = bvhMaterial( hit.mat, 0 ), e = bvhMaterial( hit.mat, 1 );
		vec3 Q = from + aim * hit.t;
		vec3 L;
		vec4 c = uViewProj * vec4( Q, 1.0 );
		vec2 quv = c.xy / c.w * 0.5 + 0.5;
		bool onScreen = c.w > 0.05 && all( greaterThan( quv, vec2( 0.002 ) ) ) && all( lessThan( quv, vec2( 0.998 ) ) );
		if ( onScreen && abs( texelFetch( tLinear, ivec2( quv * uRes ), 0 ).r - c.w ) < 0.012 * c.w + 0.01 ) L = textureLod( tBounce, quv, 2.0 ).rgb;
		else L = hitRadiance( Q, hit.n, - aim, m.rgb, e.rgb );
		E += min( L, vec3( uMaxRadiance ) ) * carry * bounce * PI / float( uWorldRays );
	}

	outColor.rgb += E;
	outColor.a = unshadowed > 0.0 ? shadowed / unshadowed : 1.0;
}`;

/** Fallback when no BVH exists: sky harmonics from above, ground bounce from below, probe volume if any. */
const HEMISPHERE = COMMON + VIEW + GBUFFER + SKY + PROBES + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tScreen;
uniform ivec2 uGiStride;
uniform vec4 uOffscreen;
uniform float uSkyDiffuse, uUseScreen;
void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), full = px * uGiStride;
	vec2 uv = ( vec2( full ) + 0.5 ) * uInvRes;
	float z = texelFetch( tLinear, full, 0 ).r;
	outColor = vec4( 0.0, 0.0, 0.0, 1.0 );
	if ( z >= SKY_Z ) return;
	vec3 N = mat3( uInvView ) * normalize( texelFetch( tNormal, full, 0 ).xyz );
	vec3 P = ( uInvView * vec4( viewPosition( uv, z ), 1.0 ) ).xyz;
	vec4 p = sampleProbes( P, N, normalize( uCamPos - P ) );
	vec3 sky = skyIrradiance( N ) * uSkyDiffuse * mix( vec3( 1.0 ), uOffscreen.rgb * uOffscreen.a, 1.0 - smoothstep( - 0.6, 0.2, N.y ) );
	outColor.rgb = mix( sky, p.rgb, p.a ) + texelFetch( tScreen, px, 0 ).rgb * uUseScreen * 0.6;
}`;

export class WorldTracePass {

	constructor( width, height, scale, uniformsIn, screenTexture ) {

		this.scale = scale;
		this.target = createTarget( width * scale, height * scale, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.uniforms = uniforms( {
			uWorldRays: 2, uMirrorSteps: 2, uOffscreen: new THREE.Vector4( 1, 1, 1, 1 ), uSkyDiffuse: 1, uUseScreen: 1, uMaxRadiance: 12, tScreen: screenTexture
		} );
		const all = { ...uniformsIn, ...this.uniforms };
		this.world = new FullscreenPass( 'world-gi', FRAGMENT, all );
		this.hemisphere = new FullscreenPass( 'hemisphere-gi', HEMISPHERE, all );

	}

	render( renderer, traced ) {

		( traced ? this.world : this.hemisphere ).render( renderer, this.target );

	}

	setSize( width, height, scale = this.scale ) {

		this.scale = scale;
		this.target.setSize( Math.max( 1, width * scale | 0 ), Math.max( 1, height * scale | 0 ) );

	}

	dispose() {

		this.target.dispose();
		this.world.dispose();
		this.hemisphere.dispose();

	}

}
