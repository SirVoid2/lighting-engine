import * as THREE from 'three';
import { uniforms } from '../core/Pass.js';
import { COMMON, VIEW } from '../shaders/common.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { LIGHTS } from '../shaders/tracing.glsl.js';
import { PHASE } from '../shaders/haze.glsl.js';

/**
 * Airborne dust. Each mote drifts on slow air currents and is lit individually by the sun's and
 * lamps' shadow maps, so specks flare up inside a shaft and vanish the moment they leave it.
 * Their sizes follow a power law, so a few glint while most only just register, and those out of focus
 * swell into large, faint discs: the defocus blur of a real lens.
 */
const VERTEX = COMMON + VIEW + SHADOWS + SPOT_SHADOWS + LIGHTS + PHASE + /* glsl */`
in vec3 position;                    // random seed in [ 0, 1 )³
uniform sampler2D tLinear;
uniform vec3 uSunDir;
uniform float uDustSize, uDustGain;
out vec4 vLight;
void main() {
	gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
	gl_PointSize = 1.0;
	vLight = vec4( 0.0 );
	const float SPAN = 7.0;
	vec3 seed = position;
	float phase = seed.x * 91.0 + seed.y * 37.0;
	vec3 drift = vec3( 0.021, - 0.006, 0.013 ) * uTime + 0.10 * vec3( sin( uTime * 0.23 + phase ), sin( uTime * 0.17 + phase * 1.7 ), cos( uTime * 0.19 + phase * 0.6 ) );
	vec3 p = seed * SPAN + drift;
	vec3 centre = uCamPos - uInvView[ 2 ].xyz * SPAN * 0.42;
	p = mod( p - centre + 0.5 * SPAN, SPAN ) - 0.5 * SPAN + centre;
	vec4 v = uView * vec4( p, 1.0 );
	if ( v.z > - 0.25 ) return;
	vec4 c = uProj * v;
	vec2 uv = c.xy / c.w * 0.5 + 0.5;
	if ( any( lessThan( uv, vec2( 0.0 ) ) ) || any( greaterThan( uv, vec2( 1.0 ) ) ) ) return;
	if ( texelFetch( tLinear, ivec2( uv * uRes ), 0 ).r < - v.z ) return;
	vec3 rd = normalize( p - uCamPos );
	vec3 L = uSunColor * sunTap( p ) * dustPhase( dot( rd, uSunDir ) );
	for ( int i = 0; i < uLightCount; i ++ ) {
		if ( uLightA[ i ].w > 0.5 ) continue;
		vec3 d = uLightA[ i ].xyz - p; float d2 = max( dot( d, d ), 0.05 );
		vec3 l = d * inversesqrt( d2 );
		float s = max( spotProfile( i, - l ) - uLightD[ i ].z * 2.0, 0.0 );
		if ( uLightD[ i ].y >= 0.0 ) s *= spotTap( int( uLightD[ i ].y ), p );
		L += uLightC[ i ].rgb * s / d2 * dustPhase( dot( rd, l ) );
	}
	if ( maxOf( L ) <= 0.0 ) return;
	/* blur disc of a 35 mm lens at f/2 focused 3.5 m away, in pixels, on top of what the lens blurs anyway;
	   a mote's light spreads over that area, so most motes only just register */
	float z = - v.z;
	float coc = abs( 1.0 / z - 1.0 / 3.5 ) * uRes.y * 0.0260;
	float grain = uDustSize * uRes.y / 900.0, size = clamp( 4.4 * grain + coc, 4.4, 30.0 );
	float weight = 0.45 * pow( max( fract( seed.x * 57.3 + seed.z * 113.7 ), 0.012 ), - 0.62 );
	float glint = 0.35 + 1.4 * pow( 0.5 + 0.5 * sin( uTime * ( 0.6 + seed.z ) + phase * 5.0 ), 3.0 );
	vLight = vec4( L * glint * weight * 1.2 * uDustGain * sq( grain / size ) * smoothstep( 0.25, 0.8, z ) * ( 1.0 - smoothstep( SPAN * 0.5, SPAN * 0.85, z ) ), smoothstep( 4.5, 9.0, size ) );
	/* sharp specks would read as faulty pixels: what catches the eye in real air is the blurred ones near the lens */
	vLight.rgb *= mix( 0.13, 2.4, smoothstep( 5.0, 13.0, size ) );
	gl_PointSize = size;
	gl_Position = c;
}`;

const FRAGMENT = /* glsl */`
precision highp float;
in vec4 vLight;
out vec4 outColor;
void main() {
	float r = length( gl_PointCoord * 2.0 - 1.0 );
	if ( r >= 1.0 ) discard;
	/* a point in focus, an even disc with a soft rim out of it */
	outColor = vec4( vLight.rgb * mix( 1.4 * exp( - 4.5 * r * r ), 0.62 * ( 1.0 - smoothstep( 0.66, 1.0, r ) ), vLight.a ), 0.0 );
}`;

export class DustMotes {

	constructor( uniformsIn, max = 9000 ) {

		const seeds = new Float32Array( max * 3 );
		let s = 4711;
		for ( let i = 0; i < seeds.length; i ++ ) seeds[ i ] = ( s = ( s * 1664525 + 1013904223 ) >>> 0 ) / 4294967296;
		this.geometry = new THREE.BufferGeometry();
		this.geometry.setAttribute( 'position', new THREE.BufferAttribute( seeds, 3 ) );
		this.uniforms = uniforms( { uDustSize: 1.0, uDustGain: 1 } );
		this.material = new THREE.RawShaderMaterial( {
			name: 'dust', glslVersion: THREE.GLSL3, vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: { ...uniformsIn, ...this.uniforms },
			depthTest: false, depthWrite: false, transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor
		} );
		this.points = new THREE.Points( this.geometry, this.material );
		this.points.frustumCulled = false;
		this.scene = new THREE.Scene();
		this.scene.add( this.points );
		this.max = max;

	}

	/** Adds motes on top of an already resolved HDR image, so they stay crisp. */
	render( renderer, camera, target, density ) {

		if ( density <= 0 ) return;
		this.geometry.setDrawRange( 0, Math.round( this.max * density ) );
		renderer.setRenderTarget( target );
		renderer.render( this.scene, camera );

	}

	dispose() {

		this.geometry.dispose();
		this.material.dispose();

	}

}
