import * as THREE from 'three';
import { FullscreenPass, createMRT, createTarget, uniforms } from './Pass.js';
import { COMMON, VIEW } from '../shaders/common.glsl.js';

/**
 * Geometry stage. Any built-in three material (Standard, Physical, Lambert, Phong, Toon, Basic …)
 * is patched through `onBeforeCompile` so that it writes surface attributes instead of shaded
 * colour; maps, normal maps, vertex colours, instancing, skinning and morphs keep working because
 * three's own chunks still run. Lighting happens later, in one place, for every view.
 */

/** Objects on this layer are drawn after the opaque composite (glass, water, sprites …). */
export const FORWARD_LAYER = 30;
/** Never drawn, only ray traced. */
export const PROXY_LAYER = 31;

const VERTEX_HEAD = /* glsl */`
uniform mat4 leInvView, leViewProj, lePrevViewProj, leDelta;
varying vec4 leCurrent, lePrevious;
void main() {`;

const VERTEX_TAIL = /* glsl */`#include <project_vertex>
	{
		vec4 leWorld = leInvView * mvPosition;
		leCurrent = leViewProj * leWorld;
		lePrevious = lePrevViewProj * ( leDelta * leWorld );
	}`;

const FRAGMENT_HEAD = /* glsl */`
layout( location = 1 ) out highp vec4 leOut1;
layout( location = 2 ) out highp vec4 leOut2;
layout( location = 3 ) out highp vec4 leOut3;
uniform vec4 leSurface;       // x packed anisotropy, y planar flag, z glowing face of a light panel
varying vec4 leCurrent, lePrevious;
vec2 leOct( vec3 n ) {
	n /= abs( n.x ) + abs( n.y ) + abs( n.z );
	return n.z >= 0.0 ? n.xy : ( 1.0 - abs( n.yx ) ) * vec2( n.x >= 0.0 ? 1.0 : - 1.0, n.y >= 0.0 ? 1.0 : - 1.0 );
}
`;

const outputs = ( albedo, metal, normal, geometric, rough, emissive, ao ) => /* glsl */`
	{
		vec3 leN = normalize( ${ normal } ), leG = normalize( ${ geometric } );
		float leAo = 1.0;
		${ ao }
		gl_FragColor = vec4( ${ albedo }, leSurface.z > 0.5 ? - 1.0 : leSurface.x > 0.0 ? 2.0 + leSurface.x : ${ metal } );
		leOut1 = vec4( leN, ${ rough } );
		leOut2 = vec4( ${ emissive }, max( leAo, 0.004 ) * ( leSurface.y > 0.5 ? - 1.0 : 1.0 ) );
		leOut3 = vec4( ( leCurrent.xy / leCurrent.w - lePrevious.xy / lePrevious.w ) * 0.5, leOct( leG ) );
	}
}`;

const CAVITY = /* glsl */`
		#ifdef USE_AOMAP
			leAo = ( texture2D( aoMap, vAoMapUv ).r - 1.0 ) * aoMapIntensity + 1.0;
		#endif`;

const GEOMETRIC = /* glsl */`
	#ifdef FLAT_SHADED
		vec3 leFlat = cross( dFdx( vViewPosition ), dFdy( vViewPosition ) );
		if ( dot( leFlat, vViewPosition ) < 0.0 ) leFlat = - leFlat;
	#else
		vec3 leFlat = vNormal * ( gl_FrontFacing ? 1.0 : - 1.0 );
	#endif`;

function patchFragment( source, material ) {

	const main = source.indexOf( 'void main() {' );
	const lights = source.indexOf( '#include <lights_', main );

	if ( lights > 0 ) {

		const standard = source.includes( 'roughnessFactor' ) || source.includes( '<roughnessmap_fragment>' );
		const rough = standard ? 'roughnessFactor' : material.isMeshPhongMaterial ? 'sqrt( 2.0 / ( shininess + 2.0 ) )' : '1.0';
		return FRAGMENT_HEAD + source.slice( 0, lights ) + GEOMETRIC + outputs( 'diffuseColor.rgb', standard ? 'metalnessFactor' : '0.0', 'normal', 'leFlat', rough, 'totalEmissiveRadiance', CAVITY );

	}

	const opaque = source.indexOf( '#include <opaque_fragment>', main );
	if ( opaque < 0 ) return null;
	// Unlit materials become pure emitters.
	return FRAGMENT_HEAD + source.slice( 0, opaque ) + outputs( 'vec3( 0.0 )', '0.0', 'vec3( 0.0, 0.0, 1.0 )', 'vec3( 0.0, 0.0, 1.0 )', '1.0', 'outgoingLight', '' );

}

const LINEARISE = COMMON + VIEW + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tDepth, tBack;
void main() {
	float d = texelFetch( tDepth, ivec2( gl_FragCoord.xy ), 0 ).r;
	float z = d >= 1.0 ? 1.0e5 : linearZ( d );
	float b = textureLod( tBack, vUv, 0.0 ).r;
	outColor = vec4( z, b >= 1.0 ? z + 1.0e3 : linearZ( b ), 0.0, 1.0 );
}`;

/** Uniform block describing one camera. Every pass of that view shares these objects. */
export function createView( shared ) {

	return {
		...shared,
		...uniforms( {
			uProj: new THREE.Matrix4(), uInvProj: new THREE.Matrix4(), uView: new THREE.Matrix4(), uInvView: new THREE.Matrix4(),
			uViewProj: new THREE.Matrix4(), uPrevViewProj: new THREE.Matrix4(),
			uCamPos: new THREE.Vector3(), uRes: new THREE.Vector2(), uInvRes: new THREE.Vector2(), uJitter: new THREE.Vector2()
		} )
	};

}

export function updateView( view, camera, width, height ) {

	view.uProj.value.copy( camera.projectionMatrix );
	view.uInvProj.value.copy( camera.projectionMatrix ).invert();
	view.uView.value.copy( camera.matrixWorldInverse );
	view.uInvView.value.copy( camera.matrixWorld );
	view.uViewProj.value.multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
	view.uCamPos.value.setFromMatrixPosition( camera.matrixWorld );
	view.uRes.value.set( width, height );
	view.uInvRes.value.set( 1 / width, 1 / height );

}

/** Uniforms injected into every patched material. */
export const geometryUniforms = uniforms( {
	leInvView: new THREE.Matrix4(), leViewProj: new THREE.Matrix4(), lePrevViewProj: new THREE.Matrix4()
} );

const patched = new WeakMap();

/** Teaches a built-in material to write the G-buffer. Idempotent; undone by `restoreMaterial`. */
export function patchMaterial( material ) {

	if ( patched.has( material ) || material.isShaderMaterial ) return patched.has( material );

	const original = { compile: material.onBeforeCompile, key: material.customProgramCacheKey };
	const own = uniforms( { leDelta: new THREE.Matrix4(), leSurface: new THREE.Vector4() } );
	const options = material.userData.lighting || {};

	if ( options.anisotropy > 0 ) {

		const angle = ( ( ( options.anisotropyRotation || 0 ) / Math.PI ) % 1 + 1 ) % 1;
		own.leSurface.value.x = Math.max( 1, Math.floor( angle * 64 ) * 32 + Math.round( options.anisotropy * 31 ) );

	}

	if ( options.planar ) own.leSurface.value.y = 1;
	if ( options.panel ) own.leSurface.value.z = 1;

	material.onBeforeCompile = function ( shader, renderer ) {

		original.compile.call( material, shader, renderer );
		const fragment = patchFragment( shader.fragmentShader, material );
		if ( ! fragment ) return;
		shader.fragmentShader = fragment;
		shader.vertexShader = shader.vertexShader.replace( 'void main() {', VERTEX_HEAD ).replace( '#include <project_vertex>', VERTEX_TAIL );
		Object.assign( shader.uniforms, geometryUniforms, own );

	};

	material.customProgramCacheKey = () => original.key.call( material ) + '|lighting-engine';
	material.needsUpdate = true;
	patched.set( material, { original, own } );
	return true;

}

export function restoreMaterial( material ) {

	const entry = patched.get( material );
	if ( ! entry ) return;
	material.onBeforeCompile = entry.original.compile;
	material.customProgramCacheKey = entry.original.key;
	material.needsUpdate = true;
	patched.delete( material );

}

export const materialState = ( material ) => patched.get( material );

export class GBuffer {

	/** @param {object} view  Uniform block from `createView()`. */
	constructor( width, height, view, { thickness = true } = {} ) {

		const depth = new THREE.DepthTexture( width, height, THREE.FloatType );
		depth.minFilter = depth.magFilter = THREE.NearestFilter;
		this.target = createMRT( width, height, 4, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, depthTexture: depth } );
		this.depth = depth;
		this.view = view;

		if ( thickness ) {

			const back = new THREE.DepthTexture( width >> 1, height >> 1, THREE.UnsignedIntType );
			back.minFilter = back.magFilter = THREE.NearestFilter;
			this.back = new THREE.WebGLRenderTarget( Math.max( 1, width >> 1 ), Math.max( 1, height >> 1 ), { depthTexture: back, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
			this.backMaterial = new THREE.MeshBasicMaterial( { colorWrite: false, side: THREE.BackSide } );

		}

		this.linear = createTarget( width, height, { type: THREE.FloatType, format: THREE.RGFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.linearise = new FullscreenPass( 'linear-depth', LINEARISE, { ...view, tDepth: { value: depth }, tBack: { value: thickness ? this.back.depthTexture : depth } } );

		const [ albedo, normal, emissive, motion ] = this.target.textures;
		this.uniforms = uniforms( { tAlbedo: albedo, tNormal: normal, tEmissive: emissive, tMotion: motion, tLinear: this.linear.texture } );

	}

	render( renderer, scene, camera ) {

		const mask = camera.layers.mask, background = scene.background;
		camera.layers.disable( FORWARD_LAYER );
		camera.layers.disable( PROXY_LAYER );
		scene.background = null;

		renderer.setRenderTarget( this.target );
		renderer.clear( true, true, false );
		renderer.render( scene, camera );

		if ( this.back ) {

			const previous = scene.overrideMaterial;
			scene.overrideMaterial = this.backMaterial;
			renderer.setRenderTarget( this.back );
			renderer.clear( true, true, false );
			renderer.render( scene, camera );
			scene.overrideMaterial = previous;

		}

		camera.layers.mask = mask;
		scene.background = background;
		this.linearise.render( renderer, this.linear );

	}

	setSize( width, height ) {

		this.target.setSize( width, height );
		this.back?.setSize( Math.max( 1, width >> 1 ), Math.max( 1, height >> 1 ) );
		this.linear.setSize( width, height );

	}

	dispose() {

		this.target.dispose();
		this.back?.dispose();
		this.backMaterial?.dispose();
		this.linear.dispose();
		this.linearise.dispose();

	}

}
