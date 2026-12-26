import * as THREE from 'three';
import { FullscreenPass, createTarget, uniforms } from '../core/Pass.js';
import { COMMON } from '../shaders/common.glsl.js';
import { AIR, ATMOSPHERE, SKY, SKY_ROWS, aerosolDensity } from '../shaders/sky.glsl.js';
import { sunDirection, kelvinToRGB, luminance } from '../core/color.js';

/**
 * Physical sky. Bakes four small lookups whenever the sun or the air changes:
 *   transmittance → multiple scattering → sky view (Rayleigh | Mie) → spherical harmonics,
 * plus a THREE.PMREMGenerator environment for rough reflections and ordinary three materials.
 *
 * Radiometry: one engine unit = 10 000 lux (illuminance) or 10 000 cd/m² (luminance), so the noon
 * sun is ≈ 10 and the zenith sky ≈ 0.3. The sky is computed for the same sun that lights the scene,
 * therefore their ratio is always right.
 */

const MULTI_SCATTER = COMMON + ATMOSPHERE + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tTransmittance;
uniform int uSamples, uSteps;       // loop bounds are uniforms throughout: Direct3D would unroll constants

void main() {
	float cosSun = vUv.x * 2.0 - 1.0;
	vec3 sun = vec3( 0.0, cosSun, - sqrt( max( 1.0 - cosSun * cosSun, 0.0 ) ) );
	vec3 pos = vec3( 0.0, mix( R_GROUND + 1e-5, R_TOP - 1e-5, vUv.y ), 0.0 );
	vec3 sumL = vec3( 0.0 ), sumF = vec3( 0.0 );
	float N = float( uSamples );
	for ( int i = 0; i < uSamples; i ++ ) {
		float z = 1.0 - ( 2.0 * float( i ) + 1.0 ) / N, a = float( i ) * 2.399963;
		vec3 dir = vec3( cos( a ) * sqrt( 1.0 - z * z ), z, sin( a ) * sqrt( 1.0 - z * z ) );
		float ground = raySphere( pos, dir, R_GROUND ), top = raySphere( pos, dir, R_TOP );
		float far = ground > 0.0 ? ground : top;
		vec3 T = vec3( 1.0 ), L = vec3( 0.0 ), F = vec3( 0.0 );
		float t = 0.0;
		for ( int j = 0; j < uSteps; j ++ ) {
			float nt = far * ( float( j ) + 0.3 ) / float( uSteps ), dt = nt - t;
			t = nt;
			vec3 p = pos + dir * t, rs, ms, ext;
			medium( p, rs, ms, ext );
			vec3 st = exp( - dt * ext );
			vec3 s = rs + ms;
			F += T * ( s - s * st ) / ext;
			vec3 light = textureLod( tTransmittance, atmosphereUv( p, sun ), 0.0 ).rgb;
			vec3 inS = ( rs + ms ) * light / ( 4.0 * PI );
			L += T * ( inS - inS * st ) / ext;
			T *= st;
		}
		if ( ground > 0.0 ) {
			vec3 g = pos + dir * ground;
			L += T * 0.25 * INV_PI * max( dot( normalize( g ), sun ), 0.0 ) * textureLod( tTransmittance, atmosphereUv( g, sun ), 0.0 ).rgb;
		}
		sumL += L / N;
		sumF += F / N;
	}
	outColor = vec4( sumL / ( 1.0 - sumF ), 1.0 );
}`;

const TRANSMITTANCE = COMMON + ATMOSPHERE + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform int uSteps;
void main() {
	float cosSun = vUv.x * 2.0 - 1.0;
	vec3 dir = vec3( 0.0, cosSun, - sqrt( max( 1.0 - cosSun * cosSun, 0.0 ) ) );
	vec3 pos = vec3( 0.0, mix( R_GROUND, R_TOP, vUv.y ) + 1e-6, 0.0 );
	vec3 T = vec3( 1.0 );
	if ( raySphere( pos, dir, R_GROUND ) > 0.0 ) T = vec3( 0.0 );
	else {
		float far = raySphere( pos, dir, R_TOP ), t = 0.0;
		vec3 sum = vec3( 0.0 );
		for ( int i = 0; i < uSteps; i ++ ) {
			float nt = far * ( float( i ) + 0.3 ) / float( uSteps );
			vec3 rs, ms, ext;
			medium( pos + dir * nt, rs, ms, ext );
			sum += ext * ( nt - t );
			t = nt;
		}
		T = exp( - sum );
	}
	outColor = vec4( T, 1.0 );
}`;

const SKY_VIEW = COMMON + ATMOSPHERE + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tTransmittance, tMulti;
uniform vec3 uSunDir, uSourceColor, uGround, uNight;
uniform float uOvercast, uOvercastLevel;
uniform int uSteps;

void main() {
	bool wantMie = vUv.x > 0.5;
	float u = fract( vUv.x * 2.0 );
	float v = gl_FragCoord.y / ${ SKY_ROWS }.0 * 2.0 - 1.0;
	if ( v > 1.0 ) { outColor = vec4( 0.0 ); return; }
	float el = sign( v ) * v * v * 0.5 * PI, az = u * PI;
	vec3 sun = vec3( cos( asin( uSunDir.y ) ), uSunDir.y, 0.0 );
	vec3 dir = vec3( cos( el ) * cos( az ), sin( el ), cos( el ) * sin( az ) );
	vec3 pos = vec3( 0.0, R_GROUND + 0.0002, 0.0 );
	float ground = raySphere( pos, dir, R_GROUND ), top = raySphere( pos, dir, R_TOP );
	float far = ground > 0.0 ? ground : top;
	float c = dot( dir, sun );
	float pr = 3.0 / ( 16.0 * PI ) * ( 1.0 + c * c );
	vec3 T = vec3( 1.0 ), rayleigh = vec3( 0.0 ), mie = vec3( 0.0 );
	float t = 0.0;
	for ( int i = 0; i < uSteps; i ++ ) {
		float x = ( float( i ) + 0.5 ) / float( uSteps );
		float nt = far * x * x, dt = nt - t;
		t = nt;
		vec3 p = pos + dir * t, rs, ms, ext;
		medium( p, rs, ms, ext );
		vec3 st = exp( - dt * ext );
		vec2 uv = atmosphereUv( p, sun );
		vec3 light = textureLod( tTransmittance, uv, 0.0 ).rgb, multi = textureLod( tMulti, uv, 0.0 ).rgb;
		vec3 a = rs * ( pr * light + multi ) + ms * multi, b = ms * light;
		rayleigh += T * ( a - a * st ) / ext;
		mie += T * ( b - b * st ) / ext;
		T *= st;
	}
	if ( ground > 0.0 ) {
		vec2 uv = atmosphereUv( pos, sun );
		vec3 E = textureLod( tTransmittance, uv, 0.0 ).rgb * max( sun.y, 0.0 ) + textureLod( tMulti, uv, 0.0 ).rgb * PI * 1.6;
		rayleigh += T * uGround * INV_PI * E;
	}
	/* CIE overcast sky: three times brighter at the zenith than at the horizon */
	vec3 dull = uOvercastLevel * vec3( 0.955, 0.995, 1.075 ) * ( dir.y > 0.0 ? ( 1.0 + 2.0 * dir.y ) / 3.0 : 0.0 );
	if ( dir.y <= 0.0 ) dull = uOvercastLevel * uGround * mix( 1.0, 0.78, saturate( - dir.y * 3.0 ) );
	rayleigh = mix( rayleigh, dull, uOvercast ) * uSourceColor + uNight * ( dir.y > 0.0 ? 1.0 - 0.45 * dir.y : 0.35 );
	mie = mie * ( 1.0 - uOvercast ) * uSourceColor;
	outColor = vec4( min( wantMie ? mie : rayleigh, vec3( 6.0e4 ) ), 1.0 );
}`;

const PROJECT_SH = COMMON + SKY + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform int uSamples;
void main() {
	int band = int( gl_FragCoord.x );
	vec3 sum = vec3( 0.0 );
	for ( int i = 0; i < uSamples; i ++ ) {
		float y = 1.0 - ( 2.0 * float( i ) + 1.0 ) / float( uSamples ), a = float( i ) * 2.399963, r = sqrt( 1.0 - y * y );
		vec3 n = vec3( r * cos( a ), y, r * sin( a ) );
		float k = 0.282095;
		if ( band == 1 ) k = 0.488603 * n.y;
		else if ( band == 2 ) k = 0.488603 * n.z;
		else if ( band == 3 ) k = 0.488603 * n.x;
		else if ( band == 4 ) k = 1.092548 * n.x * n.y;
		else if ( band == 5 ) k = 1.092548 * n.y * n.z;
		else if ( band == 6 ) k = 0.315392 * ( 3.0 * n.z * n.z - 1.0 );
		else if ( band == 7 ) k = 1.092548 * n.x * n.z;
		else if ( band == 8 ) k = 0.546274 * ( n.x * n.x - n.y * n.y );
		sum += sampleSky( n ) * k;
	}
	outColor = vec4( sum * 4.0 * PI / float( uSamples ), 1.0 );
}`;

const PACK = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tRaw, tHarmonics;
void main() {
	ivec2 p = ivec2( gl_FragCoord.xy );
	outColor = p.y < ${ SKY_ROWS } ? texelFetch( tRaw, p, 0 ) : p.x < 9 ? texelFetch( tHarmonics, ivec2( p.x, 0 ), 0 ) : vec4( 0.0 );
}`;

const DOME_VERTEX = /* glsl */`
precision highp float;
in vec3 position;
uniform mat4 modelMatrix, viewMatrix, projectionMatrix;
out vec3 vDir;
void main() {
	vDir = position;
	gl_Position = projectionMatrix * viewMatrix * vec4( position, 1.0 );
}`;

const DOME_FRAGMENT = COMMON + SKY + /* glsl */`
in vec3 vDir;
out vec4 outColor;
void main() { outColor = vec4( min( sampleSky( normalize( vDir ) ), vec3( 60.0 ) ), 1.0 ); }`;

/* CPU twin of the transmittance integral: tints the direct sun without a GPU read-back. */
function transmittance( elevation, rayleigh, aerosol ) {

	const RG = 6.360, RT = 6.460, y0 = RG + 0.0002;
	const sin = Math.sin( elevation ), cos = Math.cos( elevation );
	const b = y0 * sin, far = - b + Math.sqrt( Math.max( b * b - ( y0 * y0 - RT * RT ), 0 ) );
	const sum = [ 0, 0, 0 ], steps = 96;

	for ( let i = 0; i < steps; i ++ ) {

		const a = i / steps, c = ( i + 1 ) / steps, t = far * ( ( a + c ) / 2 ) ** 2, dt = far * ( c * c - a * a );
		const x = cos * t, y = y0 + sin * t, km = ( Math.hypot( x, y ) - RG ) * 1000;
		if ( km < - 0.4 ) return [ 0, 0, 0 ];
		const clear = Math.exp( - Math.max( km, 0 ) / 8 ) * rayleigh, haze = Math.exp( - Math.max( km, 0 ) / 1.2 ) * aerosol, ozone = Math.max( 0, 1 - Math.abs( km - 25 ) / 15 );
		for ( let k = 0; k < 3; k ++ ) sum[ k ] += dt * ( AIR.rayleigh[ k ] * clear + AIR.aerosol[ k ] * haze + AIR.ozone[ k ] * ozone );

	}

	// The disc is half a degree wide: fade it as it crosses the horizon.
	const visible = THREE.MathUtils.smoothstep( THREE.MathUtils.radToDeg( elevation ), - 0.9, 0.35 );
	return sum.map( ( s ) => Math.exp( - s ) * visible );

}

export class Atmosphere {

	constructor() {

		this.sunDirection = new THREE.Vector3( 0, 1, 0 );
		this.sunColor = new THREE.Color();
		this.averageSky = new THREE.Color();
		this.environment = null;

		const lut = { type: THREE.HalfFloatType };
		this.tTransmittance = createTarget( 256, 64, lut );
		this.tMulti = createTarget( 32, 32, lut );
		this.tRaw = createTarget( 384, SKY_ROWS + 1, lut );
		this.tSky = createTarget( 384, SKY_ROWS + 1, lut );
		this.tSH = createTarget( 9, 1, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );

		const medium = uniforms( { uRayleigh: 1, uAerosol: 0 } );
		this.medium = medium;

		/** Shared by every shader that includes the SKY chunk. */
		this.uniforms = { uSkyLut: { value: this.tSky.texture }, uSunDir: { value: this.sunDirection }, uMieG: { value: 0.8 } };

		this.transmittance = new FullscreenPass( 'sky-transmittance', TRANSMITTANCE, { ...medium, uSteps: { value: 48 } } );
		this.multi = new FullscreenPass( 'sky-multiscatter', MULTI_SCATTER, { ...medium, tTransmittance: { value: this.tTransmittance.texture }, uSamples: { value: 64 }, uSteps: { value: 20 } } );
		this.view = new FullscreenPass( 'sky-view', SKY_VIEW, {
			...medium, uSunDir: this.uniforms.uSunDir,
			tTransmittance: { value: this.tTransmittance.texture }, tMulti: { value: this.tMulti.texture },
			...uniforms( { uSourceColor: new THREE.Color(), uGround: new THREE.Color(), uNight: new THREE.Color(), uOvercast: 0, uOvercastLevel: 0, uSteps: 48 } )
		} );
		this.sh = new FullscreenPass( 'sky-sh', PROJECT_SH, { ...this.uniforms, uSkyLut: { value: this.tRaw.texture }, uSamples: { value: 1024 } } );
		this.pack = new FullscreenPass( 'sky-pack', PACK, uniforms( { tRaw: this.tRaw.texture, tHarmonics: this.tSH.texture } ) );

		const dome = new THREE.Mesh( new THREE.SphereGeometry( 10, 48, 32 ), new THREE.RawShaderMaterial( {
			name: 'sky-dome', glslVersion: THREE.GLSL3, vertexShader: DOME_VERTEX, fragmentShader: DOME_FRAGMENT,
			uniforms: this.uniforms, side: THREE.BackSide, depthWrite: false
		} ) );
		this.domeScene = new THREE.Scene();
		this.domeScene.add( dome );

	}

	/** @param {object} config  The `sun` and `sky` groups of the engine configuration. */
	update( renderer, { sun, sky } ) {

		sunDirection( sun.elevation, sun.azimuth, this.sunDirection );
		const elevation = THREE.MathUtils.degToRad( sun.elevation );
		const aerosol = aerosolDensity( sky.turbidity ), T = transmittance( elevation, sky.rayleigh, aerosol );
		const source = kelvinToRGB( sun.kelvin, 5778 );
		const direct = sun.enabled ? sun.intensity * 1.28 * ( 1 - sky.overcast ) ** 2 : 0;
		this.sunColor.setRGB( source.r * T[ 0 ] * direct, source.g * T[ 1 ] * direct, source.b * T[ 2 ] * direct, THREE.LinearSRGBColorSpace );

		this.medium.uRayleigh.value = sky.rayleigh;
		this.medium.uAerosol.value = aerosol;
		this.uniforms.uMieG.value = sky.mieG;

		const u = this.view.uniforms, level = sky.enabled ? sky.intensity * sun.intensity * 1.28 : 0;
		u.uSourceColor.value.copy( source ).multiplyScalar( level );
		u.uGround.value.set( sky.groundColor );
		u.uOvercast.value = sky.overcast;
		// Diffuse horizontal illuminance of a bright overcast sky is ≈ 18 % of the sun it hides.
		u.uOvercastLevel.value = 0.18 * Math.max( Math.sin( elevation ), 0.04 ) * 9 / ( 7 * Math.PI );
		u.uNight.value.setRGB( 0.42, 0.62, 1.0, THREE.LinearSRGBColorSpace ).multiplyScalar( sky.enabled ? sky.nightGlow : 0 );

		this.transmittance.render( renderer, this.tTransmittance );
		this.multi.render( renderer, this.tMulti );
		this.view.render( renderer, this.tRaw );
		this.sh.render( renderer, this.tSH );
		this.pack.render( renderer, this.tSky );

		this._pmrem ??= new THREE.PMREMGenerator( renderer );
		const previous = this._environmentTarget;
		this._environmentTarget = this._pmrem.fromScene( this.domeScene, 0, 0.1, 50 );
		this.environment = this._environmentTarget.texture;
		previous?.dispose();

	}

	get sunLuminance() {

		return luminance( this.sunColor.r, this.sunColor.g, this.sunColor.b );

	}

	dispose() {

		for ( const target of [ this.tTransmittance, this.tMulti, this.tRaw, this.tSky, this.tSH, this._environmentTarget ] ) target?.dispose();
		for ( const pass of [ this.transmittance, this.multi, this.view, this.sh, this.pack ] ) pass.dispose();
		this._pmrem?.dispose();

	}

}
