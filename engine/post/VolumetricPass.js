import * as THREE from 'three';
import { FullscreenPass, PingPong, createMRT, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE } from '../shaders/common.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { PROBES, LIGHTS } from '../shaders/tracing.glsl.js';
import { PHASE } from '../shaders/haze.glsl.js';

/**
 * Volumetric light shafts.
 *
 * Every pixel marches through the air between lens and surface. Each step asks the sun's shadow map
 * whether it is lit, scatters light with a dual-lobe Henyey–Greenstein phase function
 * ( g₁ = 0.72 forward glare, g₂ = −0.25 soft back-scatter ) and attenuates by Beer–Lambert
 * extinction, T = exp( −σt · d ). Indirect light from the probe volume fills the shafts' shadows,
 * so haze in a room takes on the colour of the room.
 */

const MARCH = COMMON + VIEW + NOISE + SKY + SHADOWS + SPOT_SHADOWS + PROBES + LIGHTS + PHASE + /* glsl */`
precision highp sampler3D;
in vec2 vUv;
out vec4 outColor;              // rgb mean light scattered per unit of haze, a mean extinction (1/m)
uniform sampler2D tLinear;
uniform sampler3D uAirNoise;
uniform vec4 uAir;              // x extinction σt (1/m), y shaft gain, z height falloff (1/m), w march distance
uniform vec3 uAirTint;
uniform int uAirSteps;
uniform float uSkyDiffuse;

float airDensity( vec3 p ) {
	float n = textureLod( uAirNoise, p * 0.21 + vec3( uTime * 0.006, - uTime * 0.004, 0.0 ), 0.0 ).r * 0.65 + textureLod( uAirNoise, p * 0.63 - vec3( 0.0, uTime * 0.010, uTime * 0.005 ), 0.0 ).r * 0.35;
	return ( 0.55 + 0.9 * n ) * exp( - max( p.y, 0.0 ) * uAir.z );
}

vec3 ambient( vec3 p ) {
	vec4 a = sampleProbes( p, vec3( 0.0, 1.0, 0.0 ), vec3( 0.0, 1.0, 0.0 ) ), b = sampleProbes( p, vec3( 0.0, - 1.0, 0.0 ), vec3( 0.0, - 1.0, 0.0 ) );
	vec3 sky = 0.5 * ( skyIrradiance( vec3( 0.0, 1.0, 0.0 ) ) + skyIrradiance( vec3( 0.0, - 1.0, 0.0 ) ) ) * uSkyDiffuse;
	return mix( sky, 0.5 * ( a.rgb + b.rgb ), a.a ) * INV_PI;
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), full = px * 2;      // half-resolution texel q sits on full pixel 2q
	float z = texelFetch( tLinear, full, 0 ).r;
	vec3 rd = viewRay( ( vec2( full ) + 0.5 ) * uInvRes );
	float along = z / max( dot( rd, - vec3( uInvView[ 2 ].xyz ) ), 1e-3 );
	float far = min( along, uAir.w );
	float n = float( uAirSteps );
	float jitter = noise1( px, 60, uFrame );
	float sunPhase = dustPhase( dot( rd, uSunDir ) );
	vec3 L = vec3( 0.0 );
	float T = 1.0;
	vec3 fill = vec3( 0.0 );
	int stride = max( uAirSteps / 4, 1 );
	for ( int i = 0; i < uAirSteps; i ++ ) {
		float a = float( i ) / n, b = float( i + 1 ) / n;
		float t0 = far * a * ( 0.4 + 0.6 * a ), t1 = far * b * ( 0.4 + 0.6 * b );
		vec3 p = uCamPos + rd * mix( t0, t1, jitter );
		if ( i % stride == 0 ) fill = ambient( uCamPos + rd * mix( t0, far * min( b + 0.2, 1.0 ), 0.5 ) );
		float sigma = uAir.x * airDensity( p );
		vec3 J = uSunColor * sunTap( p ) * sunPhase * uAir.y + fill * 0.8;
		for ( int k = 0; k < uLightCount; k ++ ) {
			int type = int( uLightA[ k ].w );
			vec3 d = uLightA[ k ].xyz - p;
			float d2 = dot( d, d ) + 0.2;       // the first half metre of a beam is not a singularity
			vec3 l = normalize( d );
			if ( type == 0 ) {
				float s = spotProfile( k, - l );
				if ( s < 1e-3 ) continue;
				if ( uLightD[ k ].y >= 0.0 ) s *= spotTap( int( uLightD[ k ].y ), p );
				J += uLightC[ k ].rgb * s / d2 * dustPhase( dot( rd, l ) ) * uAir.y;
			} else if ( type == 1 ) J += uLightC[ k ].rgb / d2 * dustPhase( dot( rd, l ) ) * uAir.y;
		}
		float step = exp( - sigma * ( t1 - t0 ) );
		L += T * J * ( 1.0 - step ) * 0.96;
		T *= step;
	}
	/* Stored as properties of the air, not of this pixel's depth: they vary smoothly across
	   silhouettes, so the full-resolution pass can apply them at its own exact distance. */
	outColor = vec4( min( L * uAirTint / max( 1.0 - T, 1e-5 ), vec3( 200.0 ) ), - log( max( T, 1e-6 ) ) / max( far, 1e-3 ) );
}`;

const RESOLVE = COMMON + VIEW + /* glsl */`
in vec2 vUv;
layout( location = 0 ) out vec4 outAir;
layout( location = 1 ) out vec4 outMeta;       // x depth this haze lies in front of, y samples so far
uniform sampler2D tCurrent, tHistory, tMeta, tMotion, tLinear;
uniform float uLimit, uStill;
void main() {
	ivec2 px = ivec2( gl_FragCoord.xy ), size = textureSize( tCurrent, 0 );
	vec4 sum = vec4( 0.0 ), lo = vec4( 1e9 ), hi = vec4( - 1e9 );
	float total = 0.0;
	float z = min( texelFetch( tLinear, px * 2, 0 ).r, 6.0e4 );
	for ( int y = - 1; y <= 1; y ++ ) for ( int x = - 1; x <= 1; x ++ ) {
		ivec2 q = clamp( px + ivec2( x, y ), ivec2( 0 ), size - 1 );
		vec4 c = texelFetch( tCurrent, q, 0 );
		float zq = min( texelFetch( tLinear, q * 2, 0 ).r, 6.0e4 );
		float w = exp( - abs( zq - z ) / ( 0.12 * z + 0.05 ) );
		sum += c * w; total += w;
		lo = min( lo, c ); hi = max( hi, c );
	}
	vec4 current = sum / total, past = vec4( 0.0 );
	vec2 prev = uStill > 0.5 ? vUv : vUv - texelFetch( tMotion, px * 2, 0 ).xy;
	float n = 0.0;
	if ( all( lessThan( abs( prev - 0.5 ), vec2( 0.5 ) ) ) ) {
		vec4 m = texelFetch( tMeta, ivec2( prev * vec2( size ) ), 0 );
		past = textureLod( tHistory, prev, 0.0 );
		n = min( m.y, uLimit );
		if ( uStill < 0.5 ) past = clamp( past, lo, hi );
		else if ( n > 0.0 ) {
			/* On an outline, sub-pixel jitter shows now the wall, now the sky behind it. The haze in front of the two
			   differs so much that a mixture would edge the wall with a fringe: stay with the nearer one. */
			if ( z > m.x * 1.1 + 0.05 ) { outAir = past; outMeta = m; return; }
			if ( z < m.x * 0.9 - 0.05 ) n = 0.0;
		}
	}
	outAir = sane( mix( past, current, 1.0 / ( n + 1.0 ) ) );
	outMeta = vec4( z, n + 1.0, 0.0, 0.0 );
}`;

const APPLY = COMMON + VIEW + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tColor, tAirResult, tAirMeta, tLinear;
uniform vec4 uAir;
void main() {
	vec4 c = texelFetch( tColor, ivec2( gl_FragCoord.xy ), 0 );
	float z = texelFetch( tLinear, ivec2( gl_FragCoord.xy ), 0 ).r;
	ivec2 size = textureSize( tAirResult, 0 );
	/* the nine half-resolution samples around this pixel, those in front of the same surface first */
	vec2 g = floor( gl_FragCoord.xy ) * 0.5;
	ivec2 centre = ivec2( g + 0.5 );
	vec4 sum = vec4( 0.0 );
	float total = 0.0;
	for ( int y = - 1; y <= 1; y ++ ) for ( int x = - 1; x <= 1; x ++ ) {
		ivec2 q = clamp( centre + ivec2( x, y ), ivec2( 0 ), size - 1 );
		vec2 d = vec2( q ) - g;
		float w = exp( - 1.4 * dot( d, d ) ) * ( exp( - abs( texelFetch( tAirMeta, q, 0 ).r - min( z, 6.0e4 ) ) / ( 0.08 * z + 0.02 ) ) + 1e-6 );
		sum += texelFetch( tAirResult, q, 0 ) * w;
		total += w;
	}
	sum /= total;
	/* Beer–Lambert over this pixel's own path */
	float along = min( z * length( viewPosition( vUv, 1.0 ) ), uAir.w );
	float T = exp( - sum.a * along );
	outColor = vec4( c.rgb * T + sum.rgb * ( 1.0 - T ), c.a );
}`;

/** Tileable 32³ value noise: slow drifts of thicker and thinner air. */
function airNoise() {

	const n = 32, data = new Uint8Array( n * n * n );
	let seed = 77;
	const random = () => ( seed = ( seed * 1664525 + 1013904223 ) >>> 0 ) / 4294967296;
	const lattice = Float32Array.from( { length: 512 }, random );
	const at = ( x, y, z ) => lattice[ ( x & 7 ) + ( y & 7 ) * 8 + ( z & 7 ) * 64 ];
	const smooth = ( t ) => t * t * ( 3 - 2 * t ), mix = ( a, b, t ) => a + ( b - a ) * t;
	for ( let z = 0; z < n; z ++ ) for ( let y = 0; y < n; y ++ ) for ( let x = 0; x < n; x ++ ) {

		const X = x / 4, Y = y / 4, Z = z / 4, i = X | 0, j = Y | 0, k = Z | 0;
		const u = smooth( X - i ), v = smooth( Y - j ), w = smooth( Z - k );
		const c = ( dz ) => mix( mix( at( i, j, k + dz ), at( i + 1, j, k + dz ), u ), mix( at( i, j + 1, k + dz ), at( i + 1, j + 1, k + dz ), u ), v );
		data[ x + y * n + z * n * n ] = mix( c( 0 ), c( 1 ), w ) * 255;

	}

	const texture = new THREE.Data3DTexture( data, n, n, n );
	texture.format = THREE.RedFormat;
	texture.type = THREE.UnsignedByteType;
	texture.minFilter = texture.magFilter = THREE.LinearFilter;
	texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
	texture.unpackAlignment = 1;
	texture.needsUpdate = true;
	return texture;

}

export class VolumetricPass {

	constructor( width, height, uniformsIn ) {

		this.noise = airNoise();
		this.uniforms = uniforms( { uAir: new THREE.Vector4( 0.01, 1, 0, 40 ), uAirTint: new THREE.Color( 1, 1, 1 ), uAirSteps: 32, uAirNoise: this.noise } );
		this.raw = createTarget( width >> 1, height >> 1, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.history = new PingPong( () => createMRT( width >> 1, height >> 1, 2, { type: THREE.FloatType } ) );
		this.output = createTarget( width, height );
		this.march = new FullscreenPass( 'volumetric-march', MARCH, { ...uniformsIn, ...this.uniforms } );
		this.temporal = uniforms( { tCurrent: this.raw.texture, tHistory: null, tMeta: null, uLimit: 0, uStill: 0 } );
		this.resolve = new FullscreenPass( 'volumetric-temporal', RESOLVE, { ...uniformsIn, ...this.temporal } );
		this.apply = new FullscreenPass( 'volumetric-apply', APPLY, { ...uniformsIn, uAir: this.uniforms.uAir, ...uniforms( { tColor: null, tAirResult: null, tAirMeta: null } ) } );
		this.memory = 0;

	}

	/** The light changed: old haze counts for no more than three samples. */
	invalidate() {

		this.memory = Math.min( this.memory, 3 );

	}

	render( renderer, colorTexture, still ) {

		this.march.render( renderer, this.raw );
		const t = this.temporal;
		t.tHistory.value = this.history.read.textures[ 0 ];
		t.tMeta.value = this.history.read.textures[ 1 ];
		t.uLimit.value = this.memory;
		t.uStill.value = still ? 1 : 0;
		this.memory = still ? 180 : 9;
		this.resolve.render( renderer, this.history.write );
		this.history.swap();
		this.apply.uniforms.tColor.value = colorTexture;
		this.apply.uniforms.tAirResult.value = this.history.read.textures[ 0 ];
		this.apply.uniforms.tAirMeta.value = this.history.read.textures[ 1 ];
		this.apply.render( renderer, this.output );
		return this.output.texture;

	}

	setSize( width, height ) {

		this.raw.setSize( Math.max( 1, width >> 1 ), Math.max( 1, height >> 1 ) );
		this.history.setSize( width >> 1, height >> 1 );
		this.output.setSize( width, height );
		this.memory = 0;

	}

	dispose() {

		this.noise.dispose();
		this.raw.dispose();
		this.history.dispose();
		this.output.dispose();
		for ( const pass of [ this.march, this.resolve, this.apply ] ) pass.dispose();

	}

}
