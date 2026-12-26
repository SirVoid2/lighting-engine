import * as THREE from 'three';

/** Colour temperature the virtual camera treats as neutral white (daylight film). */
export const NEUTRAL_KELVIN = 5600;

/** CIE 1931 chromaticity of a Planckian radiator, 1000 K – 25000 K (Kim et al. cubic fit). */
function planckianXY( kelvin ) {

	const T = Math.min( Math.max( kelvin, 1000 ), 25000 );
	const t = 1000 / T;

	const x = T <= 4000
		? - 0.2661239 * t * t * t - 0.2343589 * t * t + 0.8776956 * t + 0.179910
		: - 3.0258469 * t * t * t + 2.1070379 * t * t + 0.2226347 * t + 0.240390;

	let y;
	if ( T <= 2222 ) y = - 1.1063814 * x * x * x - 1.34811020 * x * x + 2.18555832 * x - 0.20219683;
	else if ( T <= 4000 ) y = - 0.9549476 * x * x * x - 1.37418593 * x * x + 2.09137015 * x - 0.16748867;
	else y = 3.0817580 * x * x * x - 5.87338670 * x * x + 3.75112997 * x - 0.37001483;

	return [ x, y ];

}

function planckianRGB( kelvin ) {

	const [ x, y ] = planckianXY( kelvin );
	const X = x / y, Y = 1, Z = ( 1 - x - y ) / y;

	return [
		3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z,
		- 0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z,
		0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z
	];

}

export const luminance = ( r, g, b ) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const cache = new Map();

/**
 * Linear-sRGB colour of a blackbody at `kelvin`, as seen by a camera balanced for `neutral`.
 * The result always has luminance 1, so changing temperature never changes brightness.
 *
 * @returns {THREE.Color} a fresh colour, components may exceed 1
 */
export function kelvinToRGB( kelvin, neutral = NEUTRAL_KELVIN ) {

	const key = `${ Math.round( kelvin ) }/${ neutral }`;
	let rgb = cache.get( key );

	if ( ! rgb ) {

		const a = planckianRGB( kelvin ), w = planckianRGB( neutral );
		const r = Math.max( a[ 0 ] / w[ 0 ], 0 ), g = Math.max( a[ 1 ] / w[ 1 ], 0 ), b = Math.max( a[ 2 ] / w[ 2 ], 0.0015 );
		const l = luminance( r, g, b );
		rgb = [ r / l, g / l, b / l ];
		cache.set( key, rgb );

	}

	return new THREE.Color().setRGB( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ], THREE.LinearSRGBColorSpace );

}

/** Hex / CSS colour → linear colour normalised to luminance 1 (a pure tint, no brightness change). */
export function tintToRGB( hex, strength = 1 ) {

	const c = new THREE.Color( hex );
	const l = Math.max( luminance( c.r, c.g, c.b ), 1e-4 );
	c.multiplyScalar( 1 / l );
	return new THREE.Color().setRGB( 1 + ( c.r - 1 ) * strength, 1 + ( c.g - 1 ) * strength, 1 + ( c.b - 1 ) * strength, THREE.LinearSRGBColorSpace );

}

/** Unit vector pointing from the ground towards the sun. Azimuth 0° = −Z (north), 90° = +X (east). */
export function sunDirection( elevation, azimuth, target = new THREE.Vector3() ) {

	const e = THREE.MathUtils.degToRad( elevation ), a = THREE.MathUtils.degToRad( azimuth );
	return target.set( Math.sin( a ) * Math.cos( e ), Math.sin( e ), - Math.cos( a ) * Math.cos( e ) );

}
