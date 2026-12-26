export const BRDF = /* glsl */`
/* Exact Schlick: F = F0 + ( 1 − F0 )( 1 − cosθ )^5 */
vec3 fresnelSchlick( vec3 f0, float cosTheta ) {
	return f0 + ( 1.0 - f0 ) * pow5( saturate( 1.0 - cosTheta ) );
}

float fresnelSchlick( float f0, float cosTheta ) {
	return f0 + ( 1.0 - f0 ) * pow5( saturate( 1.0 - cosTheta ) );
}

/* 1 where a surface shows an image of its surroundings (water, glass, polish), 0 where it only shines. */
float polish( float rough ) { return 1.0 - smoothstep( 0.12, 0.30, rough ); }

/* A light panel reaches a surface's gloss by one of two roads, never both. Whatever shows an image gets it with the
   traced or mirrored reflection, which knows what stands in front of the panel; anything rougher gets the analytic
   highlight, which has no noise. This is the share of the second road. */
float panelGloss( float rough ) { return smoothstep( 0.05, 0.14, rough ); }

float distributionGGX( float NoH, float a ) {
	float a2 = a * a;
	float d = NoH * NoH * ( a2 - 1.0 ) + 1.0;
	return a2 / ( PI * d * d );
}

/* Height-correlated Smith visibility, V = G / ( 4 NoL NoV ). */
float visibilitySmith( float NoL, float NoV, float a ) {
	float a2 = a * a;
	float gv = NoL * sqrt( NoV * NoV * ( 1.0 - a2 ) + a2 );
	float gl = NoV * sqrt( NoL * NoL * ( 1.0 - a2 ) + a2 );
	return 0.5 / max( gv + gl, 1e-6 );
}

/* Energy-preserving Oren–Nayar (EON, Portsmouth, Kutz & Hill 2024), returned without albedo/π split. */
float eonDirectional( float mu, float r ) {
	float m = 1.0 - mu, m2 = m * m;
	float g = 0.0571085289 * m + 0.491881867 * m2 - 0.332181442 * m2 * m + 0.0714429953 * m2 * m2;
	return ( 1.0 + r * g ) / ( 1.0 + 0.2877934 * r );
}

vec3 diffuseEON( vec3 rho, float r, vec3 N, vec3 L, vec3 V ) {
	float muI = max( dot( N, L ), 1e-4 ), muO = max( dot( N, V ), 1e-4 );
	float s = dot( L, V ) - muI * muO;
	float sF = s > 0.0 ? s / max( muI, muO ) : s;
	float AF = 1.0 / ( 1.0 + 0.2877934 * r );
	vec3 single = rho * AF * ( 1.0 + r * sF );
	float Eo = eonDirectional( muO, r ), Ei = eonDirectional( muI, r );
	float avg = AF * ( 1.0 + 0.0724882 * r );
	vec3 rhoMs = rho * rho * avg / ( vec3( 1.0 ) - rho * ( 1.0 - avg ) );
	return ( single + rhoMs * max( 1e-7, 1.0 - Eo ) * max( 1e-7, 1.0 - Ei ) / max( 1e-7, 1.0 - avg ) ) * INV_PI;
}

/* Split-sum environment BRDF (Karis analytic fit) with multi-scatter energy compensation. */
vec3 environmentBRDF( vec3 f0, float rough, float NoV ) {
	const vec4 c0 = vec4( - 1.0, - 0.0275, - 0.572, 0.022 );
	const vec4 c1 = vec4( 1.0, 0.0425, 1.04, - 0.04 );
	vec4 r = rough * c0 + c1;
	float a004 = min( r.x * r.x, exp2( - 9.28 * NoV ) ) * r.x + r.y;
	vec2 ab = vec2( - 1.04, 1.04 ) * a004 + r.zw;
	vec3 single = f0 * ab.x + ab.y;
	float ess = ab.x + ab.y;
	return single * ( 1.0 + f0 * ( 1.0 / max( ess, 0.05 ) - 1.0 ) );
}

/* Bounded VNDF sampling of the GGX distribution (Dupuy & Benyoub 2023, isotropic or anisotropic). */
vec3 sampleVNDF( vec3 V, vec2 alpha, vec2 u ) {
	vec3 Vh = normalize( vec3( alpha * V.xy, V.z ) );
	float phi = TAU * u.x;
	float z = ( 1.0 - u.y ) * ( 1.0 + Vh.z ) - Vh.z;
	float r = sqrt( saturate( 1.0 - z * z ) );
	vec3 h = vec3( r * cos( phi ), r * sin( phi ), z ) + Vh;
	return normalize( vec3( alpha * h.xy, max( h.z, 1e-4 ) ) );
}

void anisotropicAlpha( float rough, float aniso, out vec2 alpha ) {
	float a = max( rough * rough, 0.0008 );
	alpha = vec2( mix( a, 1.0, aniso * aniso ), a );
}

/* A small round source mirrored in something as smooth as still water is a disc. A microfacet lobe, with its long
   tails, would draw the sun as a streak. 'radius' is the angular radius of the source, 'blur' the softness of its
   rim. Returns radiance per unit of irradiance on a surface that faces the source. */
float sourceImage( vec3 R, vec3 L, float radius, float blur ) {
	float off = sqrt( max( 2.0 - 2.0 * dot( R, L ), 0.0 ) );
	return ( 1.0 - smoothstep( radius - blur, radius + blur, off ) ) / ( PI * ( radius * radius + 0.3 * blur * blur ) );
}

/* Direct specular lobe for a punctual or tiny source; widened by the source's angular size. */
vec3 specularGGX( Surface s, vec3 L, float NoL, float sourceAlpha ) {
	vec3 H = normalize( L + s.V );
	float NoV = max( dot( s.N, s.V ), 1e-3 ), NoH = saturate( dot( s.N, H ) );
	vec3 F = fresnelSchlick( s.f0, saturate( dot( s.V, H ) ) );
	float a = max( s.rough * s.rough, 0.0016 );
	if ( s.aniso > 0.0 ) {
		vec3 T, B;
		brushFrame( s.N, s.anisoAngle, T, B );
		vec2 al;
		anisotropicAlpha( s.rough, s.aniso, al );
		al = min( sqrt( al * al + s.lobe ) + sourceAlpha, 1.0 );
		float ToH = dot( T, H ), BoH = dot( B, H );
		float d = sq( ToH / al.x ) + sq( BoH / al.y ) + NoH * NoH;
		float D = 1.0 / ( PI * al.x * al.y * d * d );
		return F * D * visibilitySmith( NoL, NoV, sqrt( al.x * al.y ) );
	}
	/* flat, and smooth as standing water: an image of the source instead of a highlight */
	float still = ( 1.0 - smoothstep( 0.03, 0.06, s.rough ) ) * ( 1.0 - smoothstep( 1.0e-6, 1.0e-5, s.lobe ) );
	vec3 image = still > 0.0 ? F * sourceImage( reflect( - s.V, s.N ), L, max( 2.0 * sourceAlpha, 1.0e-3 ), s.rough * s.rough + 0.0005 ) / max( NoL, 0.02 ) : vec3( 0.0 );
	a = sqrt( a * a + s.lobe );
	return mix( F * distributionGGX( NoH, min( a + sourceAlpha, 1.0 ) ) * visibilitySmith( NoL, NoV, a ), image, still );
}
`;

/** Linearly Transformed Cosines for rectangular area lights (Heitz et al. 2016). */
export const LTC = /* glsl */`
uniform sampler2D uLtc1, uLtc2;

vec3 ltcEdge( vec3 v1, vec3 v2 ) {
	float x = dot( v1, v2 ), y = abs( x );
	float a = 0.8543985 + ( 0.4965155 + 0.0145206 * y ) * y;
	float b = 3.4175940 + ( 4.1616724 + y ) * y;
	float v = a / b;
	float t = x > 0.0 ? v : 0.5 * inversesqrt( max( 1.0 - x * x, 1e-7 ) ) - v;
	return cross( v1, v2 ) * t;
}

/* Form factor of a rectangle (centre c, half axes u/v, facing −cross) under the transformed cosine lobe. */
float ltcRect( vec3 N, vec3 V, vec3 P, mat3 inv, vec3 c, vec3 hu, vec3 hv ) {
	vec3 T1 = normalize( V - N * dot( V, N ) + 1e-5 );
	vec3 T2 = - cross( N, T1 );
	mat3 M = inv * transpose( mat3( T1, T2, N ) );
	vec3 q0 = normalize( M * ( c + hu - hv - P ) );
	vec3 q1 = normalize( M * ( c - hu - hv - P ) );
	vec3 q2 = normalize( M * ( c - hu + hv - P ) );
	vec3 q3 = normalize( M * ( c + hu + hv - P ) );
	vec3 f = ltcEdge( q0, q1 ) + ltcEdge( q1, q2 ) + ltcEdge( q2, q3 ) + ltcEdge( q3, q0 );
	float l = length( f );
	return max( ( l * l + f.z ) / ( l + 1.0 ), 0.0 );
}

vec2 ltcUv( float rough, float NoV ) {
	return vec2( rough, sqrt( 1.0 - saturate( NoV ) ) ) * ( 63.0 / 64.0 ) + 0.5 / 64.0;
}
`;
