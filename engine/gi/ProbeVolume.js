import * as THREE from 'three';
import { FullscreenPass, PingPong, createTarget, uniforms } from '../core/Pass.js';
import { COMMON } from '../shaders/common.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { BVH, PROBES, LIGHTS, HIT_RADIANCE } from '../shaders/tracing.glsl.js';

/**
 * Multi-bounce cavity radiosity.
 *
 * A grid of probes fires rays into the scene BVH. Each hit is lit by the sun, the lamps and the
 * probes' own previous result, so every update adds one more bounce until light has travelled
 * round every corner. Octahedral depth moments stop light leaking through walls (DDGI, Majercik 2019).
 */

const RAYS = /* glsl */`
uniform mat3 uRayRotation;
uniform int uRays;
vec3 probeRay( int i ) {
	float n = float( uRays ), y = 1.0 - ( 2.0 * float( i ) + 1.0 ) / n;
	float a = float( i ) * 2.399963229728653, r = sqrt( max( 0.0, 1.0 - y * y ) );
	return uRayRotation * vec3( r * cos( a ), y, r * sin( a ) );
}
`;

/* Probes must notice when they sit underground, so here even stand-ins have a back. */
const TRACE = COMMON + '#define SOLID_PROXIES\n' + SKY + SHADOWS + SPOT_SHADOWS + BVH + PROBES + LIGHTS + HIT_RADIANCE + RAYS + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform float uSkyDiffuse;
void main() {
	int ray = int( gl_FragCoord.x ), probe = int( gl_FragCoord.y );
	ivec3 c = ivec3( probe % uProbeDims.x, ( probe / uProbeDims.x ) % uProbeDims.y, probe / ( uProbeDims.x * uProbeDims.y ) );
	vec3 ro = uProbeOrigin + vec3( c ) * uProbeSpacing, rd = probeRay( ray );
	RayHit hit;
	bool found = traceBvh( ro, rd, 1.0e4, false, hit );
	if ( found && hit.back ) { outColor = vec4( 0.0, 0.0, 0.0, - hit.t ); return; }
	if ( hit.light >= 0 ) { outColor = vec4( uQuadRadiance[ hit.light ], hit.t ); return; }
	if ( ! found ) { outColor = vec4( min( sampleSky( rd, 0.65 * uMieG ) * uSkyDiffuse, vec3( 50.0 ) ), 1.0e4 ); return; }
	vec4 m = bvhMaterial( hit.mat, 0 ), e = bvhMaterial( hit.mat, 1 );
	outColor = vec4( hitRadiance( ro + rd * hit.t, hit.n, - rd, m.rgb, e.rgb ), hit.t );
}`;

const UPDATE = COMMON + RAYS + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tRays, tPrevious;
uniform ivec2 uProbeAtlas;
uniform int uProbeCount;
uniform float uBlend, uMaxDistance;

vec2 octWrap( vec2 p ) {
	if ( abs( p.x ) > 1.0 ) p = vec2( sign( p.x ) * ( 2.0 - abs( p.x ) ), - p.y );
	if ( abs( p.y ) > 1.0 ) p = vec2( - p.x, sign( p.y ) * ( 2.0 - abs( p.y ) ) );
	return p;
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), tile = px / SIZE, local = px - tile * SIZE;
	int probe = tile.y * uProbeAtlas.x + tile.x;
	if ( probe >= uProbeCount ) { outColor = vec4( 0.0 ); return; }
	vec3 dir = octDecode( octWrap( ( vec2( local ) - 0.5 ) / float( SIZE - 2 ) * 2.0 - 1.0 ) );
	vec3 sum = vec3( 0.0 );
	float total = 0.0, back = 0.0;
	for ( int i = 0; i < uRays; i ++ ) {
		vec4 r = texelFetch( tRays, ivec2( i, probe ), 0 );
		float c = max( dot( dir, probeRay( i ) ), 0.0 );
		#if SIZE == 8
			if ( r.a < 0.0 ) { back += 1.0; continue; }
			sum += r.rgb * c;
			total += c;
		#else
			c = pow( c, 40.0 );
			float d = min( abs( r.a ) * ( r.a < 0.0 ? 0.2 : 1.0 ), uMaxDistance );
			sum += vec3( d, d * d, 0.0 ) * c;
			total += c;
		#endif
	}
	vec4 previous = texelFetch( tPrevious, px, 0 );
	#if SIZE == 8
		vec4 current = vec4( sum * PI / max( total, 1e-4 ), step( back, float( uRays ) * 0.25 ) );
	#else
		vec4 current = total > 1e-5 ? vec4( sum / total, 1.0 ) : previous;
	#endif
	outColor = sane( mix( previous, current, uBlend ) );
}`;

export class ProbeVolume {

	/** @param {object} scene  Shared uniforms: sky, sun shadow, lights, BVH. */
	constructor( scene ) {

		this.sceneUniforms = scene;
		this.uniforms = uniforms( {
			uProbeIrradiance: null, uProbeDistance: null,
			uProbeOrigin: new THREE.Vector3(), uProbeSpacing: new THREE.Vector3( 1, 1, 1 ),
			uProbeDims: new THREE.Vector3( 1, 1, 1 ), uProbeAtlas: new THREE.Vector2( 1, 1 ), uProbeReady: 0
		} );
		this.rays = uniforms( { uRayRotation: new THREE.Matrix3(), uRays: 96 } );
		this.skyDiffuse = { value: 1 };
		this.frames = this.average = this.settling = 0;
		this.count = 0;

	}

	/** Fits the grid to `bounds`. `spacing = 0` chooses one automatically. */
	configure( bounds, spacing = 0, maxProbes = 1800 ) {

		this.disposeTargets();
		const size = bounds.getSize( new THREE.Vector3() );
		let step = spacing > 0 ? spacing : Math.max( 0.45, Math.cbrt( Math.max( size.x * size.y * size.z, 1 ) / 900 ) );
		const dims = new THREE.Vector3();
		const fit = () => dims.set( Math.max( 2, Math.ceil( size.x / step ) + 1 ), Math.max( 2, Math.ceil( size.y / step ) + 1 ), Math.max( 2, Math.ceil( size.z / step ) + 1 ) );
		fit();
		while ( dims.x * dims.y * dims.z > maxProbes ) { step *= 1.07; fit(); }

		const u = this.uniforms;
		u.uProbeDims.value.copy( dims );
		// Inset by a fraction of a cell so the outermost probes sit inside the enclosing walls.
		u.uProbeSpacing.value.set( size.x / ( dims.x - 0.5 ), size.y / ( dims.y - 0.5 ), size.z / ( dims.z - 0.5 ) );
		u.uProbeOrigin.value.copy( bounds.min ).addScaledVector( u.uProbeSpacing.value, 0.25 );
		this.count = dims.x * dims.y * dims.z;
		const columns = Math.min( 128, this.count ), rows = Math.ceil( this.count / columns );
		u.uProbeAtlas.value.set( columns, rows );

		const count = { value: this.count }, blend = { value: 1 }, reach = { value: u.uProbeSpacing.value.length() * 1.5 };
		const nearest = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
		this.tRays = createTarget( this.rays.uRays.value, this.count, { ...nearest, type: THREE.FloatType } );
		this.irradiance = new PingPong( () => createTarget( columns * 8, rows * 8 ) );
		this.distance = new PingPong( () => createTarget( columns * 16, rows * 16, { type: THREE.FloatType, format: THREE.RGFormat } ) );

		const update = ( size ) => new FullscreenPass( `probe-update-${ size }`, UPDATE, {
			...this.rays, tRays: { value: this.tRays.texture }, tPrevious: { value: null },
			uProbeAtlas: u.uProbeAtlas, uProbeCount: count, uBlend: blend, uMaxDistance: reach
		}, { defines: { SIZE: size } } );

		this.blend = blend;
		this.trace = new FullscreenPass( 'probe-trace', TRACE, { ...this.sceneUniforms, ...this.uniforms, ...this.rays, uSkyDiffuse: this.skyDiffuse } );
		this.updateIrradiance = update( 8 );
		this.updateDistance = update( 16 );
		this.frames = this.average = 0;
		this.settling = 14;
		u.uProbeReady.value = 0;
		this.cleared = false;

	}

	setRays( count ) {

		this.rays.uRays.value = count;
		this.tRays?.setSize( count, this.count );

	}

	/**
	 * Light changed. The old solution fades out exponentially: daylight is thousands of times
	 * brighter than a lamp, so even one per cent of it left in a running mean would drown the night.
	 */
	invalidate( updates = 22 ) {

		this.settling = Math.max( this.settling, updates );
		this.average = 0;

	}

	get converged() {

		return this.settling === 0 && this.average > 150;

	}

	update( renderer ) {

		if ( ! this.count || this.converged ) return;
		const u = this.uniforms;

		if ( ! this.cleared ) {

			for ( const pair of [ this.irradiance, this.distance ] ) for ( const target of pair.targets ) { renderer.setRenderTarget( target ); renderer.clear( true, false, false ); }
			this.cleared = true;
			this.distanceFrames = 0;

		}

		// Uniformly random rotation (Shoemake) keeps the ray set unbiased over time.
		const a = Math.random(), b = Math.random() * Math.PI * 2, c = Math.random() * Math.PI * 2;
		const q = new THREE.Quaternion( Math.sqrt( 1 - a ) * Math.sin( b ), Math.sqrt( 1 - a ) * Math.cos( b ), Math.sqrt( a ) * Math.sin( c ), Math.sqrt( a ) * Math.cos( c ) );
		this.rays.uRayRotation.value.setFromMatrix4( new THREE.Matrix4().makeRotationFromQuaternion( q ) );

		u.uProbeIrradiance.value = this.irradiance.read.texture;
		u.uProbeDistance.value = this.distance.read.texture;
		this.trace.render( renderer, this.tRays );

		if ( this.frames === 0 ) this.blend.value = 1;
		else if ( this.settling > 0 ) { this.blend.value = 0.3; if ( -- this.settling === 0 ) this.average = 4; }
		else this.blend.value = 1 / ( ++ this.average );
		this.updateIrradiance.uniforms.tPrevious.value = this.irradiance.read.texture;
		this.updateIrradiance.render( renderer, this.irradiance.write );
		this.irradiance.swap();

		if ( this.distanceFrames < 32 ) {

			this.blend.value = 1 / ( this.distanceFrames + 1 );
			this.updateDistance.uniforms.tPrevious.value = this.distance.read.texture;
			this.updateDistance.render( renderer, this.distance.write );
			this.distance.swap();
			this.distanceFrames ++;

		}

		u.uProbeIrradiance.value = this.irradiance.read.texture;
		u.uProbeDistance.value = this.distance.read.texture;
		u.uProbeReady.value = 1;
		this.frames ++;

	}

	disposeTargets() {

		this.tRays?.dispose();
		this.irradiance?.dispose();
		this.distance?.dispose();
		this.trace?.dispose();
		this.updateIrradiance?.dispose();
		this.updateDistance?.dispose();

	}

	dispose() {

		this.disposeTargets();

	}

}
