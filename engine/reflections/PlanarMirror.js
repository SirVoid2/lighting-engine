import * as THREE from 'three';
import { createTarget, uniforms } from '../core/Pass.js';
import { ViewRenderer } from './ViewRenderer.js';

/**
 * True mirror image for a flat surface (calm water, wet or polished floors). The scene is rendered
 * again from below the plane, everything under the surface clipped away, and surface shaders blend
 * the result by exact Schlick Fresnel.
 *
 * The mirrored camera is flipped horizontally so triangle winding stays intact; shaders therefore
 * read the image at `( 1 − u, v )`.
 */
export class PlanarMirror {

	constructor( width, height, frame, scene ) {

		this.views = new ViewRenderer( width, height, frame, scene );
		this.target = createTarget( width, height, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter } );
		this.camera = new THREE.PerspectiveCamera();
		this.camera.matrixAutoUpdate = this.camera.matrixWorldAutoUpdate = false;
		this.normal = new THREE.Vector3( 0, 1, 0 );
		this.point = new THREE.Vector3();
		this.uniforms = uniforms( { tMirror: this.target.texture } );

	}

	render( renderer, scene, camera ) {

		const n = this.normal, d = - n.dot( this.point );
		const reflect = new THREE.Matrix4().set(
			1 - 2 * n.x * n.x, - 2 * n.x * n.y, - 2 * n.x * n.z, - 2 * n.x * d,
			- 2 * n.y * n.x, 1 - 2 * n.y * n.y, - 2 * n.y * n.z, - 2 * n.y * d,
			- 2 * n.z * n.x, - 2 * n.z * n.y, 1 - 2 * n.z * n.z, - 2 * n.z * d,
			0, 0, 0, 1 );

		const m = this.camera;
		m.matrixWorld.multiplyMatrices( reflect, camera.matrixWorld ).multiply( new THREE.Matrix4().makeScale( - 1, 1, 1 ) );
		m.matrixWorldInverse.copy( m.matrixWorld ).invert();
		m.projectionMatrix.copy( camera.projectionMatrix );
		m.projectionMatrix.elements[ 8 ] *= - 1;
		m.projectionMatrixInverse.copy( m.projectionMatrix ).invert();
		m.near = camera.near;
		m.far = camera.far;
		m.layers.mask = camera.layers.mask;

		const previous = renderer.clippingPlanes;
		renderer.clippingPlanes = [ new THREE.Plane().setFromNormalAndCoplanarPoint( n, this.point.clone().addScaledVector( n, - 0.004 ) ) ];
		this.views.render( renderer, scene, m, this.target );
		renderer.clippingPlanes = previous;

	}

	setSize( width, height ) {

		this.views.setSize( width, height );
		this.target.setSize( width, height );

	}

	dispose() {

		this.views.dispose();
		this.target.dispose();

	}

}
