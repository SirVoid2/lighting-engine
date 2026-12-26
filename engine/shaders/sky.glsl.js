/**
 * Physically based atmosphere: Rayleigh + Mie single scattering, ozone absorption and
 * infinite-bounce multiple scattering (Hillaire 2020). Distances in megametres.
 */

/**
 * Scattering or absorption per megametre at sea level, at 615, 550 and 465 nm: the dominant
 * wavelengths of the sRGB primaries. The usual 680 nm for red misses the ozone band around 600 nm,
 * and with it the blue of the blue hour.
 */
export const AIR = {
	rayleigh: [ 8.59, 13.558, 26.9 ],
	ozone: [ 2.58, 1.881, 0.236 ],
	aerosol: [ 0.894, 1.0, 1.183 ]          // relative to 550 nm: haze is a little bluer than dust (Ångström exponent 1)
};

/** Aerosol extinction at sea level, from turbidity: total optical depth over that of pure air. */
export const aerosolDensity = ( turbidity ) => 90.4 * ( turbidity > 1 ? turbidity - 0.95 : 0.05 * turbidity );

const vec3 = ( v ) => `vec3( ${ v.map( ( x ) => x.toFixed( 3 ) ).join( ', ' ) } )`;

export const ATMOSPHERE = /* glsl */`
uniform float uRayleigh, uAerosol;
const float R_GROUND = 6.360;
const float R_TOP = 6.460;

void medium( vec3 p, out vec3 rayleigh, out vec3 mie, out vec3 extinction ) {
	float km = max( length( p ) - R_GROUND, 0.0 ) * 1000.0;
	rayleigh = ${ vec3( AIR.rayleigh ) } * uRayleigh * exp( - km / 8.0 );
	vec3 haze = ${ vec3( AIR.aerosol ) } * uAerosol * exp( - km / 1.2 );
	mie = haze * 0.92;                       // the rest is absorbed
	extinction = rayleigh + haze + ${ vec3( AIR.ozone ) } * max( 0.0, 1.0 - abs( km - 25.0 ) / 15.0 );
}

float raySphere( vec3 o, vec3 d, float r ) {
	float b = dot( o, d ), c = dot( o, o ) - r * r;
	if ( c > 0.0 && b > 0.0 ) return - 1.0;
	float h = b * b - c;
	if ( h < 0.0 ) return - 1.0;
	if ( h > b * b ) return - b + sqrt( h );
	return - b - sqrt( h );
}

vec2 atmosphereUv( vec3 p, vec3 sun ) {
	float h = length( p );
	return vec2( 0.5 + 0.5 * dot( p / h, sun ), saturate( ( h - R_GROUND ) / ( R_TOP - R_GROUND ) ) );
}
`;

/**
 * Lookup of the baked sky. One texture: left half Rayleigh + multiple scattering, right half Mie,
 * and nine spherical-harmonic coefficients in the extra last row.
 */
export const SKY_ROWS = 256;

export const SKY = /* glsl */`
uniform sampler2D uSkyLut;
uniform vec3 uSunDir;
uniform float uMieG;

float miePhase( float c, float g ) {
	float g2 = g * g;
	return 3.0 / ( 8.0 * PI ) * ( 1.0 - g2 ) * ( 1.0 + c * c ) / ( ( 2.0 + g2 ) * pow( max( 1.0 + g2 - 2.0 * g * c, 1e-4 ), 1.5 ) );
}

/* g shapes the glow around the sun. Rough surfaces pass a smaller one: they would blur that glow anyway,
   and looking it up ready-blurred spares them the noise. The total light stays the same. */
vec3 sampleSky( vec3 dir, float g ) {
	float el = asin( clamp( dir.y, - 1.0, 1.0 ) );
	float v = 0.5 + 0.5 * sign( el ) * sqrt( abs( el ) / ( 0.5 * PI ) );
	vec2 h = dir.xz + vec2( 1e-6, 0.0 ), s = uSunDir.xz + vec2( 1e-6, 0.0 );
	float u = acos( clamp( dot( normalize( h ), normalize( s ) ), - 1.0, 1.0 ) ) * INV_PI;
	vec2 size = vec2( textureSize( uSkyLut, 0 ) );
	float hw = 1.0 / size.x;
	u = mix( hw, 0.5 - hw, u );
	v = clamp( v * ${ SKY_ROWS }.0, 0.5, ${ SKY_ROWS }.0 - 0.5 ) / size.y;
	vec3 rayleigh = textureLod( uSkyLut, vec2( u, v ), 0.0 ).rgb;
	vec3 mie = textureLod( uSkyLut, vec2( u + 0.5, v ), 0.0 ).rgb;
	return rayleigh + mie * miePhase( dot( dir, uSunDir ), g );
}
vec3 sampleSky( vec3 dir ) { return sampleSky( dir, uMieG ); }

/* Sky irradiance from an order-2 spherical-harmonic projection (baked whenever the sky changes). */
vec3 skyIrradiance( vec3 n ) {
	vec3 c0 = texelFetch( uSkyLut, ivec2( 0, ${ SKY_ROWS } ), 0 ).rgb;
	vec3 e = c0 * 0.886227;
	e += texelFetch( uSkyLut, ivec2( 1, ${ SKY_ROWS } ), 0 ).rgb * 1.023328 * n.y;
	e += texelFetch( uSkyLut, ivec2( 2, ${ SKY_ROWS } ), 0 ).rgb * 1.023328 * n.z;
	e += texelFetch( uSkyLut, ivec2( 3, ${ SKY_ROWS } ), 0 ).rgb * 1.023328 * n.x;
	e += texelFetch( uSkyLut, ivec2( 4, ${ SKY_ROWS } ), 0 ).rgb * 0.858086 * n.x * n.y;
	e += texelFetch( uSkyLut, ivec2( 5, ${ SKY_ROWS } ), 0 ).rgb * 0.858086 * n.y * n.z;
	e += texelFetch( uSkyLut, ivec2( 6, ${ SKY_ROWS } ), 0 ).rgb * ( 0.743125 * n.z * n.z - 0.247708 );
	e += texelFetch( uSkyLut, ivec2( 7, ${ SKY_ROWS } ), 0 ).rgb * 0.858086 * n.x * n.z;
	e += texelFetch( uSkyLut, ivec2( 8, ${ SKY_ROWS } ), 0 ).rgb * 0.429043 * ( n.x * n.x - n.y * n.y );
	return max( e, 0.0 );
}
`;

/** Night sky, drawn at the resolution of the view. Needs COMMON and VIEW. */
export const STARS = /* glsl */`
uniform float uStars;

/* One population of stars, a cell each, with peak radiance between 'least' and 'most'. Their numbers are those of
   the real sky: 500 stars brighter than magnitude 4, 5 000 than 6, 50 000 than 8, so about 3.2 times as many for
   every magnitude down. Radiances fit the moonlit preset, with the moon at half phase. Most stars are white, a few
   orange, the hot ones faintly blue. */
vec3 starField( vec3 dir, float scale, float density, float least, float most ) {
	vec3 a = abs( dir );
	vec2 uv; float face;
	if ( a.x > a.y && a.x > a.z ) { uv = dir.yz / a.x; face = dir.x > 0.0 ? 1.0 : 2.0; }
	else if ( a.y > a.z ) { uv = dir.xz / a.y; face = dir.y > 0.0 ? 3.0 : 4.0; }
	else { uv = dir.xy / a.z; face = dir.z > 0.0 ? 5.0 : 6.0; }
	vec2 g = uv * scale, id = floor( g ) + face * 211.0, f = fract( g ) - 0.5;
	/* thicker and thinner regions, so they do not look sprinkled by a machine */
	density *= 1.0 + 0.5 * sin( uv.x * 3.1 + face * 2.0 ) * sin( uv.y * 4.3 + face ) + 0.45 * sin( uv.x * 9.7 - uv.y * 7.9 );
	float h = hash12( id );
	if ( h > density ) return vec3( 0.0 );
	float flux = least * pow( mix( pow( least / most, 1.28 ), 1.0, h / density ), - 0.78 );
	vec2 o = vec2( hash12( id + 13.1 ), hash12( id + 57.3 ) ) - 0.5;
	/* what the lens makes of a point: a core one pixel wide and, around the bright ones, a trace of glow */
	float r = length( f - o * 0.76 ) / scale * uRes.y * uProj[ 1 ][ 1 ] * 0.5;
	vec3 tint = mix( vec3( 1.0, 0.80, 0.60 ), vec3( 0.80, 0.89, 1.0 ), smoothstep( 0.0, 0.45, hash12( id + 91.7 ) ) );
	return tint * flux * ( exp( - sq( r / 0.62 ) ) + 0.012 * exp( - r / 1.3 ) );
}

vec3 starlight( vec3 dir ) {
	if ( uStars <= 0.0 || dir.y <= 0.0 ) return vec3( 0.0 );
	vec3 L = starField( dir, 16.0, 0.081, 1.5e-2, 0.5 ) + starField( dir.zxy, 40.0, 0.122, 2.4e-3, 1.5e-2 ) + starField( dir.yzx, 110.0, 0.168, 3.8e-4, 2.4e-3 );
	return L * uStars * smoothstep( 0.0, 0.35, dir.y );
}
`;
