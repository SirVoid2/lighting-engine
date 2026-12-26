import * as THREE from 'three';

/**
 * Full-screen pass + render-target helpers shared by every module.
 * All engine shaders are RawShaderMaterial / GLSL ES 3.00, so they never depend on
 * three's internal shader chunks and behave identically from r160 onwards.
 */

const VERTEX = /* glsl */`
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
	vUv = position.xy * 0.5 + 0.5;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

const camera = new THREE.OrthographicCamera( - 1, 1, 1, - 1, 0, 1 );
const triangle = new THREE.BufferGeometry();
triangle.setAttribute( 'position', new THREE.BufferAttribute( new Float32Array( [ - 1, - 1, 0, 3, - 1, 0, - 1, 3, 0 ] ), 3 ) );

export class FullscreenPass {

	/** Every live pass, so the engine can compile them all in parallel before the first frame. */
	static live = new Set();

	/**
	 * @param {string} name        Shown in shader error logs and GPU captures.
	 * @param {string} fragment    GLSL ES 3.00 fragment source (no #version line).
	 * @param {object} uniforms    Uniform map. Share `{ value }` objects between passes to share data.
	 * @param {object} [options]   `defines`, `blending`, `blendSrc`, `blendDst`.
	 */
	constructor( name, fragment, uniforms = {}, options = {} ) {

		this.material = new THREE.RawShaderMaterial( {
			name,
			glslVersion: THREE.GLSL3,
			vertexShader: VERTEX,
			fragmentShader: fragment,
			uniforms,
			defines: options.defines || {},
			depthTest: false,
			depthWrite: false,
			toneMapped: false,
			blending: options.blending ?? THREE.NoBlending,
			blendSrc: options.blendSrc ?? THREE.OneFactor,
			blendDst: options.blendDst ?? THREE.OneFactor,
			blendEquation: THREE.AddEquation
		} );

		const mesh = new THREE.Mesh( triangle, this.material );
		mesh.frustumCulled = false;
		this.scene = new THREE.Scene();
		this.scene.matrixWorldAutoUpdate = false;
		this.scene.add( mesh );
		FullscreenPass.live.add( this );

	}

	get uniforms() {

		return this.material.uniforms;

	}

	render( renderer, target = null, face = 0, mip = 0 ) {

		renderer.setRenderTarget( target, face, mip );
		renderer.render( this.scene, camera );

	}

	/** Resolves when the driver has finished compiling, without blocking the page. */
	compile( renderer ) {

		return renderer.compileAsync( this.scene, camera );

	}

	dispose() {

		FullscreenPass.live.delete( this );
		this.material.dispose();

	}

}

const DEFAULTS = {
	format: THREE.RGBAFormat,
	type: THREE.HalfFloatType,
	minFilter: THREE.LinearFilter,
	magFilter: THREE.LinearFilter,
	depthBuffer: false,
	stencilBuffer: false,
	generateMipmaps: false,
	colorSpace: THREE.NoColorSpace
};

/** What this device can do. Filled in by the engine before it allocates anything. */
export const support = { floatLinear: true };

/** Many phones cannot filter 32-bit textures and would read black: those targets become 16-bit there. */
function settle( options ) {

	const settings = { ...DEFAULTS, ...options };
	if ( ! support.floatLinear && settings.type === THREE.FloatType && settings.magFilter !== THREE.NearestFilter ) settings.type = THREE.HalfFloatType;
	return settings;

}

/** Single-attachment HDR target. */
export function createTarget( width, height, options = {} ) {

	const target = new THREE.WebGLRenderTarget( Math.max( 1, width | 0 ), Math.max( 1, height | 0 ), settle( options ) );
	target.texture.name = options.name || '';
	return target;

}

/**
 * Multi-attachment target on every supported release:
 * r162+ uses `WebGLRenderTarget( w, h, { count } )`, r160–r161 use `WebGLMultipleRenderTargets`.
 */
export function createMRT( width, height, count, options = {} ) {

	const w = Math.max( 1, width | 0 ), h = Math.max( 1, height | 0 );
	const settings = settle( options );
	let target;

	if ( parseInt( THREE.REVISION ) >= 162 ) {

		target = new THREE.WebGLRenderTarget( w, h, { ...settings, count } );

	} else {

		target = new THREE.WebGLMultipleRenderTargets( w, h, count, settings );
		target.textures = target.texture;

	}

	return target;

}

/** Two targets that swap roles every frame: read `.read`, write `.write`, then `.swap()`. */
export class PingPong {

	constructor( factory ) {

		this.factory = factory;
		this.targets = [ factory(), factory() ];
		this.index = 0;

	}

	get read() {

		return this.targets[ this.index ];

	}

	get write() {

		return this.targets[ 1 - this.index ];

	}

	swap() {

		this.index = 1 - this.index;

	}

	setSize( width, height ) {

		for ( const target of this.targets ) target.setSize( Math.max( 1, width | 0 ), Math.max( 1, height | 0 ) );

	}

	dispose() {

		for ( const target of this.targets ) target.dispose();

	}

}

/** `{ a: 1 }` → `{ a: { value: 1 } }` */
export function uniforms( values ) {

	const out = {};
	for ( const key in values ) out[ key ] = { value: values[ key ] };
	return out;

}
