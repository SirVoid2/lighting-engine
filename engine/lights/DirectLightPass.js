import { FullscreenPass, createMRT } from '../core/Pass.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';
import { BRDF, LTC } from '../shaders/brdf.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { LIGHTS } from '../shaders/tracing.glsl.js';

/** Sun, spots, points and rectangles on a decoded surface. Diffuse and specular stay separate. */
export const DIRECT = /* glsl */`
uniform sampler2D tCaustics;
uniform mat4 uCausticMatrix;
uniform vec4 uCausticInfo;      // xyz direction the map looks along, w strength

vec3 causticIrradiance( vec3 P, vec3 N ) {
	if ( uCausticInfo.w <= 0.0 ) return vec3( 0.0 );
	vec3 q = ( uCausticMatrix * vec4( P, 1.0 ) ).xyz;
	if ( q.x <= 0.0 || q.x >= 1.0 || q.y <= 0.0 || q.y >= 1.0 ) return vec3( 0.0 );
	vec4 c = textureLod( tCaustics, q.xy, 0.0 );
	float match = exp( - sq( ( c.a - q.z ) / 0.35 ) );
	return c.rgb * match * uCausticInfo.w * abs( dot( N, uCausticInfo.xyz ) );
}

/* 1 where light mirrored by a sheet of water can arrive. Ripples keep that light moving, so a still camera must not
   average it: ten seconds of shimmer add up to fog. */
uniform vec4 uPond[ 2 ];        // centre xz, half extent xz
uniform vec2 uPondLevel;
float shimmer( vec3 P ) {
	float inside = 0.0;
	for ( int i = 0; i < 2; i ++ ) {
		float t = ( P.y - ( i == 0 ? uPondLevel.x : uPondLevel.y ) ) / max( uSunDir.y, 0.02 );
		vec2 off = abs( P.xz + uSunDir.xz * t - uPond[ i ].xy ) - uPond[ i ].zw;
		if ( uPond[ i ].z > 0.0 && t > 0.0 && max( off.x, off.y ) < 0.3 ) inside = 1.0;
	}
	return inside;
}

/* A highlight narrower than the spread of normals inside one pixel would break into dots: a thin steel
   column, a bead, a sharp normal map. Widen it to match (Tokuyoshi & Kaplanyan 2019). */
float pixelLobe( ivec2 px, Surface s ) {
	float spread = 0.0;
	for ( int axis = 0; axis < 2; axis ++ ) {
		float least = 4.0;
		for ( int side = - 1; side <= 1; side += 2 ) {
			ivec2 q = clamp( px + ( axis == 0 ? ivec2( side, 0 ) : ivec2( 0, side ) ), ivec2( 0 ), ivec2( uRes ) - 1 );
			if ( abs( texelFetch( tLinear, q, 0 ).r - s.z ) > 0.02 * s.z ) continue;
			vec3 d = normalize( texelFetch( tNormal, q, 0 ).xyz + 1e-6 ) - s.Nv;
			least = min( least, dot( d, d ) );
		}
		spread += least < 4.0 ? least : 0.0;
	}
	return min( 0.5 * spread, 0.18 );
}

/* No reflector is perfect: faint rings and streaks, different in every lamp, that one only misses when they are gone. */
float beamFlaws( int i, vec3 d ) {
	vec3 axis = uLightB[ i ].xyz, t, b;
	basis( axis, t, b );
	float off = acos( clamp( dot( d, axis ), - 1.0, 1.0 ) ) / max( acos( clamp( uLightB[ i ].w, - 1.0, 1.0 ) ), 0.02 ), lamp = float( i ) * 2.4;
	float turn = atan( dot( d, t ), dot( d, b ) );
	return 1.0 + 0.050 * sin( off * 15.0 + lamp ) + min( off, 1.0 ) * ( 0.050 * sin( turn * 5.0 + off * 7.0 + lamp ) + 0.035 * sin( turn * 13.0 - off * 4.0 - lamp ) );
}

/* 'panels' is the share of the light panels' diffuse light that is still missing: probes, where used, already hold it. */
void directLight( Surface s, float angle, float areaVisibility, float panels, out vec3 diffuse, out vec3 specular ) {
	diffuse = vec3( 0.0 );
	specular = vec3( 0.0 );
	float NoV = max( dot( s.N, s.V ), 1e-3 );
	/* Retro-reflection of matte matter. Sand, plaster and concrete return about 1.5 times the Lambert value
	   towards a low sun; full strength would be moon dust, and would sink every shadow by a stop. */
	float sigma = 0.3 * s.rough * s.rough;

	/* Sun. The micro-shadow term lets cavity maps bite at grazing incidence (Chan 2018). */
	float NoL = dot( s.N, uSunDir );
	float GoL = dot( s.Ng, uSunDir );
	if ( NoL > 0.0 && GoL > 0.0 && maxOf( uSunColor ) > 0.0 ) {
		float shadow = sunVisibility( s.P, s.Ng, angle );
		shadow *= saturate( NoL + 2.0 * s.ao * s.ao - 1.0 ) * smoothstep( 0.0, 0.04, GoL );
		if ( shadow > 0.0 ) {
			vec3 E = uSunColor * NoL * shadow;
			diffuse += diffuseEON( s.diffuse, sigma, s.N, uSunDir, s.V ) * E;
			specular += min( specularGGX( s, uSunDir, NoL, 0.0023 ) * E, vec3( 6.0e3 ) );
		}
	}
	diffuse += s.diffuse * INV_PI * causticIrradiance( s.P, s.N );

	for ( int i = 0; i < uLightCount; i ++ ) {
		int type = int( uLightA[ i ].w );
		vec3 colour = uLightC[ i ].rgb;
		if ( type == 2 ) {
			vec3 c = uLightA[ i ].xyz, hu = uLightD[ i ].xyz, hv = uLightE[ i ].xyz;
			if ( dot( s.P - c, uLightB[ i ].xyz ) <= 0.0 ) continue;
			vec2 uv = ltcUv( s.rough, NoV );
			vec4 t1 = textureLod( uLtc1, uv, 0.0 ), t2 = textureLod( uLtc2, uv, 0.0 );
			mat3 inv = mat3( vec3( t1.x, 0.0, t1.y ), vec3( 0.0, 1.0, 0.0 ), vec3( t1.z, 0.0, t1.w ) );
			float missing = uLightE[ i ].w > 0.5 ? 1.0 : panels;
			if ( missing > 0.0 ) diffuse += colour * s.diffuse * ltcRect( s.N, s.V, s.P, mat3( 1.0 ), c, hu, hv ) * areaVisibility * missing;
			float gloss = areaVisibility;
			#ifdef TRACED_REFLECTIONS
				if ( uTraced > 0.5 ) gloss *= panelGloss( s.rough );
			#endif
			if ( gloss > 0.0 ) specular += colour * ( s.f0 * t2.x + ( 1.0 - s.f0 ) * t2.y ) * ltcRect( s.N, s.V, s.P, inv, c, hu, hv ) * gloss;
			continue;
		}
		vec3 d = uLightA[ i ].xyz - s.P;
		float d2 = dot( d, d );
		vec3 L = d * inversesqrt( d2 );
		float nl = dot( s.N, L );
		if ( nl <= 0.0 ) continue;
		vec3 E = colour * nl * inverseSquare( d2 );
		if ( type == 0 ) {
			E *= spotProfile( i, - L ) * beamFlaws( i, - L ) * smoothstep( 0.0, 0.14, dot( s.Ng, L ) );
			if ( maxOf( E ) < 1e-6 ) continue;
			if ( uLightD[ i ].y >= 0.0 ) E *= spotVisibility( int( uLightD[ i ].y ), s.P, s.Ng, L, uLightD[ i ].x, fract( angle + float( i ) * 0.37 ) );
		} else E *= areaVisibility;
		diffuse += diffuseEON( s.diffuse, sigma, s.N, L, s.V ) * E;
		#ifdef TRACED_REFLECTIONS
			if ( type == 1 && uLightD[ i ].w > 0.5 && uTraced > 0.5 ) E *= panelGloss( s.rough );       // a bulb with a body
		#endif
		specular += min( specularGGX( s, L, nl, saturate( uLightD[ i ].x * inversesqrt( d2 ) * 0.5 ) ) * E, vec3( 6.0e3 ) );
	}
}
`;

const FRAGMENT = COMMON + VIEW + NOISE + GBUFFER + BRDF + LTC + SKY + SHADOWS + SPOT_SHADOWS + LIGHTS + '#define TRACED_REFLECTIONS\nuniform float uTraced;\n' + DIRECT + /* glsl */`
in vec2 vUv;
layout( location = 0 ) out vec4 outDiffuse;
layout( location = 1 ) out vec4 outSpecular;
uniform sampler2D tIndirect;       // .a = ray-traced visibility of area lights, half resolution

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	Surface s = readSurface( px, vUv );
	outDiffuse = vec4( 0.0 );
	outSpecular = vec4( 0.0 );
	if ( s.z >= SKY_Z ) return;
	s.lobe = pixelLobe( px, s );
	vec3 d, r;
	directLight( s, noise1( px, 7, uFrame ), textureLod( tIndirect, vUv, 0.0 ).a, 1.0, d, r );
	float moving = shimmer( s.P );
	if ( moving > 0.0 ) moving = saturate( luma( s.diffuse * INV_PI * causticIrradiance( s.P, s.N ) ) / max( luma( d ), 1e-8 ) );
	outDiffuse = vec4( min( d, vec3( 6.0e4 ) ), moving );
	outSpecular = vec4( r, 1.0 );
}`;

/**
 * Deferred direct lighting of the main view.
 * Output 0: diffuse radiance leaving each surface (this is also what SSGI rays pick up); alpha is the share that
 *           moving water throws there.
 * Output 1: direct specular radiance.
 */
export class DirectLightPass {

	constructor( width, height, uniforms ) {

		this.target = createMRT( width, height, 2 );
		this.pass = new FullscreenPass( 'direct-light', FRAGMENT, uniforms );

	}

	get diffuse() {

		return this.target.textures[ 0 ];

	}

	get specular() {

		return this.target.textures[ 1 ];

	}

	render( renderer ) {

		this.pass.render( renderer, this.target );

	}

	setSize( width, height ) {

		this.target.setSize( width, height );

	}

	dispose() {

		this.target.dispose();
		this.pass.dispose();

	}

}
