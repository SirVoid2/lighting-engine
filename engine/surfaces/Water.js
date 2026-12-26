import * as THREE from 'three';
import { uniforms } from '../core/Pass.js';
import { FORWARD_LAYER } from '../core/GBuffer.js';
import { PlanarMirror } from '../reflections/PlanarMirror.js';
import { COMMON, VIEW, NOISE } from '../shaders/common.glsl.js';
import { BRDF } from '../shaders/brdf.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { SHADOWS } from '../shaders/shadows.glsl.js';
import { PROBES } from '../shaders/tracing.glsl.js';
import { PHASE, HAZE } from '../shaders/haze.glsl.js';

/** Capillary–gravity ripples; the caustics pass evaluates the very same function. */
export const RIPPLES = /* glsl */`
uniform vec4 uRipple;            // slope, frequency (1/m), speed, 0
/* A wave shorter than about three pixels ('foot', in metres) would only flicker: it is left out, and 'lost' returns the
   slope that went with it (rms), so that it can blur the reflection instead. */
vec3 waterNormal( vec2 p, float time, float foot, out float lost ) {
	vec2 g = vec2( 0.0 );
	lost = 0.0;
	for ( int i = 0; i < 11; i ++ ) {
		float f = float( i ), a = f * 2.39996 + 0.7;
		vec2 d = vec2( cos( a ), sin( a ) );
		float k = uRipple.y * TAU * ( 0.55 + 0.39 * f );
		float w = sqrt( 9.81 * k + 7.4e-5 * k * k * k );
		float warp = 1.3 * sin( dot( p, d.yx ) * uRipple.y * 1.9 + f * 1.3 + time * uRipple.z * 0.4 );
		float size = 1.0 / ( 1.0 + 0.42 * f ), keep = 1.0 - smoothstep( 0.18, 0.45, foot * k / TAU );
		g += d * cos( dot( d, p ) * k + w * time * uRipple.z + f * 1.7 + warp ) * size * keep;
		lost += 0.5 * size * size * ( 1.0 - keep * keep );
	}
	lost = sqrt( lost ) * uRipple.x;
	return normalize( vec3( - g.x * uRipple.x, 1.0, - g.y * uRipple.x ) );
}
`;

const VERTEX = /* glsl */`
precision highp float;
in vec3 position;
uniform mat4 modelMatrix, viewMatrix, projectionMatrix;
out vec3 vWorld;
void main() {
	vec4 w = modelMatrix * vec4( position, 1.0 );
	vWorld = w.xyz;
	gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAGMENT = COMMON + VIEW + NOISE + BRDF.replace( /vec3 specularGGX[\s\S]*$/, '' ) + SKY + PHASE + HAZE + SHADOWS + PROBES + RIPPLES + /* glsl */`
in vec3 vWorld;
layout( location = 0 ) out vec4 outColor;
uniform sampler2D tScene, tLinear, tMirror;
uniform mat4 uMirrorViewProj;
uniform vec3 uMirrorEye, uAbsorb, uScatter, uSunColor;
uniform float uPlanar, uFresnel, uReflection, uWaterRough;

void main() {
	vec2 uv = gl_FragCoord.xy * uInvRes;
	vec3 P = vWorld, V = normalize( uCamPos - P );
	float eye = distance( uCamPos, P );
	/* how far one pixel reaches across the water, stretched by the grazing view */
	float zoom = uProj[ 1 ][ 1 ] * uRes.y * 0.5, lost;
	vec3 N = waterNormal( P.xz, uTime, eye / ( zoom * max( V.y, 0.04 ) ), lost );
	float NoV = max( dot( N, V ), 1e-3 );
	float F = fresnelSchlick( 0.02, NoV );
	F = saturate( F * ( 1.0 + ( uFresnel - 1.0 ) * pow5( 1.0 - NoV ) ) ) * uReflection;

	/* reflection: bend the ray, meet the mirrored scene at its real distance */
	vec4 m = uMirrorViewProj * vec4( P, 1.0 );
	vec2 muv = m.xy / m.w * 0.5 + 0.5;
	float travel = max( textureLod( tMirror, muv, 0.0 ).a - distance( P, uMirrorEye ), 0.05 );
	vec3 R = reflect( - V, N );
	R.y = max( R.y, 0.004 );
	vec4 q = uMirrorViewProj * vec4( P + normalize( R ) * min( travel, 60.0 ), 1.0 );
	vec2 ruv = clamp( q.xy / q.w * 0.5 + 0.5, 0.001, 0.999 );
	vec3 mirror = textureLod( tMirror, ruv, uWaterRough * 7.0 + log2( 1.0 + 2.0 * lost * zoom * travel / ( travel + eye ) ) ).rgb;
	vec3 reflection = mix( hazySky( normalize( R ) ), mirror, uPlanar );

	/* refraction: Snell, straight to the bed, Beer–Lambert on the way */
	vec3 T = refract( - V, N, 1.0 / 1.333 );
	vec3 bed = ( uInvView * vec4( viewPosition( uv, texelFetch( tLinear, ivec2( gl_FragCoord.xy ), 0 ).r ), 1.0 ) ).xyz;
	float depth = max( P.y - bed.y, 0.0 );
	float path = depth / max( - T.y, 0.15 );
	vec4 s = uViewProj * vec4( P + T * path, 1.0 );
	vec2 suv = s.xy / s.w * 0.5 + 0.5;
	/* only what truly lies under the surface may be seen through it, never the rim in front: all four
	   texels the filter would blend have to be submerged */
	bool submerged = all( greaterThan( suv, vec2( 0.0 ) ) ) && all( lessThan( suv, vec2( 1.0 ) ) );
	ivec2 corner = ivec2( floor( suv * uRes - 0.5 ) );
	for ( int i = 0; i < 4 && submerged; i ++ ) {
		ivec2 q = clamp( corner + ivec2( i & 1, i >> 1 ), ivec2( 0 ), ivec2( uRes ) - 1 );
		vec3 seen = viewPosition( ( vec2( q ) + 0.5 ) * uInvRes, texelFetch( tLinear, q, 0 ).r );
		submerged = ( uInvView * vec4( seen, 1.0 ) ).y < P.y - 0.002;
	}
	vec3 below = submerged ? textureLod( tScene, suv, 0.0 ).rgb : texelFetch( tScene, ivec2( gl_FragCoord.xy ), 0 ).rgb;

	/* what reaches the surface decides how much the water itself scatters back */
	float NoL = max( dot( N, uSunDir ), 0.0 );
	vec3 sun = NoL > 0.0 && maxOf( uSunColor ) > 0.0 ? uSunColor * sunVisibility( P, vec3( 0.0, 1.0, 0.0 ), noise1( ivec2( gl_FragCoord.xy ), 7, uFrame ) ) : vec3( 0.0 );
	vec4 p = sampleProbes( P, vec3( 0.0, 1.0, 0.0 ), V );
	vec3 E = sun * NoL + mix( skyIrradiance( vec3( 0.0, 1.0, 0.0 ) ), p.rgb, p.a );
	vec3 absorb = exp( - uAbsorb * path * 2.2 );
	below = below * absorb + uScatter * E * INV_PI * ( 1.0 - absorb );

	/* the sun's own glint */
	vec3 glint = vec3( 0.0 );
	if ( maxOf( sun ) > 0.0 ) {
		vec3 H = normalize( uSunDir + V );
		float a = max( uWaterRough * uWaterRough, 0.0014 ) + 1.4 * lost;
		float spec = distributionGGX( saturate( dot( N, H ) ), a ) * visibilitySmith( NoL, NoV, a ) * fresnelSchlick( 0.02, saturate( dot( V, H ) ) );
		/* calm enough to see the ripples one by one: each bends an image of the sun, together they make the glitter */
		float still = ( 1.0 - smoothstep( 1.0e-4, 8.0e-4, lost ) ) * ( 1.0 - smoothstep( 0.03, 0.06, uWaterRough ) );
		float image = still > 0.0 ? fresnelSchlick( 0.02, NoV ) * sourceImage( reflect( - V, N ), uSunDir, 0.00465, uWaterRough * uWaterRough + 0.0005 ) : 0.0;
		glint = sun * min( mix( spec * NoL, image, still ), 6.0e3 );
	}

	outColor = vec4( mix( below, reflection, F ) + glint, 1.0 );
}`;

/**
 * Calm water on any flat, horizontal mesh: planar mirror + refraction + absorption + exact Schlick
 * Fresnel. Create it through `engine.addWater( mesh, options )`.
 */
export class Water {

	/**
	 * @param {THREE.Mesh} mesh      Horizontal surface; its material is replaced.
	 * @param {object} options       `ripple` slope, `scale` 1/m, `speed`, `absorption` RGB 1/m, `scatter` colour, `roughness`.
	 *                               The defaults are clear water with a breath of air over it.
	 */
	constructor( mesh, options, { frame, scene, view, width, height, settings } ) {

		this.mesh = mesh;
		this.mirror = new PlanarMirror( width, height, frame, scene );
		this.ripple = uniforms( { uRipple: new THREE.Vector4( options.ripple ?? 0.006, options.scale ?? 1.1, options.speed ?? 0.5, 0 ) } );
		this.uniforms = {
			...view, ...scene, ...settings, ...this.ripple, ...this.mirror.uniforms,
			...uniforms( {
				uMirrorViewProj: new THREE.Matrix4(), uMirrorEye: new THREE.Vector3(),
				uAbsorb: new THREE.Vector3( ...( options.absorption ?? [ 0.40, 0.09, 0.05 ] ) ),
				uScatter: new THREE.Color( options.scatter ?? 0x1a2422 ), uWaterRough: options.roughness ?? 0.03
			} )
		};
		this.previousMaterial = mesh.material;
		mesh.material = new THREE.RawShaderMaterial( {
			name: 'water', glslVersion: THREE.GLSL3, vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms,
			depthTest: true, depthWrite: true, blending: THREE.NoBlending, side: THREE.DoubleSide
		} );
		mesh.layers.set( FORWARD_LAYER );
		mesh.userData.gi = false;
		mesh.userData.engineSurface = 'water';

	}

	render( renderer, scene, camera ) {

		this.mesh.updateWorldMatrix( true, false );
		this.mirror.point.setFromMatrixPosition( this.mesh.matrixWorld );
		this.mirror.render( renderer, scene, camera );
		const m = this.mirror.camera;
		this.uniforms.uMirrorViewProj.value.multiplyMatrices( m.projectionMatrix, m.matrixWorldInverse );
		this.uniforms.uMirrorEye.value.setFromMatrixPosition( m.matrixWorld );

	}

	setSize( width, height ) {

		this.mirror.setSize( width, height );

	}

	dispose() {

		this.mesh.material.dispose();
		this.mesh.material = this.previousMaterial;
		this.mesh.layers.set( 0 );
		this.mirror.dispose();

	}

}
