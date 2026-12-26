import * as THREE from 'three';
import { FullscreenPass, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';

/**
 * Screen-Space Ray-Traced Global Illumination.
 *
 * Sixteen cosine-weighted hemisphere rays per pixel march through the depth *and* thickness
 * buffers. Whatever sunlit surface a ray lands on contributes its real, textured radiance, which is
 * what makes warm stone tint a white ceiling. Rays that leave the screen, slip behind an object or
 * travel further than `gi.maxDistance` are finished in world space by `WorldTracePass`.
 */

/** Shared by SSGI and the world pass so both agree on which rays the screen has already answered. */
export const SCREEN_RAY = /* glsl */`
uniform sampler2D tBounce;          // radiance leaving every visible surface, mip-mapped
uniform float uSsgiDistance;
uniform int uSsgiSteps;

bool screenRay( vec3 Pv, vec3 Dv, float jitter, out vec2 hitUv, out float hitT ) {
	hitUv = vec2( 0.0 ); hitT = 0.0;
	float reach = uSsgiDistance;
	if ( Dv.z > 0.0 ) reach = min( reach, ( - Pv.z - 0.06 ) / Dv.z );
	if ( reach <= 0.0 ) return false;
	float n = float( uSsgiSteps );
	for ( int i = 0; i < uSsgiSteps; i ++ ) {
		float x = ( float( i ) + jitter ) / n;
		float t = reach * x * x + 0.004 * - Pv.z;
		vec3 q = Pv + Dv * t;
		vec4 c = uProj * vec4( q, 1.0 );
		vec2 uv = c.xy / c.w * 0.5 + 0.5;
		if ( uv.x <= 0.0 || uv.y <= 0.0 || uv.x >= 1.0 || uv.y >= 1.0 ) return false;
		ivec2 px = ivec2( uv * uRes );
		vec2 z = texelFetch( tLinear, px, 0 ).rg;
		float behind = - q.z - z.x;
		if ( behind > 0.0015 * z.x + 0.002 && behind < clamp( z.y - z.x, 0.03, 0.6 ) + t * 0.05 ) {
			vec3 n2 = texelFetch( tNormal, px, 0 ).xyz;
			if ( dot( n2, Dv ) > 0.08 ) return false;
			hitUv = uv;
			hitT = t;
			return true;
		}
	}
	return false;
}

vec3 screenRadiance( vec2 uv, float t, float z ) {
	return textureLod( tBounce, uv, clamp( log2( 1.0 + t * 26.0 / max( z, 0.2 ) ), 0.0, 5.0 ) ).rgb;
}
`;

const SOURCE = COMMON + VIEW + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tAlbedo, tEmissive, tMotion, tDirect, tIndirect, tReflection;
uniform float uHistory, uGlare;
void main() {
	vec3 direct = textureLod( tDirect, vUv, 0.0 ).rgb;
	ivec2 px = ivec2( vUv * uRes );
	vec4 a = texelFetch( tAlbedo, px, 0 );
	float metal = clamp( a.a, 0.0, 1.0 );
	/* a light panel's face is left out: its light already arrives as direct light */
	vec3 glow = a.a < - 0.5 ? vec3( 0.0 ) : texelFetch( tEmissive, px, 0 ).rgb;
	vec2 motion = texelFetch( tMotion, px, 0 ).xy;
	vec3 E = textureLod( tIndirect, vUv - motion, 0.0 ).rgb * uHistory;
	/* metals have no diffuse colour, yet they pass light on: what they mirror is what they give. The glare of
	   sun or moon counts no more than a white sheet would: found by one ray in hundreds, it could only leave dots */
	vec3 mirrored = textureLod( tReflection, vUv - motion, 0.0 ).rgb * uHistory;
	mirrored *= min( 1.0, uGlare / max( maxOf( mirrored ), 1e-8 ) );
	vec3 passed = mix( E * INV_PI, mirrored, metal );
	outColor = vec4( min( direct + glow + a.rgb * passed, vec3( 40.0 ) ), 1.0 );
}`;

const TRACE = COMMON + VIEW + NOISE + GBUFFER + SCREEN_RAY + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform int uSsgiRays;
uniform ivec2 uGiStride;

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	ivec2 full = px * uGiStride;
	vec2 uv = ( vec2( full ) + 0.5 ) * uInvRes;
	float z = texelFetch( tLinear, full, 0 ).r;
	if ( z >= SKY_Z ) { outColor = vec4( 0.0 ); return; }
	vec3 Pv = viewPosition( uv, z );
	vec3 Nv = normalize( texelFetch( tNormal, full, 0 ).xyz );
	vec3 Gv = octDecode( texelFetch( tMotion, full, 0 ).zw );
	vec3 sum = vec3( 0.0 );
	for ( int i = 0; i < uSsgiRays; i ++ ) {
		int n = uFrame * uSsgiRays + i;
		vec3 d = cosineDirection( Nv, noise2( px, 0, n ) );
		if ( dot( d, Gv ) <= 0.01 ) continue;
		vec2 hit; float t;
		if ( screenRay( Pv + Gv * 0.003 * z, d, noise1( px, 2, n ), hit, t ) ) sum += screenRadiance( hit, t, z );
	}
	outColor = vec4( sum * PI / float( uSsgiRays ), 1.0 );
}`;

export class SSGIPass {

	/** `tReflection` is last frame's filtered reflection; the engine binds it. */
	constructor( width, height, scale, uniformsIn ) {

		const mip = { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter };
		this.scale = scale;
		this.bounce = createTarget( width >> 1, height >> 1, mip );
		this.target = createTarget( width * scale, height * scale, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.uniforms = { ...uniforms( { uSsgiDistance: 4, uSsgiSteps: 12, uSsgiRays: 16, uHistory: 0 } ), tBounce: { value: this.bounce.texture } };
		this.reflection = { value: null };
		this.source = new FullscreenPass( 'ssgi-source', SOURCE, { ...uniformsIn, uHistory: this.uniforms.uHistory, tReflection: this.reflection } );
		this.trace = new FullscreenPass( 'ssgi-trace', TRACE, { ...uniformsIn, ...this.uniforms } );

	}

	/** Gathers last frame's bounce into a mip chain, then traces. */
	render( renderer, enabled ) {

		this.source.render( renderer, this.bounce );
		if ( enabled ) this.trace.render( renderer, this.target );

	}

	setSize( width, height, scale = this.scale ) {

		this.scale = scale;
		this.bounce.setSize( Math.max( 1, width >> 1 ), Math.max( 1, height >> 1 ) );
		this.target.setSize( Math.max( 1, width * scale | 0 ), Math.max( 1, height * scale | 0 ) );

	}

	dispose() {

		this.bounce.dispose();
		this.target.dispose();
		this.source.dispose();
		this.trace.dispose();

	}

}
