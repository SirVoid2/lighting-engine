import * as THREE from 'three';
import { FullscreenPass, uniforms } from '../core/Pass.js';
import { GBuffer, createView, updateView, geometryUniforms } from '../core/GBuffer.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';
import { BRDF, LTC } from '../shaders/brdf.glsl.js';
import { SKY, STARS } from '../shaders/sky.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { PROBES, LIGHTS } from '../shaders/tracing.glsl.js';
import { PHASE, HAZE } from '../shaders/haze.glsl.js';
import { DIRECT } from '../lights/DirectLightPass.js';

/**
 * Renders the lit scene from any other camera in one deferred pass: sun and lamps with full PCSS,
 * indirect light from the radiosity volume, sky behind. Used by planar mirrors and the reflection
 * cubemap, so what you see *in* the water obeys the same light transport as what you see beside it.
 */
const FRAGMENT = COMMON + VIEW + NOISE + GBUFFER + BRDF + LTC + SKY + STARS + PHASE + HAZE + SHADOWS + SPOT_SHADOWS + PROBES + LIGHTS + DIRECT + /* glsl */`
in vec2 vUv;
out vec4 outColor;                  // rgb radiance, a distance from the eye
uniform float uSkyDiffuse, uSkySpecular, uGiIntensity;
#ifdef ROOM_REFLECTIONS
	uniform samplerCube uRoomCube;
	uniform vec3 uRoomPosition;
	uniform float uRoomReady;
#endif

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	Surface s = readSurface( px, vUv );
	if ( s.z >= SKY_Z ) {
		vec3 dir = viewRay( vUv ), sky = hazySky( dir );
		#ifdef ROOM_REFLECTIONS
			sky += starlight( dir );          // a puddle shows them, a blurred cubemap would only smear them
		#endif
		outColor = vec4( min( sky * uSkySpecular, vec3( 200.0 ) ), 1.0e3 );
		return;
	}
	s.lobe = pixelLobe( px, s );
	vec3 d, r;
	vec4 p = sampleProbes( s.P, s.N, s.V );
	directLight( s, noise1( px, 7, uFrame ), 1.0, 1.0 - p.a * step( 1e-3, uGiIntensity ), d, r );
	vec3 E = mix( skyIrradiance( s.N ) * uSkyDiffuse, p.rgb, p.a ) * uGiIntensity;
	vec3 R = reflect( - s.V, s.N );
	vec4 g = sampleProbes( s.P, normalize( mix( R, s.N, s.rough * s.rough ) ), s.V );
	vec3 broad = mix( skyIrradiance( R ) * uSkySpecular, g.rgb, g.a ) * INV_PI;
	#ifdef ROOM_REFLECTIONS
		/* polished metal inside a mirror needs something to reflect: a parallax-shifted cubemap */
		if ( s.rough < 0.6 && uRoomReady > 0.5 ) {
			vec3 c = textureLod( uRoomCube, s.P - uRoomPosition + R * 9.0, s.rough * 7.0 ).rgb;
			broad = mix( c, broad, smoothstep( 0.25, 0.6, s.rough ) );
		}
	#else
		/* a highlight belongs to one point of view; in a cubemap it would be wrong for every other */
		r = vec3( 0.0 );
	#endif
	float NoV = max( dot( s.N, s.V ), 1e-3 );
	vec3 L = d + r + s.emissive + s.diffuse * E * INV_PI * s.ao + broad * environmentBRDF( s.f0, s.rough, NoV ) * s.ao;
	float d1 = distance( s.P, uCamPos );
	outColor = vec4( min( throughAir( L, - s.V, d1 ), vec3( 200.0 ) ), d1 );
}`;

export class ViewRenderer {

	/**
	 * @param {object} frame   Uniforms shared by all views (time, frame, noise).
	 * @param {object} scene   Uniforms shared by all scene shaders (sky, shadows, lights, probes …).
	 */
	constructor( width, height, frame, scene, { roomReflections = true } = {} ) {

		this.view = createView( frame );
		this.gbuffer = new GBuffer( width, height, this.view, { thickness: false } );
		this.width = width;
		this.height = height;
		this.uniforms = uniforms( { uSkyDiffuse: 1, uSkySpecular: 1, uGiIntensity: 1 } );
		this.pass = new FullscreenPass( 'secondary-view', FRAGMENT, { ...this.view, ...this.gbuffer.uniforms, ...scene, ...this.uniforms }, { defines: roomReflections ? { ROOM_REFLECTIONS: 1 } : {} } );

	}

	render( renderer, scene, camera, target, face = 0 ) {

		updateView( this.view, camera, this.width, this.height );
		const saved = [ geometryUniforms.leInvView.value.clone(), geometryUniforms.leViewProj.value.clone(), geometryUniforms.lePrevViewProj.value.clone() ];
		geometryUniforms.leInvView.value.copy( this.view.uInvView.value );
		geometryUniforms.leViewProj.value.copy( this.view.uViewProj.value );
		geometryUniforms.lePrevViewProj.value.copy( this.view.uViewProj.value );
		this.gbuffer.render( renderer, scene, camera );
		geometryUniforms.leInvView.value.copy( saved[ 0 ] );
		geometryUniforms.leViewProj.value.copy( saved[ 1 ] );
		geometryUniforms.lePrevViewProj.value.copy( saved[ 2 ] );
		this.pass.render( renderer, target, face );

	}

	setSize( width, height ) {

		this.width = width;
		this.height = height;
		this.gbuffer.setSize( width, height );

	}

	dispose() {

		this.gbuffer.dispose();
		this.pass.dispose();

	}

}

const FACES = [ // forward, up — OpenGL cube-face convention, so shaders sample with plain world directions
	[ [ 1, 0, 0 ], [ 0, - 1, 0 ] ], [ [ - 1, 0, 0 ], [ 0, - 1, 0 ] ],
	[ [ 0, 1, 0 ], [ 0, 0, 1 ] ], [ [ 0, - 1, 0 ], [ 0, 0, - 1 ] ],
	[ [ 0, 0, 1 ], [ 0, - 1, 0 ] ], [ [ 0, 0, - 1 ], [ 0, - 1, 0 ] ]
];

/**
 * Lit cubemap of the surroundings with distance in alpha. Reflection rays that leave the screen are
 * traced in the BVH and then look their hit point up here, which gives textured, parallax-exact
 * reflections of everything the camera cannot see.
 */
export class ReflectionProbe {

	constructor( size, frame, scene ) {

		// The cubemap cannot be read while it is being drawn.
		this.renderer = new ViewRenderer( size, size, frame, scene, { roomReflections: false } );
		this.target = new THREE.WebGLCubeRenderTarget( size, {
			type: THREE.HalfFloatType, format: THREE.RGBAFormat, colorSpace: THREE.NoColorSpace,
			generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false
		} );
		this.camera = new THREE.PerspectiveCamera( 90, 1, 0.05, 2000 );
		this.position = new THREE.Vector3();
		this.uniforms = uniforms( { uRoomCube: this.target.texture, uRoomPosition: this.position, uRoomReady: 0 } );
		this.pending = 6;

	}

	/** Schedules a new photograph. `stale` also withdraws the old one, taken in different light, until then. */
	invalidate( stale = false ) {

		this.pending = 6;
		if ( stale ) this.uniforms.uRoomReady.value = 0;

	}

	/** Refreshes up to `faces` cube faces; a full refresh is spread over several frames. */
	update( renderer, scene, faces = 1 ) {

		while ( faces -- > 0 && this.pending > 0 ) {

			const face = 6 - this.pending, [ forward, up ] = FACES[ face ], camera = this.camera;
			camera.position.copy( this.position );
			camera.up.fromArray( up );
			camera.lookAt( this.position.x + forward[ 0 ], this.position.y + forward[ 1 ], this.position.z + forward[ 2 ] );
			camera.updateMatrixWorld( true );
			// Mip chain is only rebuilt once, after the last face.
			this.target.texture.generateMipmaps = this.pending === 1;
			this.renderer.render( renderer, scene, camera, this.target, face );
			this.pending --;
			if ( this.pending === 0 ) this.uniforms.uRoomReady.value = 1;

		}

	}

	dispose() {

		this.renderer.dispose();
		this.target.dispose();

	}

}
