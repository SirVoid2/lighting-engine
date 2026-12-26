import * as THREE from 'three';
import { uniforms } from './Pass.js';

/**
 * Bounding-volume hierarchy of the static scene, packed into float textures.
 *
 * Gives screen-space effects the one thing they lack: knowledge of what is off-screen, behind the
 * camera or hidden behind another object. Binned-SAH build, depth-first layout with skip links.
 *
 * Meshes opt out with `mesh.userData.gi = false`; hidden low-poly stand-ins opt in with
 * `mesh.userData.giProxy = true` (never drawn, only traced). Stand-ins are one-sided, so a detailed
 * surface that dips a little below its own stand-in still sees the sky.
 */

const WIDTH = 1024;
const LEAF = 4;
const BINS = 14;
const MAX_QUADS = 16;

export class SceneBVH {

	constructor( { maxTriangles = 400000 } = {} ) {

		this.maxTriangles = maxTriangles;
		this.uniforms = uniforms( { uBvh: null, uBvhRows: new THREE.Vector2(), uBvhCount: 0, uQuadRadiance: Array.from( { length: MAX_QUADS }, () => new THREE.Vector3() ) } );
		this.bounds = new THREE.Box3();
		this.materials = [];
		this.triangleCount = 0;

	}

	get ready() {

		return this.uniforms.uBvhCount.value > 0;

	}

	/**
	 * @param {THREE.Mesh[]} meshes      Opaque, static meshes in their final world pose.
	 * @param {(material, mesh) => {albedo: THREE.Color, emissive: THREE.Color, roughness: number, metal: 0|1}} describe
	 * @param {Array} quads              Area-light rectangles: `{ center, u, v, entry }`.
	 */
	build( meshes, describe, quads = [] ) {

		const positions = [], owners = [];
		const matrix = new THREE.Matrix4(), instance = new THREE.Matrix4(), v = new THREE.Vector3(), w = new THREE.Vector3();
		const corner = [ new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3() ];
		this.materials = [];
		const lookup = new Map();

		for ( const mesh of meshes ) {

			const geometry = mesh.geometry, attribute = geometry.attributes.position, index = geometry.index;
			const groups = Array.isArray( mesh.material ) ? geometry.groups : [ { start: 0, count: Infinity, materialIndex: 0 } ];
			const copies = mesh.isInstancedMesh ? mesh.count : 1;

			for ( let copy = 0; copy < copies; copy ++ ) {

				matrix.copy( mesh.matrixWorld );
				if ( mesh.isInstancedMesh ) { mesh.getMatrixAt( copy, instance ); matrix.multiply( instance ); }
				const flip = matrix.determinant() < 0;

				for ( const group of groups ) {

					const material = Array.isArray( mesh.material ) ? mesh.material[ group.materialIndex ] : mesh.material;
					const key = material.uuid + ( mesh.userData.giAlbedo ? mesh.uuid : '' );
					if ( ! lookup.has( key ) ) { lookup.set( key, this.materials.length ); this.materials.push( { ...describe( material, mesh ) } ); }
					// The fraction marks stand-ins: the tracer treats them as one-sided.
					const owner = lookup.get( key ) + ( mesh.userData.giProxy ? 0.5 : 0 );
					const total = index ? index.count : attribute.count;
					const end = Math.min( total, group.start + group.count );

					for ( let i = group.start; i + 2 < end; i += 3 ) {

						for ( let k = 0; k < 3; k ++ ) {

							const j = i + ( flip ? 2 - k : k );
							corner[ k ].fromBufferAttribute( attribute, index ? index.getX( j ) : j ).applyMatrix4( matrix );

						}

						// Slivers of zero area have no normal and nothing to contribute.
						if ( v.subVectors( corner[ 1 ], corner[ 0 ] ).cross( w.subVectors( corner[ 2 ], corner[ 0 ] ) ).lengthSq() < 1e-18 ) continue;
						for ( const c of corner ) positions.push( c.x, c.y, c.z );
						owners.push( owner );

					}

				}

			}

			if ( owners.length > this.maxTriangles ) {

				console.warn( `[lighting-engine] BVH skipped: more than ${ this.maxTriangles } triangles. Mark dense meshes with userData.gi = false and add a userData.giProxy stand-in.` );
				this.uniforms.uBvhCount.value = 0;
				return false;

			}

		}

		for ( const quad of quads.slice( 0, MAX_QUADS ) ) {

			quad.entry = quads.indexOf( quad );
			const c = [ [ 1, - 1 ], [ - 1, - 1 ], [ - 1, 1 ], [ 1, 1 ] ].map( ( [ a, b ] ) => quad.center.clone().addScaledVector( quad.u, a ).addScaledVector( quad.v, b ) );
			for ( const t of [ [ 0, 1, 2 ], [ 0, 2, 3 ] ] ) { for ( const k of t ) positions.push( c[ k ].x, c[ k ].y, c[ k ].z ); owners.push( - quad.entry - 1 ); }

		}

		this.triangleCount = owners.length;
		if ( ! owners.length ) { this.uniforms.uBvhCount.value = 0; return false; }

		this._pack( new Float32Array( positions ), owners );
		return true;

	}

	_pack( p, owners ) {

		const n = owners.length;
		const centroid = new Float32Array( n * 3 ), lo = new Float32Array( n * 3 ), hi = new Float32Array( n * 3 );

		for ( let i = 0; i < n; i ++ ) for ( let a = 0; a < 3; a ++ ) {

			const x = p[ i * 9 + a ], y = p[ i * 9 + 3 + a ], z = p[ i * 9 + 6 + a ];
			lo[ i * 3 + a ] = Math.min( x, y, z );
			hi[ i * 3 + a ] = Math.max( x, y, z );
			centroid[ i * 3 + a ] = ( lo[ i * 3 + a ] + hi[ i * 3 + a ] ) * 0.5;

		}

		const order = new Uint32Array( n );
		for ( let i = 0; i < n; i ++ ) order[ i ] = i;

		const nodes = [];
		const area = ( b ) => { const x = b[ 3 ] - b[ 0 ], y = b[ 4 ] - b[ 1 ], z = b[ 5 ] - b[ 2 ]; return x < 0 ? 0 : x * y + y * z + z * x; };
		const empty = () => [ Infinity, Infinity, Infinity, - Infinity, - Infinity, - Infinity ];
		const grow = ( b, i ) => { for ( let a = 0; a < 3; a ++ ) { b[ a ] = Math.min( b[ a ], lo[ i * 3 + a ] ); b[ a + 3 ] = Math.max( b[ a + 3 ], hi[ i * 3 + a ] ); } };
		const join = ( b, c ) => { for ( let a = 0; a < 3; a ++ ) { b[ a ] = Math.min( b[ a ], c[ a ] ); b[ a + 3 ] = Math.max( b[ a + 3 ], c[ a + 3 ] ); } };

		const emit = ( start, end ) => {

			const box = empty(), cb = empty();
			for ( let k = start; k < end; k ++ ) {

				const i = order[ k ];
				grow( box, i );
				for ( let a = 0; a < 3; a ++ ) { cb[ a ] = Math.min( cb[ a ], centroid[ i * 3 + a ] ); cb[ a + 3 ] = Math.max( cb[ a + 3 ], centroid[ i * 3 + a ] ); }

			}

			const id = nodes.length;
			const node = { box, skip: 0, leaf: - 1 };
			nodes.push( node );
			const count = end - start;

			let split = - 1, axis = - 1, best = Infinity, at = 0;
			if ( count > 1 ) for ( let a = 0; a < 3; a ++ ) {

				const extent = cb[ a + 3 ] - cb[ a ];
				if ( extent < 1e-7 ) continue;
				const bins = Array.from( { length: BINS }, () => ( { n: 0, b: empty() } ) );
				const scale = BINS * 0.9999 / extent;
				for ( let k = start; k < end; k ++ ) { const i = order[ k ], q = bins[ ( centroid[ i * 3 + a ] - cb[ a ] ) * scale | 0 ]; q.n ++; grow( q.b, i ); }
				const right = new Array( BINS );
				const acc = empty(); let c = 0;
				for ( let q = BINS - 1; q > 0; q -- ) { join( acc, bins[ q ].b ); c += bins[ q ].n; right[ q ] = c * area( acc ); }
				const left = empty(); c = 0;
				for ( let q = 0; q < BINS - 1; q ++ ) {

					join( left, bins[ q ].b ); c += bins[ q ].n;
					const cost = c * area( left ) + right[ q + 1 ];
					if ( c > 0 && c < count && cost < best ) { best = cost; axis = a; at = cb[ a ] + ( q + 1 ) / scale; }

				}

			}

			if ( count <= LEAF && ( axis < 0 || best >= ( count - 1 ) * area( box ) ) ) {

				node.leaf = start * 8 + count;

			} else {

				if ( axis >= 0 ) {

					let i = start, j = end - 1;
					while ( i <= j ) {

						if ( centroid[ order[ i ] * 3 + axis ] < at ) i ++;
						else { const t = order[ i ]; order[ i ] = order[ j ]; order[ j ] = t; j --; }

					}

					split = i;

				}

				if ( split <= start || split >= end ) split = ( start + end ) >> 1;
				emit( start, split );
				emit( split, end );

			}

			nodes[ id ].skip = nodes.length;

		};

		emit( 0, n );

		// Three blocks, each starting on a fresh row: nodes, triangles, materials.
		const rowsOf = ( texels ) => Math.max( 1, Math.ceil( texels / WIDTH ) );
		const triangleRow = rowsOf( nodes.length * 2 ), materialRow = triangleRow + rowsOf( n * 3 );
		const rows = materialRow + rowsOf( this.materials.length * 2 );
		const data = new Float32Array( WIDTH * rows * 4 );

		nodes.forEach( ( { box, skip, leaf }, i ) => data.set( [ box[ 0 ] - 1e-4, box[ 1 ] - 1e-4, box[ 2 ] - 1e-4, skip, box[ 3 ] + 1e-4, box[ 4 ] + 1e-4, box[ 5 ] + 1e-4, leaf ], i * 8 ) );

		for ( let k = 0; k < n; k ++ ) {

			const s = order[ k ] * 9, d = triangleRow * WIDTH * 4 + k * 12;
			for ( let a = 0; a < 3; a ++ ) {

				data[ d + a ] = p[ s + a ];
				data[ d + 4 + a ] = p[ s + 3 + a ] - p[ s + a ];
				data[ d + 8 + a ] = p[ s + 6 + a ] - p[ s + a ];

			}

			data[ d + 3 ] = owners[ order[ k ] ];

		}

		this.materials.forEach( ( { albedo, emissive, roughness, metal }, i ) => data.set( [ albedo.r, albedo.g, albedo.b, roughness, emissive.r, emissive.g, emissive.b, metal ], materialRow * WIDTH * 4 + i * 8 ) );

		const texture = new THREE.DataTexture( data, WIDTH, rows, THREE.RGBAFormat, THREE.FloatType );
		texture.minFilter = texture.magFilter = THREE.NearestFilter;
		texture.needsUpdate = true;
		this.uniforms.uBvh.value?.dispose();
		this.uniforms.uBvh.value = texture;
		this.uniforms.uBvhRows.value.set( triangleRow, materialRow );
		this.uniforms.uBvhCount.value = nodes.length;

		const b = nodes[ 0 ].box;
		this.bounds.min.set( b[ 0 ], b[ 1 ], b[ 2 ] );
		this.bounds.max.set( b[ 3 ], b[ 4 ], b[ 5 ] );

	}

	/** Radiance of an area-light face. A uniform, so dimming a lamp costs nothing. */
	setQuadRadiance( index, color ) {

		if ( index < MAX_QUADS ) this.uniforms.uQuadRadiance.value[ index ].set( color.r, color.g, color.b );

	}

	dispose() {

		this.uniforms.uBvh.value?.dispose();

	}

}
