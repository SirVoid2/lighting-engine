import * as THREE from 'three';

/**
 * 64×64 void-and-cluster blue-noise mask (Ulichney 1993), generated at start-up in a few
 * milliseconds so the library ships no binary assets. One texture is shared by every pass;
 * the GLSL `blueNoise()` helper derives extra dimensions from toroidal offsets.
 */

const SIZE = 64;
const COUNT = SIZE * SIZE;
let shared = null;

function voidAndCluster() {

	const sigma = 1.9, radius = 7;
	const kernel = [];
	for ( let y = - radius; y <= radius; y ++ ) for ( let x = - radius; x <= radius; x ++ ) {

		kernel.push( [ x, y, Math.exp( - ( x * x + y * y ) / ( 2 * sigma * sigma ) ) ] );

	}

	const energy = new Float64Array( COUNT );
	const on = new Uint8Array( COUNT );
	const rank = new Int32Array( COUNT );

	const splat = ( index, sign ) => {

		const px = index % SIZE, py = ( index / SIZE ) | 0;
		for ( const [ x, y, w ] of kernel ) energy[ ( ( py + y + SIZE ) % SIZE ) * SIZE + ( px + x + SIZE ) % SIZE ] += sign * w;
		on[ index ] = sign > 0 ? 1 : 0;

	};

	const extreme = ( state, highest ) => {

		let best = - 1, value = highest ? - Infinity : Infinity;
		for ( let i = 0; i < COUNT; i ++ ) if ( on[ i ] === state && ( highest ? energy[ i ] > value : energy[ i ] < value ) ) {

			value = energy[ i ];
			best = i;

		}

		return best;

	};

	// Deterministic initial binary pattern, relaxed until the tightest cluster is the largest void.
	let seed = 1337;
	const random = () => ( seed = ( seed * 1664525 + 1013904223 ) >>> 0 ) / 4294967296;
	const ones = COUNT / 10 | 0;
	for ( let placed = 0; placed < ones; ) {

		const i = random() * COUNT | 0;
		if ( ! on[ i ] ) { splat( i, 1 ); placed ++; }

	}

	for ( let guard = 0; guard < COUNT; guard ++ ) {

		const cluster = extreme( 1, true );
		splat( cluster, - 1 );
		const hole = extreme( 0, false );
		splat( hole, 1 );
		if ( hole === cluster ) break;

	}

	const pattern = on.slice(), saved = energy.slice();
	for ( let r = ones - 1; r >= 0; r -- ) { const i = extreme( 1, true ); splat( i, - 1 ); rank[ i ] = r; }
	on.set( pattern );
	energy.set( saved );
	for ( let r = ones; r < COUNT; r ++ ) { const i = extreme( 0, false ); splat( i, 1 ); rank[ i ] = r; }

	return rank;

}

export function blueNoiseTexture() {

	if ( shared ) return shared;

	const rank = voidAndCluster();
	const data = new Float32Array( COUNT );
	for ( let i = 0; i < COUNT; i ++ ) data[ i ] = ( rank[ i ] + 0.5 ) / COUNT;

	shared = new THREE.DataTexture( data, SIZE, SIZE, THREE.RedFormat, THREE.FloatType );
	shared.minFilter = shared.magFilter = THREE.NearestFilter;
	shared.wrapS = shared.wrapT = THREE.RepeatWrapping;
	shared.needsUpdate = true;
	return shared;

}
