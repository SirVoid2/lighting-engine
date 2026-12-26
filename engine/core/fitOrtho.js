import * as THREE from 'three';

/**
 * Smallest square orthographic frame that sees all of `bounds` when looking along −`direction`.
 * Shared by the sun's shadow map and the caustics map.
 *
 * @returns {{ x, y, size, cx, cy, top, depth, toMap }}  `toMap`: world → ( u, v, metres from the top plane )
 */
export function fitOrtho( bounds, direction, snap = 0 ) {

	const up = Math.abs( direction.y ) > 0.99 ? new THREE.Vector3( 0, 0, 1 ) : new THREE.Vector3( 0, 1, 0 );
	const x = new THREE.Vector3().crossVectors( up, direction ).normalize();
	const y = new THREE.Vector3().crossVectors( direction, x );
	const lo = new THREE.Vector3( Infinity, Infinity, Infinity ), hi = lo.clone().negate(), c = new THREE.Vector3();

	for ( let i = 0; i < 8; i ++ ) {

		c.set( i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y, i & 4 ? bounds.max.z : bounds.min.z );
		c.set( c.dot( x ), c.dot( y ), c.dot( direction ) );
		lo.min( c );
		hi.max( c );

	}

	const size = Math.max( hi.x - lo.x, hi.y - lo.y ) * 1.02 + 0.1;
	// Snapping to whole texels keeps shadow edges from crawling when the frame moves.
	const align = ( v ) => snap ? Math.round( v / ( size / snap ) ) * ( size / snap ) : v;
	const cx = align( ( lo.x + hi.x ) / 2 ), cy = align( ( lo.y + hi.y ) / 2 ), top = hi.z + 0.5, depth = top - lo.z + 0.5;

	const toMap = new THREE.Matrix4().set(
		x.x / size, x.y / size, x.z / size, 0.5 - cx / size,
		y.x / size, y.y / size, y.z / size, 0.5 - cy / size,
		- direction.x, - direction.y, - direction.z, top,
		0, 0, 0, 1 );

	return { x, y, size, cx, cy, top, depth, toMap };

}
