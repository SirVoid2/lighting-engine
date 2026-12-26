/**
 * Shared GLSL ES 3.00 building blocks. Every engine shader is assembled from these strings.
 * House rules (they keep Direct3D/ANGLE compile times short and results deterministic):
 *   – only `texelFetch` / `textureLod` inside loops and branches
 *   – loop bounds come from uniforms, never from large literals
 */

export const COMMON = /* glsl */`
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp samplerCube;

#define PI 3.141592653589793
#define TAU 6.283185307179586
#define INV_PI 0.3183098861837907
#define saturate( x ) clamp( x, 0.0, 1.0 )

float sq( float x ) { return x * x; }
float pow5( float x ) { float x2 = x * x; return x2 * x2 * x; }
float luma( vec3 c ) { return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ); }
float maxOf( vec3 c ) { return max( c.x, max( c.y, c.z ) ); }

/* One NaN in a temporal history would spread for ever: swap anything non-finite for black. */
vec4 sane( vec4 c ) { return c.x >= 0.0 && c.y >= 0.0 && c.z >= 0.0 && maxOf( c.rgb ) < 6.5e4 && c.a > - 1.0e9 && c.a < 1.0e9 ? c : vec4( 0.0, 0.0, 0.0, 1.0 ); }

/* Branch-light orthonormal basis (Duff et al. 2017). */
void basis( vec3 n, out vec3 t, out vec3 b ) {
	float s = n.z >= 0.0 ? 1.0 : - 1.0;
	float a = - 1.0 / ( s + n.z );
	float c = n.x * n.y * a;
	t = vec3( 1.0 + s * n.x * n.x * a, s * c, - s * n.x );
	b = vec3( c, s + n.y * n.y * a, - n.y );
}

/* Brushed-metal frame. The angle is measured from the horizontal tangent, so lathe marks run true
   around any turned form; t is the direction in which reflections are smeared. */
void brushFrame( vec3 n, float angle, out vec3 t, out vec3 b ) {
	vec3 h = cross( vec3( 0.0, 1.0, 0.0 ), n );
	if ( dot( h, h ) < 1e-4 ) h = vec3( 1.0, 0.0, 0.0 );
	h = normalize( h - n * dot( h, n ) );
	vec3 v = cross( n, h );
	float c = cos( angle ), s = sin( angle );
	t = h * c + v * s;
	b = v * c - h * s;
}

vec2 octEncode( vec3 n ) {
	n /= abs( n.x ) + abs( n.y ) + abs( n.z );
	vec2 p = n.xy;
	if ( n.z < 0.0 ) p = ( 1.0 - abs( p.yx ) ) * vec2( p.x >= 0.0 ? 1.0 : - 1.0, p.y >= 0.0 ? 1.0 : - 1.0 );
	return p;
}

vec3 octDecode( vec2 p ) {
	vec3 n = vec3( p, 1.0 - abs( p.x ) - abs( p.y ) );
	if ( n.z < 0.0 ) n.xy = ( 1.0 - abs( n.yx ) ) * vec2( n.x >= 0.0 ? 1.0 : - 1.0, n.y >= 0.0 ? 1.0 : - 1.0 );
	return normalize( n );
}

vec3 cosineDirection( vec3 n, vec2 u ) {
	float z = 1.0 - 2.0 * u.x;
	float r = sqrt( max( 0.0, 1.0 - z * z ) );
	float phi = TAU * u.y;
	return normalize( n * 1.0001 + vec3( r * cos( phi ), r * sin( phi ), z ) );
}

float hash12( vec2 p ) {
	vec3 q = fract( vec3( p.xyx ) * 0.1031 );
	q += dot( q, q.yzx + 33.33 );
	return fract( ( q.x + q.y ) * q.z );
}
`;

/** Per-view matrices. The same uniform objects are shared by all passes of a view. */
export const VIEW = /* glsl */`
uniform mat4 uProj, uInvProj, uView, uInvView, uViewProj, uPrevViewProj;
uniform vec3 uCamPos;
uniform vec2 uRes, uInvRes;
uniform float uTime;
uniform int uFrame;

float linearZ( float depth ) { return uProj[ 3 ][ 2 ] / ( depth * 2.0 - 1.0 + uProj[ 2 ][ 2 ] ); }

/* View-space position of a pixel from its positive linear depth. */
vec3 viewPosition( vec2 uv, float z ) {
	vec2 ndc = uv * 2.0 - 1.0;
	return vec3( ( ndc.x + uProj[ 2 ][ 0 ] ) / uProj[ 0 ][ 0 ], ( ndc.y + uProj[ 2 ][ 1 ] ) / uProj[ 1 ][ 1 ], - 1.0 ) * z;
}

vec3 viewRay( vec2 uv ) { return normalize( mat3( uInvView ) * viewPosition( uv, 1.0 ) ); }
`;

/** Blue noise in space × R2 low-discrepancy sequence in time. */
export const NOISE = /* glsl */`
uniform sampler2D uBlueNoise;

float blueNoise( ivec2 p, int dim ) {
	ivec2 o = ivec2( fract( float( dim ) * vec2( 0.7548776662, 0.5698402910 ) ) * 64.0 );
	return texelFetch( uBlueNoise, ( p + o ) & 63, 0 ).r;
}

vec2 r2( int n ) {
	return vec2( uint( n ) * 3242174889u, uint( n ) * 2447445414u ) * 2.3283064365386963e-10;
}

vec2 noise2( ivec2 p, int dim, int n ) {
	return fract( vec2( blueNoise( p, dim ), blueNoise( p, dim + 1 ) ) + r2( n ) );
}

float noise1( ivec2 p, int dim, int n ) {
	return fract( blueNoise( p, dim ) + r2( n ).x );
}
`;

/**
 * G-buffer layout (4 × RGBA16F + depth):
 *   tAlbedo   rgb linear base colour          a metalness, 2 + packed anisotropy for brushed metal,
 *                                               −1 for the glowing face of a light panel
 *   tNormal   xyz view-space shading normal   w perceptual roughness
 *   tEmissive rgb emitted radiance            a cavity AO; negative marks a planar-mirror surface
 *   tMotion   xy screen motion (uv)           zw geometric normal, octahedral, view space
 *   tLinear   r front-face depth, g back-face depth (metres) — the thickness buffer
 */
export const GBUFFER = /* glsl */`
uniform sampler2D tAlbedo, tNormal, tEmissive, tMotion, tLinear;

const float SKY_Z = 1.0e5;

struct Surface {
	float z;
	vec3 Pv, P, V;
	vec3 Nv, N, Ng;
	vec3 albedo, diffuse, f0, emissive;
	float metal, rough, ao, planar;
	float panel;                   // 1 on the glowing face of a light panel
	float aniso, anisoAngle;
	float lobe;                    // extra width of analytic highlights, squared
};

Surface readSurface( ivec2 px, vec2 uv ) {
	Surface s;
	s.z = texelFetch( tLinear, px, 0 ).r;
	vec4 a = texelFetch( tAlbedo, px, 0 ), n = texelFetch( tNormal, px, 0 );
	vec4 m = texelFetch( tMotion, px, 0 );
	#ifdef NO_EMISSIVE
		vec4 e = vec4( 0.0, 0.0, 0.0, 1.0 );      // saves a texture slot where nobody asks for it
	#else
		vec4 e = texelFetch( tEmissive, px, 0 );
	#endif
	mat3 toWorld = mat3( uInvView );
	s.Pv = viewPosition( uv, s.z );
	s.P = ( uInvView * vec4( s.Pv, 1.0 ) ).xyz;
	s.V = normalize( uCamPos - s.P );
	s.Nv = normalize( n.xyz + 1e-6 );
	s.N = toWorld * s.Nv;
	s.Ng = toWorld * octDecode( m.zw );
	s.panel = a.a < - 0.5 ? 1.0 : 0.0;
	s.metal = max( a.a, 0.0 ); s.aniso = 0.0; s.anisoAngle = 0.0; s.lobe = 0.0;
	if ( a.a > 1.5 ) {
		float p = floor( a.a - 2.0 + 0.5 );
		s.metal = 1.0;
		s.anisoAngle = floor( p / 32.0 ) / 64.0 * PI;
		s.aniso = mod( p, 32.0 ) / 31.0;
	}
	s.albedo = a.rgb;
	s.diffuse = a.rgb * ( 1.0 - s.metal );
	s.f0 = mix( vec3( 0.04 ), a.rgb, s.metal );
	s.rough = clamp( n.w, 0.02, 1.0 );
	s.emissive = e.rgb;
	s.ao = abs( e.a );
	s.planar = e.a < 0.0 ? 1.0 : 0.0;
	return s;
}
`;
