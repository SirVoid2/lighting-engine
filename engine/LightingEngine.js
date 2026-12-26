import * as THREE from 'three';
import { Config } from './config/Config.js';
import { PRESETS } from './config/presets.js';
import { SCHEMA, defaults, validate } from './config/schema.js';
import { FullscreenPass, createTarget, support, uniforms } from './core/Pass.js';
import { blueNoiseTexture } from './core/BlueNoise.js';
import { tintToRGB } from './core/color.js';
import { GBuffer, FORWARD_LAYER, PROXY_LAYER, createView, updateView, geometryUniforms, patchMaterial, restoreMaterial, materialState } from './core/GBuffer.js';
import { SceneBVH } from './core/SceneBVH.js';
import { averageColor } from './core/averageColor.js';
import { QUALITY, AdaptiveQuality } from './core/quality.js';
import { Atmosphere } from './sky/Atmosphere.js';
import { SunShadow } from './lights/SunShadow.js';
import { LightRig } from './lights/LightRig.js';
import { DirectLightPass } from './lights/DirectLightPass.js';
import { CompositePass } from './lights/CompositePass.js';
import { ProbeVolume } from './gi/ProbeVolume.js';
import { SSGIPass } from './gi/SSGIPass.js';
import { WorldTracePass } from './gi/WorldTracePass.js';
import { Denoiser } from './gi/Denoiser.js';
import { GTAOPass } from './gi/GTAOPass.js';
import { HiZ } from './reflections/HiZ.js';
import { SSRPass } from './reflections/SSRPass.js';
import { ReflectionProbe } from './reflections/ViewRenderer.js';
import { PlanarMirror } from './reflections/PlanarMirror.js';
import { Water } from './surfaces/Water.js';
import { Glass } from './surfaces/Glass.js';
import { Caustics } from './surfaces/Caustics.js';
import { VolumetricPass } from './post/VolumetricPass.js';
import { DustMotes } from './post/DustMotes.js';
import { TemporalAA } from './post/TemporalAA.js';
import { AutoExposure } from './post/AutoExposure.js';
import { Bloom } from './post/Bloom.js';
import { FilmPass } from './post/FilmPass.js';
import { COMMON, VIEW } from './shaders/common.glsl.js';
import { AIR, aerosolDensity } from './shaders/sky.glsl.js';

const glows = ( m ) => m.isMeshBasicMaterial ? m.color.r + m.color.g + m.color.b > 0 : Boolean( m.emissive ) && m.emissiveIntensity > 0 && m.emissive.r + m.emissive.g + m.emissive.b > 0;

/* Copies the opaque image and its depth so transparent objects can be drawn on top with a depth test. */
const COPY = COMMON + VIEW + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tSource, tDepth;
void main() {
	outColor = texelFetch( tSource, ivec2( gl_FragCoord.xy ), 0 );
	gl_FragDepth = texelFetch( tDepth, ivec2( gl_FragCoord.xy ), 0 ).r;
}`;

/**
 * Which subsystems a changed setting touches; the most specific entry wins. Settings that are not
 * listed (exposure, colour, bloom …) only affect the final grade and never restart anything.
 */
const DIRTY = {
	sun: [ 'sky', 'shadow', 'light' ], sky: [ 'sky', 'light' ], 'sky.stars': [ 'image' ],
	portals: [ 'light' ], lamps: [ 'light' ], panels: [ 'light' ], flashlight: [ 'light' ],
	shadows: [ 'shadow', 'light' ], gi: [ 'light' ],
	'gi.intensity': [ 'image' ], 'gi.saturation': [ 'image' ], 'gi.denoise': [ 'image' ], 'gi.rays': [ 'image' ],
	ao: [ 'image' ], reflections: [ 'image' ], volumetrics: [ 'air', 'image' ], lens: [ 'image' ], quality: [ 'size' ]
};

/** Low-discrepancy sub-pixel offsets for temporal supersampling. */
function halton( index, base ) {

	let fraction = 1, result = 0;
	while ( index > 0 ) { fraction /= base; result += fraction * ( index % base ); index = Math.floor( index / base ); }
	return result;

}

/** Frames without change after which a still view is finished and heavy passes rest. */
const SETTLED = 220;

export class LightingEngine {

	/**
	 * @param {object} options
	 * @param {THREE.WebGLRenderer} options.renderer
	 * @param {THREE.Scene} options.scene
	 * @param {THREE.PerspectiveCamera} options.camera
	 * @param {string} [options.preset]    One of the eight preset names.
	 * @param {object} [options.config]    Partial configuration laid over the preset.
	 * @param {THREE.Vector3} [options.reflectionPoint]  Where the room reflection cubemap is captured.
	 */
	constructor( { renderer, scene, camera, preset = 'real-life-daylight', config = {}, reflectionPoint = null } ) {

		const gl = renderer.getContext();
		if ( ! gl.getExtension( 'EXT_color_buffer_float' ) ) throw new Error( '[lighting-engine] This device cannot render to floating-point textures (EXT_color_buffer_float is missing).' );
		support.floatLinear = Boolean( gl.getExtension( 'OES_texture_float_linear' ) );

		this.renderer = renderer;
		this.scene = scene;
		this.camera = camera;
		this.config = new Config();
		this.preset = null;
		this.time = 0;
		this.frame = 0;
		this.still = 0;
		this.debug = 0;
		this.stats = { triangles: 0, probes: 0, samples: 0, width: 0, height: 0, tier: 'high', frozen: false };

		this._saved = { toneMapping: renderer.toneMapping, autoClear: renderer.autoClear, shadows: renderer.shadowMap.autoUpdate, outputColorSpace: renderer.outputColorSpace, environment: scene.environment };
		if ( 'useLegacyLights' in renderer ) renderer.useLegacyLights = false;
		renderer.toneMapping = THREE.AgXToneMapping;
		renderer.outputColorSpace = THREE.SRGBColorSpace;
		renderer.shadowMap.autoUpdate = false;

		this._dirty = new Set( [ 'sky', 'shadow', 'light', 'air', 'geometry' ] );
		this._tracked = new Map();
		this._surfaces = [];
		this._listeners = new Set();
		this.adaptive = new AdaptiveQuality( gl );

		this._createShared();
		this.config.onChange( ( path ) => this._onConfig( path ) );
		this.applyPreset( preset );
		this.config.assign( config );
		if ( reflectionPoint ) this.setReflectionPoint( reflectionPoint );

		const size = renderer.getSize( new THREE.Vector2() );
		this.setSize( size.x, size.y );

	}

	/* ------------------------------------------------------------------ construction */

	_createShared() {

		// Phones share a few hundred megabytes between everything: they get the smaller shadow and caustics maps.
		const phone = this._phone = /Mobi|Android|iPhone|iPad/i.test( globalThis.navigator?.userAgent || '' );
		this.atmosphere = new Atmosphere();
		this.sunShadow = new SunShadow();
		this.lights = new LightRig( phone ? 2048 : 4096 );
		this.bvh = new SceneBVH();
		this.exposure = null;
		this._cut = true;

		this.frameUniforms = uniforms( { uTime: 0, uFrame: 0, uBlueNoise: blueNoiseTexture() } );
		this.settings = uniforms( { uSkyDiffuse: 1, uSkySpecular: 1, uTraced: 0, uReflection: 1, uFresnel: 1, uPlanar: 1, uHaze: new THREE.Vector4( 1, 1, 1, 1 ), uHazeSun: new THREE.Color(), uHazeReach: 60, uClearAir: new THREE.Vector3(), uAureole: new THREE.Color(), uStars: 0, uGlare: 4 } );

		const sources = { ...this.frameUniforms, ...this.settings, ...this.atmosphere.uniforms, ...this.sunShadow.uniforms, ...this.lights.uniforms, ...this.bvh.uniforms };
		this.probes = new ProbeVolume( sources );
		this.caustics = new Caustics( sources, phone ? { size: 1024, photons: 32768 } : {} );
		this.sceneUniforms = { ...sources, ...this.probes.uniforms, ...this.caustics.uniforms };
		this.room = new ReflectionProbe( phone ? 256 : 512, this.frameUniforms, this.sceneUniforms );
		Object.assign( this.sceneUniforms, this.room.uniforms );
		this.film = new FilmPass();
		this.film.uniforms.uFrame = this.frameUniforms.uFrame;

	}

	_createSized( width, height ) {

		const tier = this._tier;
		const view = this.view = createView( this.frameUniforms );
		view.uPrevView = { value: new THREE.Matrix4() };
		this.gbuffer = new GBuffer( width, height, view );
		const scale = 1 / tier.giStride;
		this._stride = new THREE.Vector2( tier.giStride, tier.giStride );
		const base = { ...view, ...this.gbuffer.uniforms, ...this.sceneUniforms, uGiStride: { value: this._stride } };
		this.hiz = new HiZ( width, height, this.gbuffer.depth );
		Object.assign( base, this.hiz.uniforms );

		this.indirect = uniforms( { tIndirect: null } );
		this.direct = new DirectLightPass( width, height, { ...base, ...this.indirect } );
		base.tDirect = { value: this.direct.diffuse };
		base.tSpecular = { value: this.direct.specular };
		this.ssgi = new SSGIPass( width, height, scale, { ...base, ...this.indirect } );
		this.world = new WorldTracePass( width, height, scale, { ...base, ...this.ssgi.uniforms }, this.ssgi.target.texture );
		this.gtao = new GTAOPass( width, height, base );
		base.tAo = { value: this.gtao.target.texture };
		this.denoiser = new Denoiser( width, height, scale, base, this.gtao.target.texture );
		this.ssr = new SSRPass( width, height, base );
		this.composite = new CompositePass( width, height, {
			...base, tMirror: { value: null },
			...uniforms( { uDiscColor: new THREE.Color() } )
		} );
		this.forward = createTarget( width, height, { depthBuffer: true } );
		this.copy = new FullscreenPass( 'forward-copy', COPY, { ...view, tDepth: { value: this.gbuffer.depth }, tSource: { value: null } } );
		this.copy.material.depthTest = this.copy.material.depthWrite = true;
		this.copy.material.depthFunc = THREE.AlwaysDepth;
		this.volumetrics = new VolumetricPass( width, height, base );
		this.dust = new DustMotes( base );
		this.taa = new TemporalAA( width, height, base );
		this.bloom = new Bloom( width, height );
		this.exposure = new AutoExposure( view );
		this.sceneTexture = { value: null };
		this._base = base;
	}

	/** New size or tier: buffers change, compiled shaders stay. Adapting never causes a stall. */
	_resizeSized( width, height ) {

		const scale = 1 / this._tier.giStride;
		this._stride.setScalar( this._tier.giStride );
		for ( const part of [ this.gbuffer, this.hiz, this.direct, this.gtao, this.ssr, this.composite, this.forward, this.volumetrics, this.taa, this.bloom, this.scratch, this._mirror ] ) part?.setSize( width, height );
		for ( const part of [ this.ssgi, this.world, this.denoiser ] ) part.setSize( width, height, scale );
		for ( const { object } of this._surfaces ) object.setSize?.( width, height );
		this.probes.setRays( this._tier.probeRays );

	}

	_disposeSized() {

		for ( const key of [ 'gbuffer', 'hiz', 'direct', 'ssgi', 'world', 'denoiser', 'gtao', 'ssr', 'composite', 'forward', 'copy', 'volumetrics', 'dust', 'taa', 'bloom' ] ) { this[ key ]?.dispose(); this[ key ] = null; }

	}

	/* ------------------------------------------------------------------ public API */

	/** Call from your resize handler with CSS pixels. */
	setSize( width, height, pixelRatio = this.renderer.getPixelRatio() ) {

		this._cssSize = [ width, height, pixelRatio ];
		this._allocate();

	}

	_allocate() {

		const [ width, height, ratio ] = this._cssSize;
		const level = this.config.quality.level;
		this.stats.tier = level === 'auto' ? this.adaptive.tier : level;
		this._tier = QUALITY[ this.stats.tier ];
		const scale = ratio * this.config.quality.scale * this._tier.scale * ( level === 'auto' ? this.adaptive.scale : 1 );
		const w = Math.max( 16, Math.round( width * scale ) & ~ 1 ), h = Math.max( 16, Math.round( height * scale ) & ~ 1 );
		const key = `${ w }x${ h }:${ this.stats.tier }`;
		if ( key === this._sizeKey ) return;
		this._sizeKey = key;
		this.width = this.stats.width = w;
		this.height = this.stats.height = h;
		if ( this._base ) this._resizeSized( w, h );
		else this._createSized( w, h );
		this._firstFrame = true;
		this.still = 0;

	}

	/**
	 * Compiles every shader in parallel and resolves when the first `render()` will not stall.
	 * Optional, but worth awaiting behind a loading screen: Windows drivers need a few seconds.
	 */
	async prepare( onProgress = () => {} ) {

		const { renderer, scene, camera } = this;
		scene.updateMatrixWorld( true );
		this._scan();
		renderer.setRenderTarget( this.gbuffer.target );
		const mask = camera.layers.mask;
		const jobs = [ renderer.compileAsync( scene, camera ) ];
		camera.layers.set( FORWARD_LAYER );
		jobs.push( renderer.compileAsync( scene, camera ) );
		camera.layers.mask = mask;
		renderer.setRenderTarget( null );
		for ( const pass of FullscreenPass.live ) jobs.push( pass.compile( renderer ) );
		let done = 0;
		await Promise.all( jobs.map( ( job ) => job.then( () => onProgress( ++ done / jobs.length ) ) ) );
		return this;

	}

	/**
	 * Points the engine at another scene (and camera) without recompiling anything. Water, glass,
	 * mirrors and portals belong to the scene they were added to and are released.
	 */
	setScene( scene, camera = this.camera ) {

		for ( const { object } of this._surfaces ) object.dispose();
		for ( const key in this.lights.rig ) { this.lights.rig[ key ]?.removeFromParent(); this.lights.rig[ key ] = null; }
		this.caustics.clear();
		this._mirror?.dispose();
		this._mirror = this._volume = this._shadowBounds = this._reflectionPoint = null;
		this._surfaces = [];
		this._tracked.clear();
		this.scene = scene;
		this.camera = camera;
		this._firstFrame = true;
		this.denoiser.fresh = this.ssr.fresh = this.taa.fresh = true;
		this.volumetrics.count = 0;
		this._cut = true;
		for ( const flag of [ 'sky', 'shadow', 'light', 'air', 'geometry' ] ) this._dirty.add( flag );
		return this;

	}

	/**
	 * Lays a preset over the defaults, then `config` over the preset.
	 * The sun's azimuth is kept unless either of them names one. `duration` cross-fades, in seconds.
	 */
	applyPreset( name, { keepAzimuth = true, duration = 0, config = {} } = {} ) {

		const preset = PRESETS[ name ];
		if ( ! preset ) throw new Error( `[lighting-engine] Unknown preset "${ name }". Available: ${ Object.keys( PRESETS ).join( ', ' ) }.` );

		const target = defaults();
		for ( const group in preset.config ) Object.assign( target[ group ], preset.config[ group ] );
		if ( keepAzimuth && preset.config.sun?.azimuth === undefined ) target.sun.azimuth = this.config.sun.azimuth;
		for ( const group in config ) for ( const key in config[ group ] ) target[ group ][ key ] = validate( `${ group }.${ key }`, config[ group ][ key ] );
		// Hardware budget is the viewer's business, not the mood's.
		target.quality = { ...this.config.quality };
		target.shadows.resolution = this.config.shadows.resolution;

		this.preset = name;

		if ( duration > 0 ) {

			this._transition = { from: this.config.toJSON( true ), to: target, elapsed: 0, duration };
			for ( const group in SCHEMA ) for ( const key in SCHEMA[ group ] ) if ( SCHEMA[ group ][ key ].type === 'boolean' && target[ group ][ key ] ) this.config[ group ][ key ] = true;

		} else {

			this._transition = null;
			this.config.assign( target );
			this._cut = true;

		}

		return this;

	}

	/** `engine.set( 'sun.elevation', 12 )` — same as assigning through `engine.config`. */
	set( path, value ) {

		this.config.set( path, value );
		return this;

	}

	get( path ) {

		return this.config.get( path );

	}

	/** Turns a flat horizontal mesh into calm, mirror-true water. */
	addWater( mesh, options = {} ) {

		const surface = { kind: 'water', mesh, options, object: null };
		this._surfaces.push( surface );
		this._bindSurface( surface );
		this.caustics.addWater( surface.object );
		this._dirty.add( 'geometry' );
		return surface.object;

	}

	/** Turns a convex mesh into solid, refracting, dispersive glass that throws caustics. */
	addGlass( mesh, options = {} ) {

		const surface = { kind: 'glass', mesh, options, object: null };
		this._surfaces.push( surface );
		this._bindSurface( surface );
		this.caustics.addGlass( surface.object );
		this._dirty.add( 'geometry' );
		return surface.object;

	}

	/**
	 * Adds a true mirror image for one flat opaque surface: wet ground, polished floor, black glass.
	 * Flag its material with `material.userData.lighting = { planar: true }` before the first frame;
	 * pixels smoother than ≈ 0.4 then blend from traced to mirrored reflection.
	 */
	addMirror( { point, normal = new THREE.Vector3( 0, 1, 0 ) } ) {

		this._mirror?.dispose();
		this._mirror = new PlanarMirror( this.width, this.height, this.frameUniforms, this.sceneUniforms );
		this._mirror.point.copy( point );
		this._mirror.normal.copy( normal ).normalize();
		return this._mirror;

	}

	/** Registers a RectAreaLight as a window or skylight. It guides sky rays; it adds no light itself. */
	addPortal( light ) {

		light.userData.portal = true;
		if ( ! light.parent ) this.scene.add( light );
		this._dirty.add( 'light' );
		return light;

	}

	_bindSurface( surface ) {

		const context = { frame: this.frameUniforms, scene: this.sceneUniforms, view: this._base, width: this.width, height: this.height, settings: { ...this.settings, tScene: this.sceneTexture } };
		surface.object = surface.kind === 'water' ? new Water( surface.mesh, surface.options, context ) : new Glass( surface.mesh, surface.options, context );

	}

	/** Region covered by radiosity probes. Defaults to the bounds of all static geometry. */
	setVolume( box ) {

		this._volume = box?.clone() || null;
		this._dirty.add( 'geometry' );

	}

	/** Region covered by the sun's shadow map. Defaults to the bounds of all static geometry. */
	setShadowBounds( box ) {

		this._shadowBounds = box?.clone() || null;
		this._dirty.add( 'shadow' );

	}

	setReflectionPoint( point ) {

		this._reflectionPoint = point.clone();
		this._dirty.add( 'geometry' );

	}

	/** Call after adding, removing or moving static meshes, or changing their materials. */
	rebuild() {

		this._dirty.add( 'geometry' );

	}

	on( type, listener ) {

		const entry = [ type, listener ];
		this._listeners.add( entry );
		return () => this._listeners.delete( entry );

	}

	_emit( type, detail ) {

		for ( const [ t, listener ] of this._listeners ) if ( t === type ) listener( detail );

	}

	/** Renders once more and returns the canvas as a PNG blob, whatever `preserveDrawingBuffer` says. */
	toBlob( type = 'image/png' ) {

		this.film.render( this.renderer, null );
		return new Promise( ( resolve, reject ) => this.renderer.domElement.toBlob( ( blob ) => blob ? resolve( blob ) : reject( new Error( 'Canvas capture failed' ) ), type ) );

	}

	/** True once a still view has reached its final, noise-free state. */
	get converged() {

		return this.still >= SETTLED;

	}

	/* ------------------------------------------------------------------ change tracking */

	_onConfig( path ) {

		for ( const flag of DIRTY[ path ] || DIRTY[ path.split( '.' )[ 0 ] ] || [] ) this._dirty.add( flag );
		this._emit( 'change', path );

	}

	_advanceTransition( delta ) {

		const t = this._transition;
		if ( ! t ) return;
		t.elapsed += delta;
		const x = Math.min( t.elapsed / t.duration, 1 ), k = x * x * ( 3 - 2 * x );
		const a = new THREE.Color(), b = new THREE.Color();

		for ( const group in SCHEMA ) for ( const key in SCHEMA[ group ] ) {

			const { type } = SCHEMA[ group ][ key ], from = t.from[ group ][ key ], to = t.to[ group ][ key ];
			if ( x >= 1 ) this.config[ group ][ key ] = to;       // land exactly, no rounding residue
			else if ( type === 'number' ) this.config[ group ][ key ] = from + ( to - from ) * k;
			else if ( type === 'color' ) this.config[ group ][ key ] = '#' + a.set( from ).lerp( b.set( to ), k ).getHexString();

		}

		if ( x >= 1 ) this._transition = null;

	}

	/** Patches new materials, routes transparent objects to the forward layer, records motion. */
	_scan() {

		let moved = false;
		this._forwardCount = 0;

		this.scene.traverse( ( mesh ) => {

			if ( ( mesh.isAmbientLight || mesh.isHemisphereLight || mesh.isDirectionalLight || mesh.isLightProbe ) && ! this._warned ) {

				this._warned = true;
				console.warn( `[lighting-engine] ${ mesh.type } is ignored. Shadows are filled by real bounce light; the sun is engine.config.sun.` );

			}

			if ( ! mesh.isMesh && ! mesh.isPoints && ! mesh.isLine && ! mesh.isSprite ) return;
			let entry = this._tracked.get( mesh );

			if ( ! entry || entry.material !== mesh.material ) {

				const materials = Array.isArray( mesh.material ) ? mesh.material : [ mesh.material ];
				const forward = ! mesh.userData.engineSurface && ( ! mesh.isMesh || materials.some( ( m ) => m.transparent || m.transmission > 0 || m.isShaderMaterial ) );
				if ( mesh.userData.giProxy ) mesh.layers.set( PROXY_LAYER );
				else if ( forward ) mesh.layers.set( FORWARD_LAYER );
				else if ( ! mesh.userData.engineSurface ) materials.forEach( patchMaterial );
				if ( ! entry ) this._dirty.add( 'geometry' );
				entry = { material: mesh.material, forward: forward || Boolean( mesh.userData.engineSurface ), previous: mesh.matrixWorld.clone(), seen: 0 };
				this._tracked.set( mesh, entry );

			}

			entry.seen = this.frame;
			if ( entry.forward && mesh.visible ) this._forwardCount ++;

			// A sign that is switched on for the first time needs its place among the lamps.
			if ( ! entry.glows && glows( mesh.material ) ) { entry.glows = true; if ( ! entry.forward ) this._dirty.add( 'geometry' ); }

			if ( ! entry.previous.equals( mesh.matrixWorld ) ) {

				if ( entry.settled ) {

					moved = true;
					if ( ! entry.dynamic ) { entry.dynamic = true; this._trackMotion( mesh ); if ( mesh.userData.gi !== false && ! entry.forward ) { mesh.userData.dynamic = true; this._dirty.add( 'geometry' ); } }
					this._dirty.add( 'motion' );

				}

				( entry.last ??= new THREE.Matrix4() ).copy( entry.previous );
				entry.previous.copy( mesh.matrixWorld );

			} else entry.last?.copy( mesh.matrixWorld );

			entry.settled = true;

		} );

		for ( const [ mesh, entry ] of this._tracked ) if ( entry.seen !== this.frame ) { this._tracked.delete( mesh ); this._dirty.add( 'geometry' ); }
		return moved;

	}

	/** Per-object motion vectors: feeds last frame's pose to the shared material right before drawing. */
	_trackMotion( mesh ) {

		const materials = Array.isArray( mesh.material ) ? mesh.material : [ mesh.material ];

		for ( const [ other, entry ] of this._tracked ) {

			const own = Array.isArray( other.material ) ? other.material : [ other.material ];
			if ( entry.hooked || ! own.some( ( m ) => materials.includes( m ) ) ) continue;
			entry.hooked = true;
			const before = other.onBeforeRender, inverse = new THREE.Matrix4();
			other.onBeforeRender = ( ...args ) => {

				before.apply( other, args );
				const state = materialState( args[ 4 ] );
				if ( ! state ) return;
				state.own.leDelta.value.copy( entry.last || other.matrixWorld ).multiply( inverse.copy( other.matrixWorld ).invert() );
				args[ 4 ].uniformsNeedUpdate = true;

			};

		}

	}

	_rebuildGeometry() {

		this.scene.updateMatrixWorld( true );
		const meshes = [], moving = [];
		this.scene.traverse( ( mesh ) => {

			if ( ! mesh.isMesh || mesh.isSkinnedMesh || mesh.userData.gi === false || mesh.userData.engineSurface ) return;
			if ( ! mesh.visible && ! mesh.userData.giProxy ) return;
			if ( this._tracked.get( mesh )?.forward ) return;
			( mesh.userData.dynamic ? moving : meshes ).push( mesh );

		} );

		const quads = this.lights.collectQuads( this.scene );
		const lamps = this.lights.collectGlow( this.scene, meshes, moving, ( material ) => this._describe( material ) );
		// Less than nothing: tells the tracer that this glow already arrives as direct light.
		const built = this.bvh.build( meshes, ( material ) => { const d = this._describe( material ); if ( lamps.has( material ) ) d.emissive.multiplyScalar( - 1 ); return d; }, quads );
		this.settings.uTraced.value = built ? 1 : 0;
		this.stats.triangles = this.bvh.triangleCount;

		const bounds = built ? this.bvh.bounds.clone() : new THREE.Box3().setFromObject( this.scene );
		if ( bounds.isEmpty() ) bounds.set( new THREE.Vector3( - 5, 0, - 5 ), new THREE.Vector3( 5, 5, 5 ) );
		this.bounds = bounds;

		if ( built ) {

			this.probes.setRays( this._tier.probeRays );
			this.probes.configure( this._volume || bounds, this.config.gi.probeSpacing, this._tier.probes );
			this.stats.probes = this.probes.count;

		} else this.probes.uniforms.uProbeReady.value = 0;

		const point = this._reflectionPoint || bounds.getCenter( new THREE.Vector3() );
		this.room.position.copy( point );
		this.room.invalidate();
		for ( const surface of this._surfaces ) surface.object.update?.();
		this._dirty.add( 'shadow' );
		this._dirty.add( 'light' );

	}

	_describe( material ) {

		const albedo = new THREE.Color( 0.5, 0.5, 0.5 ), emissive = new THREE.Color( 0, 0, 0 );
		const user = material.userData.giAlbedo;

		if ( user !== undefined ) albedo.set( user );
		else if ( material.color ) {

			albedo.copy( material.color );
			if ( material.map ) albedo.multiply( averageColor( this.renderer, material.map ) );

		}

		if ( material.isMeshBasicMaterial ) { emissive.copy( albedo ); albedo.setRGB( 0, 0, 0 ); }
		else if ( material.emissive ) {

			emissive.copy( material.emissive ).multiplyScalar( material.emissiveIntensity ?? 1 );
			if ( material.emissiveMap ) emissive.multiply( averageColor( this.renderer, material.emissiveMap ) );

		}

		// Rays bounce off a metal as off a mirror; everything rougher in between counts as paint.
		const metal = ( material.metalness || 0 ) > 0.5 ? 1 : 0;
		albedo.r = Math.min( albedo.r, 0.92 ); albedo.g = Math.min( albedo.g, 0.92 ); albedo.b = Math.min( albedo.b, 0.92 );
		const roughness = material.userData.giRoughness ?? ( material.roughness ?? 1 ) * ( material.roughnessMap ? averageColor( this.renderer, material.roughnessMap ).g : 1 );
		return { albedo, emissive, roughness, metal };

	}

	/* ------------------------------------------------------------------ per-frame settings */

	_applySettings() {

		const c = this.config, tier = this._tier, s = this.settings;
		s.uSkyDiffuse.value = c.sky.diffuse;
		s.uSkySpecular.value = c.sky.specular;
		s.uReflection.value = c.reflections.intensity;
		s.uFresnel.value = c.reflections.fresnel;
		s.uPlanar.value = c.reflections.planar;
		this.probes.skyDiffuse.value = c.sky.diffuse;

		const room = this.room.renderer.uniforms;
		room.uSkyDiffuse.value = c.sky.diffuse;
		room.uSkySpecular.value = c.sky.specular;
		room.uGiIntensity.value = c.gi.enabled ? c.gi.intensity : 0;
		for ( const mirror of [ this._mirror, ...this._surfaces.map( ( s ) => s.object.mirror ) ] ) if ( mirror ) for ( const key in room ) mirror.views.uniforms[ key ].value = room[ key ].value;

		const g = this.ssgi.uniforms;
		g.uSsgiRays.value = Math.max( 1, Math.round( c.gi.rays * tier.rays ) );
		g.uSsgiSteps.value = tier.ssgiSteps;
		g.uSsgiDistance.value = c.gi.maxDistance;

		const w = this.world.uniforms;
		w.uWorldRays.value = c.gi.worldRays === 0 ? 0 : Math.max( 1, Math.round( c.gi.worldRays * tier.worldRays ) );
		const tint = tintToRGB( c.gi.offscreenTint );
		w.uOffscreen.value.set( tint.r, tint.g, tint.b, c.gi.offscreen );
		w.uSkyDiffuse.value = c.sky.diffuse;
		w.uUseScreen.value = c.gi.ssgi ? 1 : 0;

		const a = this.gtao.uniforms;
		a.uAoRadius.value = c.ao.radius;
		a.uAoSlices.value = tier.aoSlices;
		a.uAoSteps.value = tier.aoSteps;

		const r = this.ssr.uniforms;
		r.uSsrEnabled.value = c.reflections.ssr ? 1 : 0;
		r.uSsrDistance.value = c.reflections.maxDistance;
		r.uSsrSteps.value = tier.ssrSteps;
		r.uCutoff.value = c.reflections.roughnessCutoff;

		const o = this.composite.uniforms, p = this.composite.pass.uniforms;
		o.uGiIntensity.value = c.gi.enabled ? c.gi.intensity : 0;
		o.uGiSaturation.value = c.gi.saturation;
		o.uAoIntensity.value = c.ao.enabled ? c.ao.intensity : 0;
		o.uReflection.value = c.reflections.intensity;
		o.uFresnel.value = c.reflections.fresnel;
		o.uPlanar.value = c.reflections.planar;
		o.uDebug.value = this.debug;
		p.uDiscColor.value.copy( this.atmosphere.sunColor );
		s.uStars.value = c.sky.stars;
		s.uAureole.value.copy( this.atmosphere.sunColor ).multiplyScalar( Math.min( aerosolDensity( c.sky.turbidity ) / aerosolDensity( 2 ), 4 ) );

		// How bright a white sheet could get in this light: sun and sky, plus every lamp from a metre away.
		const { uLightA, uLightC, uLightCount } = this.lights.uniforms;
		let glare = this.atmosphere.sunLuminance / Math.PI + ( c.sky.enabled ? 0.1 * c.sky.intensity * c.sun.intensity : 0 );
		for ( let i = 0; i < uLightCount.value; i ++ ) { const l = uLightC.value[ i ]; glare += Math.max( l.x, l.y, l.z ) * ( uLightA.value[ i ].w === 2 ? 1 : 1 / Math.PI ); }
		s.uGlare.value = 1.5 * glare;

		const air = c.volumetrics.enabled ? 0.3 * c.volumetrics.density ** 2 : 0, haze = tintToRGB( c.volumetrics.tint );
		s.uHaze.value.set( haze.r, haze.g, haze.b, Math.exp( - air * c.volumetrics.maxDistance ) );
		s.uHazeSun.value.copy( this.atmosphere.sunColor ).multiplyScalar( c.volumetrics.shafts );
		s.uHazeReach.value = c.volumetrics.maxDistance;
		const aerosol = aerosolDensity( c.sky.turbidity );
		s.uClearAir.value.fromArray( AIR.rayleigh.map( ( r, i ) => ( r * c.sky.rayleigh + AIR.aerosol[ i ] * aerosol ) * 1e-6 * c.lens.aerial ) );

		const v = this.volumetrics.uniforms;
		v.uAir.value.set( air, c.volumetrics.shafts, c.volumetrics.heightFalloff, c.volumetrics.maxDistance );
		v.uAirTint.value.copy( haze );
		v.uAirSteps.value = tier.airSteps;

		this.sunShadow.applySettings( c.shadows, tier.shadowTaps );
		this.film.configure( c );

	}

	/* ------------------------------------------------------------------ frame */

	/** Renders one frame to the canvas (or `target`). `delta` is in seconds; left out, the engine keeps time itself. */
	render( delta = this._tick(), target = null ) {

		const { renderer, scene, camera, config } = this;
		const autoClear = renderer.autoClear;
		renderer.autoClear = false;

		this.time += delta;
		this.frame ++;
		this._advanceTransition( delta );
		if ( this._dirty.has( 'size' ) || this.adaptive.changed ) { this._dirty.delete( 'size' ); this.adaptive.changed = false; this._allocate(); }
		this.frameUniforms.uTime.value = this.time;
		this.frameUniforms.uFrame.value = this.frame;

		scene.updateMatrixWorld();
		if ( camera.parent === null ) camera.updateMatrixWorld();
		camera.updateProjectionMatrix();

		const moved = this._scan();
		if ( this._dirty.delete( 'geometry' ) ) this._rebuildGeometry();
		this._updateLight();
		this._applySettings();

		/* a still camera in an unchanged scene turns into a progressive renderer */
		const pose = this._pose( camera );
		const same = this._lastPose !== undefined && pose.every( ( x, i ) => Math.abs( x - this._lastPose[ i ] ) < 1e-6 );
		const changed = moved || this._imageChanged || this._relit || ! same;
		this._imageChanged = false;
		this.still = changed ? 0 : this.still + 1;
		this._lastPose = pose;
		const still = this.still > 2, frozen = this.still > SETTLED;
		this.stats.samples = this.still;
		this.stats.frozen = frozen;

		if ( ! frozen ) this._renderLight( still );
		this._renderImage( still, frozen, delta, target );

		renderer.autoClear = autoClear;
		if ( config.quality.level === 'auto' ) this.adaptive.sample( delta, still );

	}

	_tick() {

		const now = performance.now(), delta = ( now - ( this._last ?? now - 16 ) ) / 1000;
		this._last = now;
		return Math.min( delta, 0.25 );

	}

	_pose( camera ) {

		const e = camera.matrixWorld.elements, p = camera.projectionMatrix.elements;
		return [ ...e, p[ 0 ], p[ 5 ], p[ 8 ], p[ 9 ] ];

	}

	/** Sky, shadow maps, lamps, radiosity: everything independent of the camera. */
	_updateLight() {

		const { renderer, scene, camera, config } = this, dirty = this._dirty;
		let relight = dirty.delete( 'light' );

		if ( dirty.delete( 'sky' ) ) {

			this.atmosphere.update( renderer, config );
			this.lights.uniforms.uSunColor.value.copy( this.atmosphere.sunColor );
			scene.environment = this.atmosphere.environment;
			relight = true;

		}

		if ( relight && this.lights.ensureRig( scene, camera, config ) ) dirty.add( 'geometry' );
		const signature = this.lights.update( renderer, scene, camera, config, this.bvh );
		const lampsChanged = signature !== this._lightSignature;
		this._lightSignature = signature;
		const shadow = dirty.delete( 'shadow' ), motion = dirty.delete( 'motion' );
		const shadows = this._phone ? { ...config.shadows, resolution: Math.min( config.shadows.resolution, 2048 ) } : config.shadows;

		if ( shadow || motion || lampsChanged || relight ) {

			// A walking character needs fresh shadow maps, but the bounce light can keep its history.
			this._hideNonCasters( () => {

				if ( shadow || motion || relight ) this.sunShadow.render( renderer, scene, this._shadowBounds || this.bounds, config.sun, shadows );
				if ( shadow || motion || lampsChanged ) this.lights.renderShadows( renderer, scene );

			} );

		} else if ( this.still > 3 && this.still < 68 ) {

			// While the picture averages, so do the shadow maps: each frame sees them shifted by a fraction of a texel.
			const jitter = [ halton( this.still, 2 ) - 0.5, halton( this.still, 3 ) - 0.5 ];
			this._hideNonCasters( () => {

				if ( this.atmosphere.sunLuminance > 0 ) this.sunShadow.render( renderer, scene, this._shadowBounds || this.bounds, config.sun, shadows, jitter );
				this.lights.renderShadows( renderer, scene, jitter );

			} );

		}

		if ( relight || lampsChanged || shadow ) {

			// A hand-held torch changes every frame; do not throw the whole solution away for it.
			const torch = lampsChanged && ! relight && ! shadow;
			this.probes.invalidate( torch ? 6 : 22 );
			if ( ! torch || this.frame % 8 === 0 ) this.room.invalidate( ! torch );
			this._imageChanged = true;

			if ( ! torch ) {

				this.caustics.invalidate();
				this._forgetLight();
				this._relit = true;

			}

		}

		if ( dirty.delete( 'air' ) ) { this.volumetrics.invalidate(); this._imageChanged = true; }
		if ( dirty.delete( 'image' ) ) this._imageChanged = true;

		if ( this.bvh.ready ) {

			const busy = this.probes.settling > 0;
			for ( let i = this._firstFrame ? 8 : busy ? 3 : this._tier.probeUpdates; i > 0; i -- ) this.probes.update( renderer );
			// Photograph the room once the probes settle, and again when they have converged.
			if ( busy ) this._roomFinal = false;
			if ( busy && this.probes.settling === 0 ) this.room.invalidate();
			else if ( this.probes.average >= 100 && ! this._roomFinal ) { this._roomFinal = true; this.room.invalidate(); }

		}

		// The cubemap is lit by the probes, and reflections by the cubemap. Histories gathered before both have
		// settled still hold light from the old mood: start those afresh.
		const settling = this.bvh.ready && this.probes.settling > 0;
		if ( ! ( this._relit && settling ) ) this.lights.withoutFaces( () => this.room.update( renderer, scene, this._firstFrame ? 6 : this._relit ? 2 : 1 ) );
		if ( this._relit && ! settling && this.room.pending === 0 ) { this._relit = false; this._forgetLight(); }

		// The torch moves with every step of its bearer; its caustics would only smear.
		const lamps = this.lights.uniforms.uLightA.value.map( ( a, i ) => a.w === 0 ? i : - 1 ).filter( ( i ) => i >= ( config.flashlight.enabled ? 1 : 0 ) && i < this.lights.uniforms.uLightCount.value );
		this.caustics.render( renderer, this._shadowBounds || this.bounds, this.atmosphere.sunLuminance > 0 ? this.atmosphere.sunDirection : null, lamps, config.lens.caustics );

	}

	_forgetLight() {

		this.denoiser.invalidate();
		this.ssr.invalidate();
		this.ssgi.uniforms.uHistory.value = 0;

	}

	/** Meshes with `userData.castSunShadow = false`, water and proxies never cast. */
	_hideNonCasters( draw ) {

		const { sunShadow, lights } = this, mask = ( 1 << FORWARD_LAYER ) | ( 1 << PROXY_LAYER ), hidden = [];
		for ( const [ mesh ] of this._tracked ) if ( mesh.userData.castSunShadow === false && mesh.visible ) { hidden.push( mesh ); mesh.visible = false; }
		// Solid glass does cast: the light it removes reappears in the caustics map.
		for ( const { kind, mesh } of this._surfaces ) if ( kind === 'glass' ) mesh.layers.enable( 0 );
		sunShadow.camera.layers.mask = lights.camera.layers.mask = ~ mask;
		draw();
		for ( const mesh of hidden ) mesh.visible = true;
		for ( const { kind, mesh } of this._surfaces ) if ( kind === 'glass' ) mesh.layers.set( FORWARD_LAYER );

	}

	_renderLight( still ) {

		const { renderer, scene, camera, config, view } = this;
		// Tent-distributed offsets: averaged over time this is a soft optical filter, not a hard pixel box.
		const tent = ( x ) => ( x < 0.5 ? Math.sqrt( 2 * x ) - 1 : 1 - Math.sqrt( 2 - 2 * x ) ) * 0.9;
		const index = this.frame % 1024 + 1, jx = tent( halton( index, 2 ) ), jy = tent( halton( index, 3 ) );
		const plain = new THREE.Matrix4().multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
		if ( this._firstFrame ) { view.uPrevViewProj.value.copy( plain ); view.uPrevView.value.copy( camera.matrixWorldInverse ); }
		else { view.uPrevViewProj.value.copy( this._previousViewProj ); view.uPrevView.value.copy( this._previousView ); }

		const e = camera.projectionMatrix.elements, e8 = e[ 8 ], e9 = e[ 9 ];
		e[ 8 ] += jx * 2 / this.width;
		e[ 9 ] += jy * 2 / this.height;
		updateView( view, camera, this.width, this.height );
		view.uJitter.value.set( jx / this.width, jy / this.height );
		geometryUniforms.leInvView.value.copy( camera.matrixWorld );
		geometryUniforms.leViewProj.value.copy( plain );
		geometryUniforms.lePrevViewProj.value.copy( view.uPrevViewProj.value );

		this.gbuffer.render( renderer, scene, camera );
		this.hiz.render( renderer );
		this.direct.render( renderer );

		// First, because the denoiser asks it where fine contact detail lives.
		this.gtao.render( renderer );

		const maxHistory = still ? 255 : this._relit ? 3 : 24;
		if ( config.gi.enabled ) {

			// uHistory is 0 for exactly one frame after a light change: no feedback from old bounce.
			this.ssgi.reflection.value = this.ssr.texture;
			this.ssgi.render( renderer, config.gi.ssgi );
			this.world.render( renderer, this.bvh.ready && config.gi.worldRays > 0 );
			this.denoiser.render( renderer, this.world.target.texture, { strength: config.gi.denoise, maxHistory } );
			this.indirect.tIndirect.value = this.denoiser.texture;
			this.ssgi.uniforms.uHistory.value = 1;

		}

		this.ssr.render( renderer, this.composite.texture, { still, maxHistory: Math.min( maxHistory, still ? 255 : 16 ) } );

		for ( const { kind, object } of this._surfaces ) if ( kind === 'water' && object.mesh.visible ) object.render( renderer, scene, camera );
		this._mirror?.render( renderer, scene, camera );
		this.composite.pass.uniforms.tMirror.value = this._mirror ? this._mirror.target.texture : null;

		const u = this.composite.uniforms;
		u.tGi.value = this.denoiser.texture;
		u.tGiMeta.value = this.denoiser.history.read.textures[ 1 ];
		u.tReflection.value = this.ssr.texture;
		this.composite.render( renderer );

		e[ 8 ] = e8;
		e[ 9 ] = e9;
		this._previousViewProj = plain;
		this._previousView = camera.matrixWorldInverse.clone();

	}

	_renderImage( still, frozen, delta, target ) {

		const { renderer, scene, camera, config, view } = this;
		const animated = this._forwardCount > 0;

		if ( ! frozen || animated ) {

			let color = this.composite.texture;

			if ( animated ) {

				const e = camera.projectionMatrix.elements, saved = [ e[ 8 ], e[ 9 ] ];
				e[ 8 ] = view.uProj.value.elements[ 8 ];
				e[ 9 ] = view.uProj.value.elements[ 9 ];
				this.sceneTexture.value = color;
				this.copy.uniforms.tSource.value = color;
				this.copy.render( renderer, this.forward );
				const mask = camera.layers.mask, background = scene.background;
				camera.layers.set( FORWARD_LAYER );
				scene.background = null;
				renderer.setRenderTarget( this.forward );
				renderer.render( scene, camera );
				camera.layers.mask = mask;
				scene.background = background;
				[ e[ 8 ], e[ 9 ] ] = saved;
				color = this.forward.texture;

			}

			if ( config.volumetrics.enabled && config.volumetrics.density > 0 && ! this.debug ) color = this.volumetrics.render( renderer, color, still );
			this.resolved = this.taa.render( renderer, color, this.exposure.targets, { still, sharpness: config.lens.sharpness } );

		}

		let image = this.resolved;

		if ( config.volumetrics.dust && config.volumetrics.enabled && ! this.debug ) {

			// Motes are drawn into a scratch copy so the resolved image itself stays clean.
			this.scratch ??= createTarget( this.width, this.height );
			this.blit ??= new FullscreenPass( 'blit', COMMON + 'in vec2 vUv; out vec4 outColor; uniform sampler2D tSource; void main() { outColor = textureLod( tSource, vUv, 0.0 ); }', uniforms( { tSource: null } ) );
			this.blit.uniforms.tSource.value = image;
			this.blit.render( renderer, this.scratch );
			this.dust.uniforms.uDustGain.value = config.volumetrics.shafts;
			this.dust.render( renderer, camera, this.scratch, config.volumetrics.dustDensity );
			image = this.scratch.texture;

		}

		// After a hard cut the iris stays wide awake until the new light has settled, then resumes its own pace.
		if ( this._cut ) { this.exposure.jump(); this._cut = Boolean( this._relit ); }
		this.exposure.render( renderer, this.resolved, config.exposure, delta );
		const f = this.film.uniforms;
		f.tColor.value = image;
		f.tExposure.value = this.exposure.texture;
		f.uAspect.value = this.width / this.height;

		if ( config.bloom.enabled ) this.bloom.render( renderer, image, this.exposure.texture, config.exposure.ev, config.bloom );
		f.tBloom.value = this.bloom.texture;
		this.film.render( renderer, target );
		this._firstFrame = false;

	}

	/** Frees every GPU resource and hands renderer, scene and materials back unchanged. */
	dispose() {

		this._disposeSized();
		for ( const { object } of this._surfaces ) object.dispose();
		for ( const [ mesh, entry ] of this._tracked ) {

			for ( const material of Array.isArray( mesh.material ) ? mesh.material : [ mesh.material ] ) restoreMaterial( material );
			if ( entry.forward || mesh.userData.giProxy ) mesh.layers.set( 0 );

		}

		for ( const part of [ this._mirror, this.atmosphere, this.sunShadow, this.lights, this.bvh, this.probes, this.room, this.caustics, this.exposure, this.film, this.scratch, this.blit ] ) part?.dispose();
		const r = this.renderer, s = this._saved;
		r.toneMapping = s.toneMapping;
		r.autoClear = s.autoClear;
		r.outputColorSpace = s.outputColorSpace;
		r.shadowMap.autoUpdate = s.shadows;
		this.scene.environment = s.environment;

	}

}
