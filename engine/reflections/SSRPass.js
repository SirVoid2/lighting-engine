import * as THREE from 'three';
import { FullscreenPass, PingPong, createMRT, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';
import { BRDF } from '../shaders/brdf.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { BVH, PROBES, LIGHTS, HIT_RADIANCE } from '../shaders/tracing.glsl.js';
import { PHASE, HAZE } from '../shaders/haze.glsl.js';
import { HIZ, HIZ_LEVELS } from './HiZ.js';

/**
 * Glossy reflections.
 *   1  jitter the mirror direction inside the GGX cone of the surface (bounded VNDF)
 *   2  march the depth pyramid, refine the hit by bisection
 *   3  of what the camera sees at the hit, take only what looks the same from everywhere. The sun's highlight
 *      is worked out anew for this line of sight; from water and polish the ray goes on, to find what they
 *      show from here
 *   4  rays the screen cannot answer continue through the scene BVH; the hit takes its colour from the
 *      picture if the camera sees that point, else from the room's reflection cubemap, else from its own
 *      lit albedo
 *   5  rays that hit nothing return the physical sky
 * Accumulated over time with parallax-correct reprojection, then smoothed by roughness.
 */

/** Radiance arriving along a world-space ray. Shared by reflections, glass and water. */
export const WORLD_RADIANCE = PHASE + HAZE + /* glsl */`
uniform samplerCube uRoomCube;
uniform vec3 uRoomPosition;
uniform float uRoomReady, uTraced, uSkySpecular;

vec3 roomLookup( vec3 P, float lod, out float confidence ) {
	vec3 d = P - uRoomPosition;
	vec4 c = textureLod( uRoomCube, d, lod );
	float dist = length( d );
	confidence = uRoomReady * ( 1.0 - smoothstep( 0.03, 0.10, abs( c.a - dist ) / max( dist, 0.3 ) ) );
	return c.rgb;
}

vec3 surfaceRadiance( vec3 P, vec3 N, vec3 rd, int mat, float rough, float panels ) {
	vec4 m = bvhMaterial( mat, 0 ), e = bvhMaterial( mat, 1 );
	if ( e.r + e.g + e.b < 0.0 ) return - e.rgb * panels;       // a glowing mesh that counts as a lamp
	float k;
	vec3 room = roomLookup( P, rough * 6.0, k );
	if ( k > 0.99 ) return room;
	vec3 lit = hitRadiance( P, N, - rd, m.rgb, e.rgb );
	/* out of the cubemap's sight: at least give metals, wet and polished surfaces their own broad reflection */
	if ( e.a > 0.5 || m.a < 0.6 ) {
		vec3 R = reflect( rd, N );
		vec4 p = sampleProbes( P, R, - rd );
		vec3 seen = mix( sampleSky( R ), p.rgb * INV_PI, p.a );
		if ( e.a > 0.5 ) lit = m.rgb * seen;
		else lit += seen * ( 0.04 + 0.96 * pow5( 1.0 - abs( dot( rd, N ) ) ) ) * sq( 1.0 - m.a );
	}
	return mix( lit, room, k );
}

/* 'panels' is the share of a light panel's glow that this ray may bring home; the rest is an analytic highlight. */
vec3 worldRadiance( vec3 P, vec3 rd, float rough, float panels, out float dist ) {
	dist = 1.0e3;
	if ( uTraced > 0.5 ) {
		RayHit hit;
		bool found = traceBvh( P, rd, 1.0e4, false, hit );
		if ( hit.light >= 0 ) { dist = hit.lightT; return uQuadRadiance[ hit.light ] * panels; }
		if ( found ) {
			dist = hit.t;
			if ( hit.back ) return vec3( 0.0 );
			return throughAir( surfaceRadiance( P + rd * hit.t, hit.n, rd, hit.mat, rough, panels ), rd, hit.t );
		}
	}
	return hazySky( rd, rough ) * uSkySpecular;
}
`;

export const SCREEN_TRACE = HIZ + /* glsl */`
uniform float uSsrDistance;
uniform int uSsrSteps;

/* Hierarchical traversal in ( uv, depth ) space, then bisection against full-resolution depth. */
bool hizTrace( vec3 Pv, vec3 Dv, out vec2 uvHit, out float fade ) {
	uvHit = vec2( 0.0 ); fade = 0.0;
	float reach = uSsrDistance;
	if ( Dv.z > 0.0 ) reach = min( reach, ( - Pv.z - 0.06 ) / Dv.z );
	if ( reach <= 0.0 ) return false;
	vec4 a = uProj * vec4( Pv, 1.0 ), b = uProj * vec4( Pv + Dv * reach, 1.0 );
	vec3 o = a.xyz / a.w * 0.5 + 0.5, e = b.xyz / b.w * 0.5 + 0.5;
	vec3 d = e - o;
	d = vec3( abs( d.x ) < 1e-7 ? 1e-7 : d.x, abs( d.y ) < 1e-7 ? 1e-7 : d.y, abs( d.z ) < 1e-9 ? 1e-9 : d.z );
	vec3 inv = 1.0 / d;
	vec2 dirStep = step( vec2( 0.0 ), d.xy );
	vec2 nudge = ( dirStep * 2.0 - 1.0 ) * 0.02 * uInvRes;
	bool sideways = abs( d.x ) * uRes.x > abs( d.y ) * uRes.y;
	vec2 ahead = ( sideways ? vec2( 1.0, 0.0 ) : vec2( 0.0, 1.0 ) ) * uInvRes;
	vec3 across = viewPosition( ahead, 1.0 ) - viewPosition( vec2( 0.0 ), 1.0 );
	int level = 0;
	vec2 cell0 = floor( o.xy * uRes ) + dirStep;
	vec2 first = ( cell0 * uInvRes + nudge - o.xy ) * inv.xy;
	float t = min( first.x, first.y ), prev = 0.0;
	bool hit = false, hidden = false;
	for ( int i = 0; i < uSsrSteps; i ++ ) {
		vec3 p = o + d * t;
		if ( t >= 1.0 || p.x <= 0.0 || p.y <= 0.0 || p.x >= 1.0 || p.y >= 1.0 ) return false;
		float scale = exp2( float( level ) );
		vec2 res = uRes / scale;
		vec2 cell = floor( p.xy * res );
		float surface = hizDepth( ivec2( cell ), level );
		vec2 edge = ( ( cell + dirStep ) / res + nudge - o.xy ) * inv.xy;
		float tEdge = min( edge.x, edge.y );
		float tDepthPlane = d.z > 0.0 ? ( surface - o.z ) * inv.z : 1e9;
		if ( p.z < surface ) {
			hidden = false;
			float next = min( tEdge, tDepthPlane );
			bool crossed = tEdge <= tDepthPlane;
			prev = t;
			t = max( next, t + 1e-7 );
			level = crossed ? min( level + 1, ${ HIZ_LEVELS } ) : max( level - 1, 0 );
			if ( ! crossed && level == 0 ) level = 0;
		} else {
			if ( level == 0 ) {
				/* The camera sees fronts only. A ray that slips behind an edge has not hit it: whatever it meets back
				   there is out of sight, and a matter for the BVH. How far behind a front still counts as a hit
				   depends on how far the surface recedes from one pixel to the next. */
				ivec2 q = ivec2( p.xy * uRes );
				vec2 z = texelFetch( tLinear, q, 0 ).rg;
				vec3 n = octDecode( texelFetch( tMotion, q, 0 ).zw );
				float recedes = z.x * abs( dot( n, across ) ) / max( abs( dot( n, viewPosition( p.xy, 1.0 ) ) ), 0.02 );
				float slack = 0.01 * z.x + min( 1.5 * recedes, clamp( z.y - z.x, 0.02, 3.0 ) );
				if ( linearZ( p.z ) - z.x < slack ) {
					if ( hidden ) return false;       // it went through this surface while out of sight
					hit = true;
					break;
				}
				hidden = true;
				prev = t;
				t = max( tEdge, t + 1e-7 );
			} else level --;
		}
	}
	if ( ! hit ) return false;
	float lo = prev, hi = t;
	for ( int i = 0; i < 6; i ++ ) {
		float m = 0.5 * ( lo + hi );
		vec3 p = o + d * m;
		if ( p.z >= hizDepth( ivec2( p.xy * uRes ), 0 ) ) hi = m; else lo = m;
	}
	vec3 p = o + d * hi;
	ivec2 px = ivec2( p.xy * uRes );
	if ( texelFetch( tLinear, px, 0 ).r >= SKY_Z ) return false;
	vec3 n = texelFetch( tNormal, px, 0 ).xyz;
	if ( dot( n, Dv ) > 0.05 ) return false;
	vec2 border = min( p.xy, 1.0 - p.xy );
	fade = smoothstep( 0.0, 0.06, min( border.x, border.y ) );
	uvHit = p.xy;
	return true;
}
`;

const TRACE = COMMON + VIEW + NOISE + '#define NO_EMISSIVE\n' + GBUFFER + BRDF + SKY + SHADOWS + SPOT_SHADOWS + BVH + PROBES + LIGHTS + HIT_RADIANCE + SCREEN_TRACE + WORLD_RADIANCE + /* glsl */`
in vec2 vUv;
out vec4 outColor;                 // rgb radiance, a distance to what is reflected
uniform sampler2D tLit;            // last frame's opaque image
uniform float uCutoff, uSsrEnabled, uGlare, uReflection;

/* Last frame's light at a point now at 'uv' and then at 'then', less whatever only the camera could see there.
   Filtered by hand: light and share have to be multiplied before they are blended, or every highlight would keep a
   bright rim; and neighbours at another depth stay out of it, or every outline would. */
vec3 sharedLight( vec2 uv, vec2 then, float z ) {
	vec2 p = then * uRes - 0.5, f = fract( p );
	ivec2 base = ivec2( floor( p ) ), here = ivec2( floor( uv * uRes - 0.5 ) ), top = ivec2( uRes ) - 1;
	vec3 sum = vec3( 0.0 );
	float total = 0.0;
	for ( int i = 0; i < 4; i ++ ) {
		ivec2 o = ivec2( i & 1, i >> 1 );
		vec4 c = texelFetch( tLit, clamp( base + o, ivec2( 0 ), top ), 0 );
		float w = c.a > 0.0 && abs( texelFetch( tLinear, clamp( here + o, ivec2( 0 ), top ), 0 ).r - z ) < 0.04 * z + 0.02 ? ( o.x == 1 ? f.x : 1.0 - f.x ) * ( o.y == 1 ? f.y : 1.0 - f.y ) : 0.0;
		sum += c.rgb * saturate( ( c.a >= 0.5 ? c.a - 0.5 : c.a ) / 0.49 ) * w;
		total += w;
	}
	return sum / max( total, 1e-4 );
}

/* A traced ray may well end where the camera is looking. The picture knows that light better than the room's
   cubemap does, and there is no seam between rays that marched across the screen and rays that could not. */
vec3 preferPicture( vec3 W, vec3 Q, vec3 dir, float dist ) {
	vec4 c = uViewProj * vec4( Q, 1.0 );
	vec2 uv = c.xy / c.w * 0.5 + 0.5, border = min( uv, 1.0 - uv );
	float inside = min( border.x, border.y );
	if ( dist > 900.0 || c.w < 0.05 || inside <= 0.0 ) return W;
	ivec2 q = ivec2( uv * uRes );
	if ( abs( texelFetch( tLinear, q, 0 ).r - c.w ) > 0.01 * c.w + 0.01 || texelFetch( tAlbedo, q, 0 ).a < - 0.5 ) return W;
	float known = smoothstep( 0.0, 0.06, inside ) * ( 1.0 - polish( texelFetch( tNormal, q, 0 ).w ) );
	return known > 0.0 ? mix( W, inHaze( sharedLight( uv, uv - texelFetch( tMotion, q, 0 ).xy, c.w ), dir, hazeOver( dist ) ), known ) : W;
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	outColor = vec4( 0.0 );
	Surface s = readSurface( px, vUv );
	if ( s.z >= SKY_Z ) return;

	vec3 R;
	float NoV = max( dot( s.N, s.V ), 1e-3 );
	vec3 t, b;
	if ( s.aniso > 0.0 ) brushFrame( s.N, s.anisoAngle, t, b );
	else basis( s.N, t, b );
	vec2 alpha;
	anisotropicAlpha( s.rough, s.aniso, alpha );
	vec3 Vt = vec3( dot( s.V, t ), dot( s.V, b ), NoV );
	vec2 xi = noise2( px, 50, uFrame );
	xi.y *= 0.96;
	if ( s.rough < 0.03 ) R = reflect( - s.V, s.N );
	else {
		vec3 h = sampleVNDF( Vt, alpha, xi );
		R = reflect( - s.V, t * h.x + b * h.y + s.N * h.z );
	}
	if ( dot( R, s.Ng ) < 0.02 ) R = normalize( R + s.Ng * ( 0.04 - dot( R, s.Ng ) ) );

	/* Very rough surfaces reflect a whole hemisphere: the radiosity cache already knows the answer. */
	float glossy = 1.0 - smoothstep( uCutoff - 0.08, uCutoff + 0.02, s.rough );
	vec3 broad = vec3( 0.0 );
	if ( glossy < 1.0 ) {
		vec3 D = normalize( mix( reflect( - s.V, s.N ), s.N, s.rough * s.rough ) );
		vec4 p = sampleProbes( s.P, D, s.V );
		broad = mix( skyIrradiance( D ) * uSkySpecular, p.rgb, p.a ) * INV_PI;
	}
	if ( glossy <= 0.0 ) { outColor = vec4( broad, 0.5 ); return; }

	vec3 P = s.P + s.Ng * ( 0.0015 + 0.0012 * s.z );
	vec3 Pv = ( uView * vec4( P, 1.0 ) ).xyz, Rv = mat3( uView ) * R;
	vec2 uv; float fade = 0.0, dist = 0.0, blur = s.rough, panels = uTraced > 0.5 ? 1.0 - panelGloss( s.rough ) : 0.0;
	vec3 L = vec3( 0.0 ), from = P, along = R, bounce = vec3( 0.0 );
	if ( uSsrEnabled > 0.5 && hizTrace( Pv, Rv, uv, fade ) ) {
		ivec2 q = ivec2( uv * uRes );
		Surface h = readSurface( q, ( vec2( q ) + 0.5 ) * uInvRes );
		vec2 then = uv - texelFetch( tMotion, q, 0 ).xy;
		if ( any( greaterThan( abs( then - 0.5 ), vec2( 0.5 ) ) ) ) fade = 0.0;
		L = h.panel > 0.5 ? texelFetch( tLit, ivec2( then * uRes ), 0 ).rgb * panels : sharedLight( uv, then, h.z );
		dist = distance( h.P, P );
		/* on a rougher surface than a mirror, highlights would arrive as sparks */
		float sharp = 1.0 - smoothstep( 0.04, 0.16, s.rough ), NoL = dot( h.N, uSunDir ), shows = polish( h.rough );
		if ( sharp > 0.0 && NoL > 0.0 && maxOf( uSunColor ) > 0.0 ) {
			h.V = - R;
			L += sharp * sunTap( h.P + h.Ng * 0.03 ) * min( specularGGX( h, uSunDir, NoL, 0.0023 ) * uSunColor * NoL, vec3( 6.0e3 ) );
		}
		/* The camera skims along a floor that a chrome ball looks straight down on: its texture would come out drawn
		   into streaks. The room's cubemap may well have the better view. */
		float skims = saturate( dot( h.Ng, normalize( uCamPos - h.P ) ) ) / max( - dot( R, h.Ng ), 1e-3 ), k;
		if ( skims < 0.5 && shows < 1.0 && s.rough < 0.2 ) {
			vec3 room = roomLookup( h.P, s.rough * 6.0, k );
			L = mix( L, room, k * ( 1.0 - shows ) * ( 1.0 - smoothstep( 0.18, 0.5, skims ) ) );
		}
		if ( shows > 0.0 ) {
			fade = step( noise1( px, 52, uFrame ), fade );       // one ray cannot take both roads: draw lots
			if ( fade > 0.5 ) {
				bounce = shows * uReflection * environmentBRDF( h.f0, h.rough, max( - dot( R, h.N ), 1e-3 ) );
				from = h.P + h.Ng * ( 0.0015 + 0.0012 * h.z );
				along = reflect( R, h.N );
				blur = h.rough;
				panels = 1.0 - smoothstep( 0.03, 0.08, s.rough );
			}
		}
	}
	bool onward = maxOf( bounce ) > 0.0;
	float far = 0.0;
	vec3 W = vec3( 0.0 );
	if ( onward || fade < 0.999 ) {
		W = worldRadiance( from, along, blur, panels, far );
		W = preferPicture( W, from + along * far, along, far );
	}
	/* last frame's image already contains the clear air, but not the haze */
	if ( fade > 0.0 ) L = inHaze( L + W * bounce, R, hazeOver( dist ) );
	if ( onward ) dist += far;
	else { L = mix( W, L, fade ); if ( fade <= 0.0 ) dist = far; }
	/* a mirror may show the sun's glint in a steel column at full strength; on brushed metal or a rough wall
	   the same glint arrives as rare sparks, so there it is held to the brightness of a white sheet in that light */
	float cap = mix( 24.0, min( uGlare, 24.0 ), smoothstep( 0.04, 0.16, s.rough ) );
	L *= min( 1.0, cap / max( maxOf( L ), 1e-8 ) );
	outColor = vec4( mix( broad, L, glossy ), min( dist, 1.0e3 ) );
}`;

const RESOLVE = COMMON + VIEW + /* glsl */`
in vec2 vUv;
layout( location = 0 ) out vec4 outColor;
layout( location = 1 ) out vec4 outMeta;
uniform sampler2D tCurrent, tHistory, tMeta, tNormal, tMotion, tLinear;
uniform mat4 uPrevView;
uniform float uMaxHistory, uReset, uStill;
uniform vec2 uJitter;

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	float z = texelFetch( tLinear, px, 0 ).r;
	vec4 current = texelFetch( tCurrent, px, 0 );
	if ( z >= 1.0e5 ) { outColor = vec4( 0.0 ); outMeta = vec4( 0.0, z, 0.0, 0.0 ); return; }
	vec4 n = texelFetch( tNormal, px, 0 );
	vec3 N = mat3( uInvView ) * normalize( n.xyz );
	vec3 P = ( uInvView * vec4( viewPosition( vUv, z ), 1.0 ) ).xyz;
	float expected = - ( uPrevView * vec4( P, 1.0 ) ).z;

	/* mirrors move with the reflected point, matte surfaces with themselves */
	vec2 surface = vUv - texelFetch( tMotion, px, 0 ).xy;
	vec3 through = uCamPos + normalize( P - uCamPos ) * ( distance( P, uCamPos ) + current.a );
	vec4 c = uPrevViewProj * vec4( through, 1.0 );
	vec2 prev = mix( c.xy / c.w * 0.5 + 0.5 - uJitter, surface, smoothstep( 0.15, 0.45, n.w ) );
	/* nothing moves: stay on the texel, or bilinear filtering would soften a mirror a little every frame */
	if ( uStill > 0.5 ) prev = vUv;

	vec4 mean = vec4( 0.0 ), square = vec4( 0.0 );
	float peak = 0.0;
	for ( int y = - 1; y <= 1; y ++ ) for ( int x = - 1; x <= 1; x ++ ) {
		vec4 v = texelFetch( tCurrent, clamp( px + ivec2( x, y ), ivec2( 0 ), ivec2( uRes ) - 1 ), 0 );
		mean += v; square += v * v;
		if ( x != 0 || y != 0 ) peak = max( peak, luma( v.rgb ) );
	}
	/* off a true mirror, one ray that alone among nine finds the sun's glint is an accident, not a highlight */
	current.rgb *= mix( 1.0, min( 1.0, peak / max( luma( current.rgb ), 1e-8 ) ), smoothstep( 0.05, 0.15, n.w ) );
	mean /= 9.0;
	vec4 deviation = sqrt( max( square / 9.0 - mean * mean, 0.0 ) );

	vec4 past = current;
	float count = 0.0;
	if ( uReset < 0.5 && all( greaterThan( prev, vec2( 0.0 ) ) ) && all( lessThan( prev, vec2( 1.0 ) ) ) ) {
		vec4 m = texelFetch( tMeta, ivec2( prev * uRes ), 0 );
		if ( abs( m.y - expected ) < 0.03 * expected + 0.03 && dot( octDecode( m.zw ), N ) > 0.85 ) {
			past = textureLod( tHistory, prev, 0.0 );
			count = min( m.x, uMaxHistory );
			if ( uStill < 0.5 ) past = clamp( past, mean - deviation * 1.6, mean + deviation * 1.6 );
		}
	}
	outColor = sane( mix( past, current, 1.0 / ( count + 1.0 ) ) );
	outMeta = vec4( count + 1.0, z, octEncode( N ) );
}`;

const SMOOTH = COMMON + VIEW + NOISE + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tInput, tMeta, tNormal;
uniform int uLevel;
void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	vec4 centre = texelFetch( tInput, px, 0 ), meta = texelFetch( tMeta, px, 0 );
	outColor = centre;
	float rough = texelFetch( tNormal, px, 0 ).w;
	if ( meta.y >= 1.0e5 || rough < 0.06 ) return;
	float noise = inversesqrt( max( meta.x, 1.0 ) ), need = smoothstep( 0.06, 0.24, rough );
	if ( float( 1 << uLevel ) > 0.6 + 11.0 * noise * need ) return;
	vec3 N = octDecode( meta.zw ), Nv = mat3( uView ) * N;
	vec3 P = viewPosition( vUv, meta.y );
	float radius = float( 1 << uLevel ), lumC = sqrt( luma( centre.rgb ) + 1e-6 );
	float spin = noise1( px, 90 + uLevel, uFrame ) * TAU;
	/* A pipe or an edge turns quickly one way and hardly at all the other. Look along it, not across:
	   sideways every neighbour faces elsewhere and has nothing to add. */
	ivec2 end = ivec2( uRes ) - 1;
	vec3 nx = octDecode( texelFetch( tMeta, min( px + ivec2( 1, 0 ), end ), 0 ).zw ) - octDecode( texelFetch( tMeta, max( px - ivec2( 1, 0 ), ivec2( 0 ) ), 0 ).zw );
	vec3 ny = octDecode( texelFetch( tMeta, min( px + ivec2( 0, 1 ), end ), 0 ).zw ) - octDecode( texelFetch( tMeta, max( px - ivec2( 0, 1 ), ivec2( 0 ) ), 0 ).zw );
	float xx = dot( nx, nx ), yy = dot( ny, ny ), xy = dot( nx, ny );
	float most = 0.5 * ( xx + yy + sqrt( sq( xx - yy ) + 4.0 * xy * xy ) ), turn = 0.5 * atan( 2.0 * xy, xx - yy + 1e-9 );
	float squeeze = sqrt( ( max( xx + yy - most, 0.0 ) + 2.0e-3 ) / ( most + 2.0e-3 ) );
	vec2 across = vec2( cos( turn ), sin( turn ) );
	vec4 sum = centre; float total = 1.0;
	for ( int i = 0; i < 8; i ++ ) {
		float a = spin + float( i ) * 2.399963, r = radius * ( i < 4 ? 1.05 : 2.0 );
		vec2 o = vec2( cos( a ), sin( a ) ) * r;
		ivec2 q = px + ivec2( round( o - across * dot( o, across ) * ( 1.0 - squeeze ) ) );
		if ( any( lessThan( q, ivec2( 0 ) ) ) || any( greaterThanEqual( q, ivec2( uRes ) ) ) ) continue;
		vec4 m = texelFetch( tMeta, q, 0 ), c = texelFetch( tInput, q, 0 );
		if ( abs( texelFetch( tNormal, q, 0 ).w - rough ) > 0.12 ) continue;
		vec3 Q = viewPosition( ( vec2( q ) + 0.5 ) * uInvRes, m.y );
		float w = need * exp( - abs( dot( Q - P, Nv ) ) / ( 0.004 * meta.y ) - abs( sqrt( luma( c.rgb ) + 1e-6 ) - lumC ) / ( lumC * ( 2.4 * noise + 0.05 ) + 1e-3 ) );
		w *= pow( saturate( dot( octDecode( m.zw ), N ) ), mix( 512.0, 24.0, rough ) );
		sum += c * w;
		total += w;
	}
	outColor = sum / total;
}`;

export class SSRPass {

	constructor( width, height, uniformsIn ) {

		this.raw = createTarget( width, height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.history = new PingPong( () => createMRT( width, height, 2, { type: THREE.FloatType } ) );
		this.blur = new PingPong( () => createTarget( width, height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } ) );
		this.uniforms = uniforms( { uSsrDistance: 30, uSsrSteps: 64, uCutoff: 0.7, uSsrEnabled: 1, tLit: null } );
		this.temporal = uniforms( { tCurrent: this.raw.texture, tHistory: null, tMeta: null, uMaxHistory: 255, uReset: 1, uStill: 0 } );
		this.filter = uniforms( { tInput: null, tMeta: null, uLevel: 0 } );
		this.trace = new FullscreenPass( 'ssr-trace', TRACE, { ...uniformsIn, ...this.uniforms } );
		this.resolve = new FullscreenPass( 'ssr-temporal', RESOLVE, { ...uniformsIn, ...this.temporal } );
		this.smooth = new FullscreenPass( 'ssr-smooth', SMOOTH, { ...uniformsIn, ...this.filter } );
		this.fresh = true;
		this.output = this.raw.texture;

	}

	get texture() {

		return this.output;

	}

	invalidate() {

		this.resetHistory = true;

	}

	render( renderer, litTexture, { still, maxHistory } ) {

		this.uniforms.tLit.value = litTexture;
		this.trace.render( renderer, this.raw );

		const t = this.temporal;
		t.tHistory.value = this.history.read.textures[ 0 ];
		t.tMeta.value = this.history.read.textures[ 1 ];
		t.uReset.value = this.fresh ? 1 : 0;
		t.uStill.value = still && ! this.resetHistory ? 1 : 0;
		t.uMaxHistory.value = this.resetHistory ? 0 : maxHistory;
		this.fresh = this.resetHistory = false;
		this.resolve.render( renderer, this.history.write );
		this.history.swap();

		this.filter.tMeta.value = this.history.read.textures[ 1 ];
		let source = this.history.read.textures[ 0 ];
		for ( let i = 0; i < 3; i ++ ) {

			this.filter.tInput.value = source;
			this.filter.uLevel.value = i;
			this.smooth.render( renderer, this.blur.write );
			this.blur.swap();
			source = this.blur.read.texture;

		}

		this.output = source;

	}

	setSize( width, height ) {

		this.raw.setSize( width, height );
		this.history.setSize( width, height );
		this.blur.setSize( width, height );
		this.fresh = true;

	}

	dispose() {

		this.raw.dispose();
		this.history.dispose();
		this.blur.dispose();
		for ( const pass of [ this.trace, this.resolve, this.smooth ] ) pass.dispose();

	}

}
