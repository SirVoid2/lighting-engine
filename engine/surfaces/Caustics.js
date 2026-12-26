import * as THREE from 'three';
import { FullscreenPass, PingPong, createTarget, uniforms } from '../core/Pass.js';
import { COMMON } from '../shaders/common.glsl.js';
import { SHADOWS } from '../shaders/shadows.glsl.js';
import { BVH, LIGHTS } from '../shaders/tracing.glsl.js';
import { fitOrtho } from '../core/fitOrtho.js';
import { CONVEX } from './Glass.js';
import { RIPPLES } from './Water.js';

/**
 * Focused light.
 *   Glass  – spectral photons from the sun and from every spotlight are traced through the solid and
 *            scattered over whatever they hit: the prism's rainbow, the bright streaks in its shadow.
 *   Water  – a fine grid of the sunlit surface is reflected onto walls and ceilings; where the grid
 *            folds, light concentrates, exactly like the shimmer beside a real pool.
 * Everything lands in one orthographic map, read back by the direct-light pass.
 */

const MAP = COMMON + /* glsl */`
uniform mat4 uCausticMatrix;       // world → ( u, v, metres along the map's axis )
uniform vec3 uSunDir;
vec4 toMap( vec3 P, out vec3 q ) {
	q = ( uCausticMatrix * vec4( P, 1.0 ) ).xyz;
	return vec4( q.xy * 2.0 - 1.0, 0.0, 1.0 );
}
`;

const GLASS_VERTEX = MAP + BVH + LIGHTS + CONVEX + /* glsl */`
in vec3 position;
uniform vec4 uSphere;
uniform float uIor, uDispersion, uPhotonFlux, uPointSize;
uniform int uPhotons, uSeed, uLamp;     // uLamp: index of the spotlight, −1 for the sun
out vec4 vEnergy;

/* CIE observer fits (Wyman 2013) → linear sRGB, normalised so that all wavelengths sum to white */
vec3 spectrum( float nm ) {
	vec3 x3 = vec3( ( nm - 442.0 ) * ( nm < 442.0 ? 0.0624 : 0.0374 ), ( nm - 599.8 ) * ( nm < 599.8 ? 0.0264 : 0.0323 ), ( nm - 501.1 ) * ( nm < 501.1 ? 0.0490 : 0.0382 ) );
	vec2 y2 = vec2( ( nm - 568.8 ) * ( nm < 568.8 ? 0.0213 : 0.0247 ), ( nm - 530.9 ) * ( nm < 530.9 ? 0.0613 : 0.0322 ) );
	vec2 z2 = vec2( ( nm - 437.0 ) * ( nm < 437.0 ? 0.0845 : 0.0278 ), ( nm - 459.0 ) * ( nm < 459.0 ? 0.0385 : 0.0725 ) );
	vec3 gx = exp( - 0.5 * x3 * x3 );
	vec2 gy = exp( - 0.5 * y2 * y2 ), gz = exp( - 0.5 * z2 * z2 );
	float X = 0.362 * gx.x + 1.056 * gx.y - 0.065 * gx.z, Y = 0.821 * gy.x + 0.286 * gy.y, Z = 1.217 * gz.x + 0.681 * gz.y;
	vec3 rgb = vec3( 3.2405 * X - 1.5371 * Y - 0.4985 * Z, - 0.9693 * X + 1.8760 * Y + 0.0416 * Z, 0.0556 * X - 0.2040 * Y + 1.0572 * Z );
	return max( rgb, 0.0 ) * vec3( 2.05, 2.62, 2.72 );
}

float random( uint n ) {
	n = ( n << 13U ) ^ n;
	n = n * ( n * n * 15731U + 789221U ) + 1376312589U;
	return float( n & 0x7fffffffU ) / 2147483647.0;
}

void main() {
	gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
	gl_PointSize = uPointSize;
	vEnergy = vec4( 0.0 );
	uint id = uint( gl_VertexID ) + uint( uSeed ) * uint( uPhotons );
	vec2 u = vec2( random( id * 7U ), random( id * 7U + 1U ) ) * 2.0 - 1.0;
	float lambda = mix( 405.0, 690.0, random( id * 7U + 2U ) );
	/* aim at a disc that covers the glass, from half a degree of sky or from the lamp's own face */
	bool sun = uLamp < 0;
	int lamp = max( uLamp, 0 );
	vec3 axis = sun ? uSunDir : normalize( uLightA[ lamp ].xyz - uSphere.xyz ), t, b;
	basis( axis, t, b );
	float ring = sqrt( random( id * 7U + 3U ) ), az = TAU * random( id * 7U + 4U );
	vec3 wobble = ( t * cos( az ) + b * sin( az ) ) * ring, aim = uSphere.xyz + ( t * u.x + b * u.y ) * uSphere.w;
	vec3 ro, rd, power = uSunColor;
	float reach = 1.0e3;
	if ( sun ) {
		rd = normalize( - uSunDir + wobble * 0.00465 );
		ro = aim - rd * uSphere.w * 2.0;
	} else {
		ro = uLightA[ lamp ].xyz + wobble * uLightD[ lamp ].x;
		rd = normalize( aim - ro );
		reach = distance( aim, ro );
		power = uLightC[ lamp ].rgb * spotProfile( lamp, rd ) * max( - dot( rd, axis ), 0.0 ) / ( reach * reach );
	}

	float tn = - 1e6, tf = 1e6; vec3 N = - rd;
	for ( int i = 0; i < uPlaneCount; i ++ ) {
		float d = dot( uPlanes[ i ].xyz, rd ), h = uPlanes[ i ].w - dot( uPlanes[ i ].xyz, ro );
		if ( abs( d ) < 1e-6 ) { if ( h < 0.0 ) return; continue; }
		if ( d < 0.0 ) { if ( h / d > tn ) { tn = h / d; N = uPlanes[ i ].xyz; } } else tf = min( tf, h / d );
	}
	if ( tn >= tf ) return;
	vec3 P = ro + rd * tn;
	RayHit hit;
	if ( traceBvh( P + N * 0.004, - rd, sun ? 1.0e3 : max( tn - 0.12, 0.01 ), true, hit ) ) return;

	/* Cauchy: n − n(550 nm) ∝ 1/λ², scaled so uDispersion is the red-to-green and green-to-blue step */
	float um = lambda * 0.001;
	float n = uIor + uDispersion * ( 1.0 / ( um * um ) - 3.306 ) / 1.267;
	float xi = random( id * 7U + 5U );
	float R = fresnelDielectric( saturate( - dot( rd, N ) ), 1.0 / n );
	if ( xi < R ) { rd = reflect( rd, N ); P += N * 0.003; }
	else {
		xi = ( xi - R ) / ( 1.0 - R );
		rd = refract( rd, N, 1.0 / n );
		P -= N * 1e-4;
		for ( int k = 0; k < 6; k ++ ) {
			vec3 e;
			P += rd * exitConvex( P, rd, e );
			float r = fresnelDielectric( saturate( dot( rd, e ) ), n );
			if ( xi >= r ) { rd = normalize( refract( rd, - e, n ) ); P += e * 0.003; break; }
			if ( k == 5 ) return;
			xi /= max( r, 1e-4 );
			rd = reflect( rd, - e );
			P -= e * 1e-4;
		}
	}
	if ( ! traceBvh( P, rd, 60.0, false, hit ) || hit.back ) return;
	vec3 q;
	gl_Position = toMap( P + rd * hit.t, q );
	vEnergy = vec4( power * spectrum( lambda ) * uPhotonFlux, q.z );
}`;

const GLASS_FRAGMENT = /* glsl */`
precision highp float;
in vec4 vEnergy;
out vec4 outColor;
void main() {
	vec2 p = gl_PointCoord * 2.0 - 1.0;
	float w = max( 1.0 - dot( p, p ), 0.0 );
	if ( w <= 0.0 || vEnergy.a <= 0.0 ) discard;
	outColor = vec4( vEnergy.rgb * w, vEnergy.a );
}`;

const WATER_VERTEX = MAP + BVH + SHADOWS + RIPPLES + /* glsl */`
in vec3 position;
uniform mat4 uWaterMatrix;
uniform float uTime, uGain;
out vec3 vMapped;                   // source position on the water (m), depth in the map
out float vPower;
out vec3 vHit;
void main() {
	gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
	vMapped = vec3( 0.0 ); vPower = 0.0; vHit = vec3( 0.0 );
	vec3 P = ( uWaterMatrix * vec4( position, 1.0 ) ).xyz;
	float lost;
	vec3 N = waterNormal( P.xz, uTime, 0.0, lost );
	float c = dot( N, uSunDir );
	if ( c <= 0.0 ) return;
	vec3 rd = reflect( - uSunDir, N );
	RayHit hit;
	if ( ! traceBvh( P + vec3( 0.0, 0.004, 0.0 ), rd, 40.0, false, hit ) || hit.back ) return;
	vec3 Q = P + rd * hit.t, q;
	gl_Position = toMap( Q, q );
	vMapped = vec3( P.xz, q.z );
	vHit = Q;
	vPower = ( 0.02 + 0.98 * pow5( 1.0 - c ) ) * uGain * step( 0.5, sunTap( P + vec3( 0.0, 0.01, 0.0 ) ) );
}`;

const WATER_FRAGMENT = /* glsl */`
precision highp float;
in vec3 vMapped, vHit;
in float vPower;
out vec4 outColor;
uniform vec3 uSunColor, uSunDir;
uniform float uTexelArea;
void main() {
	/* sunlit area that feeds this texel ÷ area of the texel = concentration */
	vec2 a = dFdx( vMapped.xy ), b = dFdy( vMapped.xy );
	float gather = abs( a.x * b.y - a.y * b.x ) * uSunDir.y / uTexelArea;
	/* discard triangles torn apart by a depth edge between two different walls */
	if ( length( dFdx( vHit ) ) + length( dFdy( vHit ) ) > 0.35 ) discard;
	outColor = vec4( uSunColor * vPower * min( gather, 40.0 ), vMapped.z );
}`;

const COMBINE = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tGlass, tWater, tPrevious;
uniform float uBlend;
void main() {
	ivec2 p = ivec2( gl_FragCoord.xy );
	vec4 g = texelFetch( tGlass, p, 0 ), w = vec4( 0.0 );
	for ( int y = - 1; y <= 1; y ++ ) for ( int x = - 1; x <= 1; x ++ ) {
		vec4 s = texelFetch( tWater, clamp( p + ivec2( x, y ), ivec2( 0 ), textureSize( tWater, 0 ) - 1 ), 0 );
		w.rgb += s.rgb / 9.0;
		w.a = max( w.a, s.a );
	}
	vec4 now = vec4( g.rgb + w.rgb, luma( g.rgb ) > luma( w.rgb ) ? g.a : max( w.a, g.a ) );
	vec4 old = texelFetch( tPrevious, p, 0 );
	outColor = vec4( mix( old.rgb, now.rgb, uBlend ), uBlend > 0.99 ? now.a : max( now.a, old.a ) );
}`;

export class Caustics {

	constructor( shared, { size = 2048, photons = 65536 } = {} ) {

		this.size = size;
		this.photons = photons;
		this.shared = shared;
		this.glass = [];
		this.water = [];
		const options = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
		this.rawGlass = createTarget( size, size, options );
		this.rawWater = createTarget( size, size, options );
		this.result = new PingPong( () => createTarget( size, size ) );
		this.uniforms = uniforms( { tCaustics: null, uCausticMatrix: new THREE.Matrix4(), uCausticInfo: new THREE.Vector4( 0, 1, 0, 0 ), uPond: [ new THREE.Vector4(), new THREE.Vector4() ], uPondLevel: new THREE.Vector2() } );
		this.uniforms.tCaustics.value = this.result.read.texture;
		this.combine = new FullscreenPass( 'caustics-resolve', COMBINE, uniforms( { tGlass: this.rawGlass.texture, tWater: this.rawWater.texture, tPrevious: null, uBlend: 1 } ) );
		this.camera = new THREE.OrthographicCamera( - 1, 1, 1, - 1, 0, 1 );
		this.frames = 0;
		this.seed = 0;

	}

	_blending( material ) {

		return Object.assign( material, {
			blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation,
			blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor, blendEquationAlpha: THREE.MaxEquation,
			depthTest: false, depthWrite: false, transparent: true, side: THREE.DoubleSide
		} );

	}

	addGlass( glass ) {

		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute( 'position', new THREE.BufferAttribute( new Float32Array( this.photons * 3 ), 3 ) );
		const material = this._blending( new THREE.RawShaderMaterial( {
			name: 'caustic-photons', glslVersion: THREE.GLSL3, vertexShader: GLASS_VERTEX, fragmentShader: GLASS_FRAGMENT,
			uniforms: {
				...this.shared, ...this.uniforms, uPlanes: glass.uniforms.uPlanes, uPlaneCount: glass.uniforms.uPlaneCount, uIor: glass.uniforms.uIor, uDispersion: glass.uniforms.uDispersion,
				...uniforms( { uSphere: new THREE.Vector4(), uPhotonFlux: 1, uPointSize: 3, uPhotons: this.photons, uSeed: 0, uLamp: - 1 } )
			}
		} ) );
		const points = new THREE.Points( geometry, material );
		points.frustumCulled = false;
		const scene = new THREE.Scene();
		scene.add( points );
		this.glass.push( { glass, scene, material, geometry } );

	}

	addWater( water ) {

		water.mesh.geometry.computeBoundingBox();
		const box = water.mesh.geometry.boundingBox, size = box.getSize( new THREE.Vector3() );
		const flatZ = size.z < 1e-6;
		const w = size.x, h = flatZ ? size.y : size.z, long = Math.max( w, h );
		const geometry = new THREE.PlaneGeometry( w, h, Math.max( 8, Math.round( 300 * w / long ) ), Math.max( 8, Math.round( 300 * h / long ) ) );
		if ( ! flatZ ) geometry.rotateX( - Math.PI / 2 );
		const c = box.getCenter( new THREE.Vector3() );
		geometry.translate( c.x, c.y, c.z );
		const material = this._blending( new THREE.RawShaderMaterial( {
			name: 'caustic-water', glslVersion: THREE.GLSL3, vertexShader: WATER_VERTEX, fragmentShader: WATER_FRAGMENT,
			uniforms: { ...this.shared, ...this.uniforms, ...water.ripple, ...uniforms( { uWaterMatrix: water.mesh.matrixWorld, uGain: 1, uTexelArea: 1 } ) }
		} ) );
		const mesh = new THREE.Mesh( geometry, material );
		mesh.frustumCulled = false;
		const scene = new THREE.Scene();
		scene.add( mesh );
		this.water.push( { water, scene, material, geometry } );

	}

	/** Forgets every emitter. */
	clear() {

		for ( const { material, geometry } of [ ...this.glass, ...this.water ] ) { material.dispose(); geometry.dispose(); }
		this.glass = [];
		this.water = [];
		this.invalidate();

	}

	get active() {

		return this.glass.length + this.water.length > 0;

	}

	invalidate() {

		this.frames = 0;

	}

	/**
	 * @param {THREE.Box3} bounds     Region that can receive caustics.
	 * @param {THREE.Vector3} sun     Direction towards the sun, or null when it is off.
	 * @param {number[]} lamps        Indices of spotlights in the light list.
	 */
	render( renderer, bounds, sun, lamps, strength ) {

		const info = this.uniforms.uCausticInfo.value;
		const water = sun ? this.water : [], emitters = [ ...( sun ? [ - 1 ] : [] ), ...lamps ];
		const busy = strength > 0 && ( water.length > 0 || this.glass.length > 0 && emitters.length > 0 );
		info.w = busy ? strength : 0;
		if ( ! busy || this.frames > 240 && ! water.length ) return;

		// Look along the sun while it is high; a grazing or absent sun gets a fixed, steeper axis.
		const axis = sun && sun.y > 0.38 ? sun : new THREE.Vector3( 0.42, 0.80, 0.43 ).normalize();
		const { size: coverage, toMap } = fitOrtho( bounds, axis ), texel = coverage / this.size;
		info.set( axis.x, axis.y, axis.z, strength );
		this.uniforms.uCausticMatrix.value.copy( toMap );

		renderer.setRenderTarget( this.rawGlass );
		renderer.clear( true, false, false );

		for ( const { glass, scene, material } of this.glass ) for ( const lamp of emitters ) {

			const u = material.uniforms, s = glass.sphere, size = 3;
			u.uSphere.value.set( s.center.x, s.center.y, s.center.z, s.radius );
			// Energy per photon ÷ splat area; the paraboloid kernel integrates to π/8 · size².
			u.uPhotonFlux.value = ( 2 * s.radius ) ** 2 / this.photons / ( texel * texel * size * size * Math.PI / 8 );
			u.uPointSize.value = size;
			u.uSeed.value = this.seed ++ % 4000;
			u.uLamp.value = lamp;
			renderer.render( scene, this.camera );

		}

		// The two largest sheets of water, for the shader that keeps their shimmer moving.
		this.uniforms.uPond.value.forEach( ( pond, i ) => {

			if ( ! water[ i ] ) return pond.set( 0, 0, 0, 0 );
			const box = new THREE.Box3().setFromObject( water[ i ].water.mesh ), centre = box.getCenter( new THREE.Vector3() ), size = box.getSize( new THREE.Vector3() );
			pond.set( centre.x, centre.z, size.x / 2, size.z / 2 );
			this.uniforms.uPondLevel.value.setComponent( i, centre.y );

		} );

		renderer.setRenderTarget( this.rawWater );
		renderer.clear( true, false, false );
		for ( const { scene, material } of water ) {

			material.uniforms.uTexelArea.value = texel * texel;
			renderer.render( scene, this.camera );

		}

		const c = this.combine.uniforms;
		c.tPrevious.value = this.result.read.texture;
		// Photons through glass need averaging, the light net of water does not: it is exact in every frame.
		c.uBlend.value = water.length ? Math.max( 1 / ( this.frames + 1 ), this.glass.length ? 0.2 : 1 ) : 1 / ( this.frames + 1 );
		this.combine.render( renderer, this.result.write );
		this.result.swap();
		this.uniforms.tCaustics.value = this.result.read.texture;
		this.frames ++;

	}

	dispose() {

		this.clear();
		this.rawGlass.dispose();
		this.rawWater.dispose();
		this.result.dispose();
		this.combine.dispose();

	}

}
