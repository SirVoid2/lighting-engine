/** Dual-lobe Henyey–Greenstein phase function of airborne dust. */
export const G_FORWARD = 0.72;
export const G_BACKWARD = - 0.25;

export const PHASE = /* glsl */`
float henyeyGreenstein( float c, float g ) {
	return ( 1.0 - g * g ) / ( 4.0 * PI * pow( max( 1.0 + g * g - 2.0 * g * c, 1e-4 ), 1.5 ) );
}
float dustPhase( float c ) {
	return mix( henyeyGreenstein( c, ${ G_BACKWARD.toFixed( 2 ) } ), henyeyGreenstein( c, ${ G_FORWARD.toFixed( 2 ) } ), 0.68 );
}
`;

/** Aerial perspective: clear air between lens and subject lets distance sink into sky colour. Needs SKY. */
export const AERIAL = /* glsl */`
uniform vec3 uClearAir;          // extinction of clear air, per metre
uniform vec3 uAureole;           // light the sun (or moon) loses into its own halo

/* Forward peak of large aerosols: the glow photographers see around the sun, faint in clean air. */
vec3 aureole( vec3 dir ) {
	float c = dot( dir, uSunDir );
	return uAureole * smoothstep( - 0.02, 0.05, dir.y ) * 1.386e-4 * pow( max( 1.0 + 0.9604 - 1.96 * c, 1e-5 ), - 1.5 );
}

vec3 aerial( vec3 L, vec3 dir, float d ) {
	vec3 T = exp( - uClearAir * d );
	return L * T + sampleSky( normalize( vec3( dir.x, max( dir.y, 0.012 ), dir.z ) ) ) * ( 1.0 - T );
}
`;

/**
 * Things as they appear through the scene's own haze. Reflections use this, so a chrome sphere on a
 * misty morning mirrors the same milky sky, and a puddle the same pale mountains, that the camera sees
 * directly. Needs SKY and PHASE.
 */
export const HAZE = AERIAL + /* glsl */`
uniform vec4 uHaze;              // rgb tint, a transmittance along the full march distance
uniform vec3 uHazeSun;           // sunlight available for scattering
uniform float uHazeReach;        // that march distance (m)

vec3 inHaze( vec3 L, vec3 dir, float transmittance ) {
	if ( transmittance > 0.999 ) return L;
	vec3 ambient = 0.4 * INV_PI * ( skyIrradiance( vec3( 0.0, 1.0, 0.0 ) ) + skyIrradiance( vec3( 0.0, - 1.0, 0.0 ) ) );
	return L * transmittance + ( uHazeSun * dustPhase( dot( dir, uSunDir ) ) + ambient ) * uHaze.rgb * ( 1.0 - transmittance );
}

/* Rough surfaces would blur the halo beyond recognition, and one ray in a hundred that finds it would only sparkle. */
vec3 hazySky( vec3 dir, float rough ) {
	vec3 L = sampleSky( dir, uMieG * ( 1.0 - 0.4 * smoothstep( 0.04, 0.30, rough ) ) );
	return inHaze( L + aureole( dir ) * ( 1.0 - smoothstep( 0.04, 0.14, rough ) ), dir, uHaze.a );
}
vec3 hazySky( vec3 dir ) { return hazySky( dir, 0.0 ); }

/* What is left of the air over 'd' metres. The first ten are ignored: up close it may well lie in shade. */
float hazeOver( float d ) { return pow( uHaze.a, saturate( ( d - 10.0 ) / uHazeReach ) ); }

/* An object 'd' metres away, as a mirror shows it */
vec3 throughAir( vec3 L, vec3 dir, float d ) {
	if ( d > 30.0 ) L = aerial( L, dir, d );
	return inHaze( L, dir, hazeOver( d ) );
}
`;
