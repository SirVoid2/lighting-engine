/**
 * Percentage-Closer Soft Shadows.
 *
 * A blocker search measures how far the occluder floats above the receiver; that distance times
 * the light's angular size is the penumbra radius. Contact points therefore stay razor-sharp and
 * edges soften with distance, exactly like the half-degree disc of the real sun.
 *
 * Bias is analytic: each tap is compared against the receiver's own tangent plane, so even
 * grazing surfaces need no large constant offset (no acne, no peter-panning).
 */

/** Progressive Poisson disk (Mitchell best-candidate): every prefix is itself well distributed. */
function poissonDisk( count ) {

	let seed = 9187;
	const random = () => ( seed = ( seed * 1664525 + 1013904223 ) >>> 0 ) / 4294967296;
	const points = [ [ 0, 0 ] ];

	while ( points.length < count ) {

		let best = null, bestDistance = - 1;
		for ( let k = 0; k < 24 * points.length; k ++ ) {

			const r = Math.sqrt( random() ), a = random() * Math.PI * 2;
			const x = r * Math.cos( a ), y = r * Math.sin( a );
			let nearest = ( 1.12 - r ) ** 2;
			for ( const p of points ) nearest = Math.min( nearest, ( p[ 0 ] - x ) ** 2 + ( p[ 1 ] - y ) ** 2 );
			if ( nearest > bestDistance ) { bestDistance = nearest; best = [ x, y ]; }

		}

		points.push( best );

	}

	return points.map( ( p ) => `vec2( ${ p[ 0 ].toFixed( 5 ) }, ${ p[ 1 ].toFixed( 5 ) } )` ).join( ', ' );

}

export const PCSS_TAPS = 32;

export const SHADOWS = /* glsl */`
uniform sampler2D uSunShadow;
uniform mat4 uSunMatrix;        // world → ( u, v, metres from the light plane )
uniform mat3 uSunBasis;         // world direction → light space ( z towards the sun )
uniform vec4 uSunShadowInfo;    // x coverage (m), y depth range (m), z texel (m), w tan( angular radius ) · softness
uniform vec4 uShadowSettings;   // x darkness, y PCSS on/off, z blocker taps, w filter taps

const vec2 POISSON[ ${ PCSS_TAPS } ] = vec2[ ${ PCSS_TAPS } ]( ${ poissonDisk( PCSS_TAPS ) } );

mat2 rotation2( float a ) { float c = cos( a ), s = sin( a ); return mat2( c, s, - s, c ); }

/* One hard tap: volumetrics, ray hits, dust. Returns 1 outside the map and past its far plane. */
float sunTap( vec3 P ) {
	vec3 q = ( uSunMatrix * vec4( P, 1.0 ) ).xyz;
	if ( q.x <= 0.0 || q.x >= 1.0 || q.y <= 0.0 || q.y >= 1.0 || q.z >= uSunShadowInfo.y ) return 1.0;
	return step( q.z, textureLod( uSunShadow, q.xy, 0.0 ).r * uSunShadowInfo.y );
}

float sunVisibility( vec3 P, vec3 N, float angle ) {
	float coverage = uSunShadowInfo.x, texel = uSunShadowInfo.z;
	vec3 n = uSunBasis * N;
	float nz = max( n.z, 0.06 );
	vec2 slope = clamp( n.xy / nz, - 8.0, 8.0 );
	float slant = length( slope );

	vec3 q = ( uSunMatrix * vec4( P + N * texel * ( 0.8 + 0.5 * min( slant, 3.0 ) ), 1.0 ) ).xyz;
	/* beside the map or past its far plane nothing was recorded, which means open sun, not shade */
	if ( q.x <= 0.002 || q.x >= 0.998 || q.y <= 0.002 || q.y >= 0.998 || q.z >= uSunShadowInfo.y ) return 1.0;

	mat2 rot = rotation2( angle * TAU );
	float bias = texel * ( 0.6 + 0.7 * slant );
	float range = uSunShadowInfo.y;

	if ( uShadowSettings.y < 0.5 ) {
		float lit = 0.0;
		for ( int i = 0; i < 8; i ++ ) {
			vec2 o = rot * POISSON[ i ] * texel * 1.2;
			lit += step( q.z + dot( o, slope ) - bias, textureLod( uSunShadow, q.xy + o / coverage, 0.0 ).r * range );
		}
		return mix( 1.0, lit / 8.0, uShadowSettings.x );
	}

	/* 1 — blocker search over the widest penumbra this receiver could possibly have */
	float spread = uSunShadowInfo.w;
	float search = clamp( q.z * spread, texel * 2.0, 1.6 );
	int blockerTaps = int( uShadowSettings.z ), filterTaps = int( uShadowSettings.w );
	float sum = 0.0, count = 0.0;
	for ( int i = 0; i < blockerTaps; i ++ ) {
		vec2 o = rot * POISSON[ i ] * search;
		float d = textureLod( uSunShadow, q.xy + o / coverage, 0.0 ).r * range;
		if ( d < q.z + dot( o, slope ) - bias ) { sum += d; count += 1.0; }
	}
	if ( count < 0.5 ) return 1.0;

	/* 2 — penumbra radius from similar triangles, 3 — filter */
	float penumbra = max( ( q.z - sum / count ) * spread, texel * 0.75 );
	float lit = 0.0;
	for ( int i = 0; i < filterTaps; i ++ ) {
		vec2 o = rot * POISSON[ i ] * penumbra;
		lit += step( q.z + dot( o, slope ) - bias, textureLod( uSunShadow, q.xy + o / coverage, 0.0 ).r * range );
	}
	return mix( 1.0, lit / float( filterTaps ), uShadowSettings.x );
}
`;

export const SPOT_SHADOWS = /* glsl */`
uniform sampler2D uSpotShadow;    // 2 × 2 atlas of perspective depth maps
uniform mat4 uSpotMatrix[ 4 ];
uniform vec4 uSpotInfo[ 4 ];      // near, far, tan( half fov ), texel angle

float spotDepth( int slot, vec2 uv ) {
	vec2 tile = vec2( float( slot & 1 ), float( slot >> 1 ) );
	float d = textureLod( uSpotShadow, ( tile + clamp( uv, 0.002, 0.998 ) ) * 0.5, 0.0 ).r;
	float n = uSpotInfo[ slot ].x, f = uSpotInfo[ slot ].y;
	return n * f / ( f - d * ( f - n ) );
}

float spotTap( int slot, vec3 P ) {
	vec4 c = uSpotMatrix[ slot ] * vec4( P, 1.0 );
	if ( c.w <= 0.0 ) return 0.0;
	return step( c.w * 0.995 - 0.01, spotDepth( slot, c.xy / c.w * 0.5 + 0.5 ) );
}

float spotVisibility( int slot, vec3 P, vec3 N, vec3 L, float sourceRadius, float angle ) {
	float NoL = max( dot( N, L ), 0.05 );
	float dist0 = ( uSpotMatrix[ slot ] * vec4( P, 1.0 ) ).w;
	float texel = uSpotInfo[ slot ].w * dist0;
	vec4 c = uSpotMatrix[ slot ] * vec4( P + N * texel * ( 1.0 + min( 1.0 / NoL, 4.0 ) ), 1.0 );
	if ( c.w <= 0.0 ) return 0.0;
	vec2 uv = c.xy / c.w * 0.5 + 0.5;
	float zr = c.w, tanHalf = uSpotInfo[ slot ].z;
	float bias = texel * ( 1.0 + 1.5 * sqrt( 1.0 - NoL * NoL ) / NoL );
	mat2 rot = rotation2( angle * TAU );
	int blockerTaps = int( uShadowSettings.z ), filterTaps = int( uShadowSettings.w );

	float sum = 0.0, count = 0.0;
	float search = sourceRadius / ( zr * tanHalf * 2.0 ) * 2.5;
	for ( int i = 0; i < blockerTaps; i ++ ) {
		float d = spotDepth( slot, uv + rot * POISSON[ i ] * search );
		if ( d < zr - bias * ( 1.0 + length( POISSON[ i ] ) * search * zr * 2.0 * tanHalf / texel * 0.35 ) ) { sum += d; count += 1.0; }
	}
	if ( count < 0.5 ) return 1.0;

	float zb = sum / count;
	float penumbra = max( sourceRadius * ( zr - zb ) / zb / ( zr * tanHalf * 2.0 ), 0.8 * uSpotInfo[ slot ].w / ( 2.0 * tanHalf ) );
	float widen = penumbra * zr * 2.0 * tanHalf / NoL * 0.6;
	float lit = 0.0;
	for ( int i = 0; i < filterTaps; i ++ ) {
		vec2 o = rot * POISSON[ i ];
		lit += step( zr - bias - widen * length( o ) * 0.5, spotDepth( slot, uv + o * penumbra ) );
	}
	return mix( 1.0, lit / float( filterTaps ), uShadowSettings.x );
}
`;
