/**
 * World-space ray tracing against the scene BVH.
 * The tree is stored depth-first with skip links, so traversal is a single stack-free loop.
 * Nodes, triangles and materials share one texture: WebGL guarantees only 16 per shader.
 */
export const BVH = /* glsl */`
uniform sampler2D uBvh;
uniform ivec2 uBvhRows;          // first row of the triangle block, of the material block
uniform int uBvhCount;
uniform vec3 uQuadRadiance[ 16 ];

/* Area lights are in the tree but never block a ray: 'light' reports the nearest emitting face passed. One that is
   switched off is not there at all. */
struct RayHit { float t; vec3 n; int mat; bool back; int light; float lightT; };

vec4 bvhFetch( int i, int row ) { return texelFetch( uBvh, ivec2( i & 1023, ( i >> 10 ) + row ), 0 ); }
vec4 bvhMaterial( int m, int part ) { return bvhFetch( m * 2 + part, uBvhRows.y ); }

bool traceBvh( vec3 ro, vec3 rd, float tMax, bool anyHit, out RayHit hit ) {
	hit.t = tMax; hit.n = vec3( 0.0, 1.0, 0.0 ); hit.mat = 0; hit.back = false; hit.light = - 1; hit.lightT = 1e9;
	vec3 safe = vec3( abs( rd.x ) < 1e-6 ? 1e-6 : rd.x, abs( rd.y ) < 1e-6 ? 1e-6 : rd.y, abs( rd.z ) < 1e-6 ? 1e-6 : rd.z );
	vec3 inv = 1.0 / safe;
	bool found = false;
	int node = 0;
	for ( int guard = 0; guard < uBvhCount; guard ++ ) {
		if ( node >= uBvhCount ) break;
		vec4 lo = bvhFetch( node * 2, 0 );
		vec4 hi = bvhFetch( node * 2 + 1, 0 );
		vec3 a = ( lo.xyz - ro ) * inv, b = ( hi.xyz - ro ) * inv;
		vec3 mn = min( a, b ), mx = max( a, b );
		float tn = max( max( mn.x, mn.y ), max( mn.z, 0.0 ) );
		float tf = min( min( mx.x, mx.y ), min( mx.z, hit.t ) );
		if ( tn > tf ) { node = int( lo.w ); continue; }
		if ( hi.w >= 0.0 ) {
			int packed = int( hi.w );
			int start = packed >> 3, count = packed & 7;
			for ( int i = 0; i < count; i ++ ) {
				int k = ( start + i ) * 3;
				vec4 v0 = bvhFetch( k, uBvhRows.x );
				vec3 e1 = bvhFetch( k + 1, uBvhRows.x ).xyz;
				vec3 e2 = bvhFetch( k + 2, uBvhRows.x ).xyz;
				vec3 p = cross( rd, e2 );
				float det = dot( e1, p );
				if ( abs( det ) < 1e-10 ) continue;
				#ifndef SOLID_PROXIES
				if ( det < 0.0 && fract( v0.w ) > 0.25 ) continue;      // leaving a stand-in from within
				#endif
				float id = 1.0 / det;
				vec3 s = ro - v0.xyz;
				float u = dot( s, p ) * id;
				if ( u < 0.0 || u > 1.0 ) continue;
				vec3 q = cross( s, e1 );
				float v = dot( rd, q ) * id;
				if ( v < 0.0 || u + v > 1.0 ) continue;
				float t = dot( e2, q ) * id;
				if ( v0.w < 0.0 ) {
					int lamp = int( - v0.w ) - 1;
					if ( t > 1e-4 && t < hit.lightT && det > 0.0 && dot( uQuadRadiance[ lamp ], vec3( 1.0 ) ) > 0.0 ) { hit.lightT = t; hit.light = lamp; }
					continue;
				}
				if ( t > 1e-4 && t < hit.t ) {
					hit.t = t;
					hit.n = cross( e1, e2 );
					hit.mat = int( v0.w );
					hit.back = det < 0.0;
					found = true;
				}
			}
			if ( found && anyHit ) return true;
		}
		node ++;
	}
	hit.n = normalize( hit.n ) * ( hit.back ? - 1.0 : 1.0 );
	if ( hit.lightT > hit.t ) hit.light = - 1;
	return found;
}
`;

/** Irradiance volume with octahedral depth moments (the multi-bounce radiosity cache). */
export const PROBES = /* glsl */`
uniform sampler2D uProbeIrradiance, uProbeDistance;
uniform vec3 uProbeOrigin, uProbeSpacing;
uniform ivec3 uProbeDims;
uniform ivec2 uProbeAtlas;       // columns, rows
uniform float uProbeReady;

const float IRR = 8.0, DST = 16.0;

vec2 probeUv( ivec3 c, vec3 dir, float size ) {
	int index = c.x + c.y * uProbeDims.x + c.z * uProbeDims.x * uProbeDims.y;
	vec2 tile = vec2( float( index % uProbeAtlas.x ), float( index / uProbeAtlas.x ) );
	vec2 o = octEncode( dir ) * 0.5 + 0.5;
	return ( tile * size + 1.0 + o * ( size - 2.0 ) ) / ( vec2( uProbeAtlas ) * size );
}

/* Irradiance at P facing N; .a is the confidence (0 outside the volume). */
vec4 sampleProbes( vec3 P, vec3 N, vec3 V ) {
	if ( uProbeReady < 0.5 ) return vec4( 0.0 );
	float spacing = min( uProbeSpacing.x, min( uProbeSpacing.y, uProbeSpacing.z ) );
	vec3 Q = P + ( N * 0.28 + V * 0.12 ) * spacing;
	vec3 g = ( Q - uProbeOrigin ) / uProbeSpacing;
	vec3 last = vec3( uProbeDims - 1 );
	vec3 outside = max( max( - g, g - last ), 0.0 );
	float inside = saturate( 1.0 - maxOf( outside ) );
	if ( inside <= 0.0 ) return vec4( 0.0 );
	g = clamp( g, vec3( 0.0 ), last - 1e-3 );
	ivec3 base = ivec3( floor( g ) );
	vec3 f = g - vec3( base );
	vec3 sum = vec3( 0.0 );
	float total = 0.0;
	for ( int i = 0; i < 8; i ++ ) {
		ivec3 o = ivec3( i & 1, ( i >> 1 ) & 1, ( i >> 2 ) & 1 );
		ivec3 c = min( base + o, uProbeDims - 1 );
		vec3 probe = uProbeOrigin + vec3( c ) * uProbeSpacing;
		vec3 w3 = mix( 1.0 - f, f, vec3( o ) );
		float w = max( w3.x * w3.y * w3.z, 1e-4 );
		float wrap = ( dot( normalize( probe - P ), N ) + 1.0 ) * 0.5;
		w *= wrap * wrap + 0.15;
		vec3 d = Q - probe;
		float r = length( d );
		vec2 m = textureLod( uProbeDistance, probeUv( c, d / max( r, 1e-4 ), DST ), 0.0 ).rg;
		if ( r > m.x ) {
			float variance = abs( m.y - m.x * m.x ) + 1e-4;
			float cheb = variance / ( variance + sq( r - m.x ) );
			w *= max( cheb * cheb * cheb, 0.02 );
		}
		if ( w < 0.15 ) w *= w * w / ( 0.15 * 0.15 );
		vec4 e = textureLod( uProbeIrradiance, probeUv( c, N, IRR ), 0.0 );
		w *= e.a;
		sum += e.rgb * w;
		total += w;
	}
	return total > 1e-7 ? vec4( sum / total, inside ) : vec4( 0.0 );
}
`;

/** Local light list + radiance leaving any world-space ray hit. */
export const LIGHTS = /* glsl */`
#define MAX_LIGHTS 12
uniform int uLightCount;
uniform vec4 uLightA[ MAX_LIGHTS ];   // position, type ( 0 spot, 1 point, 2 rectangle )
uniform vec4 uLightB[ MAX_LIGHTS ];   // axis, cos( outer )
uniform vec4 uLightC[ MAX_LIGHTS ];   // intensity (cd) or radiance rgb, cos( inner )
uniform vec4 uLightD[ MAX_LIGHTS ];   // spot/point: source radius, shadow slot, spill, cos( field ) — rectangle: half axis u
uniform vec4 uLightE[ MAX_LIGHTS ];   // rectangle: half axis v, 1 if it moves and is therefore unknown to the probes
uniform vec3 uSunColor;               // irradiance of the sun disc on a surface facing it

/* Radiant intensity of a gallery luminaire towards direction d (from the lamp): smooth beam, soft
   shoulder, and a faint field that ends before its shadow map does. */
float spotProfile( int i, vec3 d ) {
	float c = dot( d, uLightB[ i ].xyz ), outer = uLightB[ i ].w;
	float beam = smoothstep( outer, uLightC[ i ].w, c );
	return beam * beam * ( 0.72 + 0.28 * beam ) + uLightD[ i ].z * smoothstep( uLightD[ i ].w, outer, c );
}

/* I( d ) = I0 / ( d² + ε ) */
float inverseSquare( float d2 ) { return 1.0 / ( d2 + 1e-4 ); }
`;

export const HIT_RADIANCE = /* glsl */`
vec3 localIrradiance( vec3 P, vec3 N ) {
	vec3 sum = vec3( 0.0 );
	for ( int i = 0; i < uLightCount; i ++ ) {
		int type = int( uLightA[ i ].w );
		if ( type == 2 ) continue;
		vec3 d = uLightA[ i ].xyz - P;
		float d2 = dot( d, d );
		vec3 L = d * inversesqrt( d2 );
		float NoL = dot( N, L );
		if ( NoL <= 0.0 ) continue;
		vec3 I = uLightC[ i ].rgb;
		if ( type == 0 ) {
			I *= spotProfile( i, - L );
			if ( uLightD[ i ].y >= 0.0 ) I *= spotTap( int( uLightD[ i ].y ), P + N * 0.02 );
		}
		sum += I * NoL * inverseSquare( d2 );
	}
	return sum;
}

/* Diffuse radiance leaving a surface hit by a ray: sun + lamps + every earlier bounce. Negative emission belongs to a
   mesh that is a lamp itself, see LightRig.collectGlow: its light has already been counted. Needs SKY. */
vec3 hitRadiance( vec3 P, vec3 N, vec3 V, vec3 albedo, vec3 emissive ) {
	vec3 E = localIrradiance( P, N );
	float NoL = dot( N, uSunDir );
	if ( NoL > 0.0 ) E += uSunColor * NoL * sunTap( P + N * 0.03 );
	/* inside the probe volume every earlier bounce is known; beyond it, open ground under open sky */
	vec4 p = sampleProbes( P, N, V );
	E += mix( skyIrradiance( N ), p.rgb, p.a );
	return max( emissive, 0.0 ) + albedo * E * INV_PI;
}
`;
