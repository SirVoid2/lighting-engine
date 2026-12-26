import * as THREE from 'three';
import { uniforms } from '../core/Pass.js';
import { sunDirection } from '../core/color.js';
import { fitOrtho } from '../core/fitOrtho.js';

/**
 * One texel-snapped orthographic depth map for the sun (or moon), rendered with raw 32-bit depth so
 * the PCSS shader can read real distances. Independent of three's own shadow system, which changed
 * format several times between r160 and today.
 */
export class SunShadow {

	constructor() {

		this.camera = new THREE.OrthographicCamera( - 1, 1, 1, - 1, 0, 1 );
		this.camera.matrixAutoUpdate = false;
		this.material = new THREE.MeshBasicMaterial( { colorWrite: false, side: THREE.DoubleSide } );
		this.target = null;
		this.uniforms = uniforms( {
			uSunShadow: null,
			uSunMatrix: new THREE.Matrix4(),
			uSunBasis: new THREE.Matrix3(),
			uSunShadowInfo: new THREE.Vector4( 1, 1, 1, 0.0047 ),
			uShadowSettings: new THREE.Vector4( 1, 1, 16, 24 )
		} );

	}

	_allocate( size ) {

		if ( this.target?.width === size ) return;
		this.target?.dispose();
		const depth = new THREE.DepthTexture( size, size, THREE.FloatType );
		depth.minFilter = depth.magFilter = THREE.NearestFilter;
		// Only depth is used; WebGL still insists on a colour buffer, so it gets the smallest one there is.
		this.target = new THREE.WebGLRenderTarget( size, size, { depthTexture: depth, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.uniforms.uSunShadow.value = depth;

	}

	/**
	 * @param {THREE.Box3} bounds   Region that casts and receives sun shadows.
	 * @param {number[]} [jitter]   Offset in texels. Averaged over many frames it removes the map's own stair-steps.
	 */
	render( renderer, scene, bounds, sun, shadows, jitter = [ 0, 0 ] ) {

		this._allocate( shadows.resolution );

		const L = sunDirection( Math.max( sun.elevation, 0.5 ), sun.azimuth );
		const { x, y, size, cx, cy, top, depth, toMap } = fitOrtho( bounds, L, shadows.resolution );
		const texel = size / shadows.resolution, dx = jitter[ 0 ] * texel, dy = jitter[ 1 ] * texel;
		toMap.elements[ 12 ] -= dx / size;
		toMap.elements[ 13 ] -= dy / size;

		const camera = this.camera;
		camera.matrix.makeBasis( x, y, L ).setPosition( x.clone().multiplyScalar( cx + dx ).addScaledVector( y, cy + dy ).addScaledVector( L, top ) );
		camera.matrixWorld.copy( camera.matrix );
		camera.matrixWorldInverse.copy( camera.matrix ).invert();
		camera.left = camera.bottom = - size / 2;
		camera.right = camera.top = size / 2;
		camera.near = 0;
		camera.far = depth;
		camera.updateProjectionMatrix();

		const u = this.uniforms;
		u.uSunMatrix.value.copy( toMap );
		u.uSunBasis.value.set( x.x, x.y, x.z, y.x, y.y, y.z, L.x, L.y, L.z );
		u.uSunShadowInfo.value.set( size, depth, texel, 0 );
		this.applySettings( shadows );

		const previous = scene.overrideMaterial, background = scene.background;
		scene.overrideMaterial = this.material;
		scene.background = null;
		renderer.setRenderTarget( this.target );
		renderer.clear( true, true, false );
		renderer.render( scene, camera );
		scene.overrideMaterial = previous;
		scene.background = background;

	}

	applySettings( shadows, taps = null ) {

		// tan( 0.2665° ): the apparent radius of the sun.
		this.uniforms.uSunShadowInfo.value.w = 0.00465 * Math.max( shadows.softness, 0.02 );
		const s = this.uniforms.uShadowSettings.value;
		s.x = shadows.darkness;
		s.y = shadows.enabled ? 1 : 0;
		if ( taps ) { s.z = taps[ 0 ]; s.w = taps[ 1 ]; }

	}

	dispose() {

		this.target?.dispose();
		this.material.dispose();

	}

}
