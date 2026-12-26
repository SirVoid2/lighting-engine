import { FullscreenPass, PingPong, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW, NOISE, GBUFFER } from '../shaders/common.glsl.js';
import { BRDF } from '../shaders/brdf.glsl.js';
import { SKY, STARS } from '../shaders/sky.glsl.js';
import { AERIAL } from '../shaders/haze.glsl.js';

/** Sky as seen by the camera: atmosphere, limb-darkened solar disc, halo and stars. */
const BACKGROUND = /* glsl */`
uniform vec3 uDiscColor;

vec3 background( vec3 dir ) {
	vec3 L = sampleSky( dir ) + aureole( dir ) + starlight( dir );
	float r = sqrt( max( 2.0 - 2.0 * dot( dir, uSunDir ), 0.0 ) ) / 0.00465;
	if ( r < 1.0 && dir.y > - 0.01 ) L += uDiscColor / 6.8e-5 * ( 1.0 - 0.6 * ( 1.0 - sqrt( 1.0 - r * r ) ) ) * 1.25 * ( 1.0 - smoothstep( 0.94, 1.0, r ) );
	return min( L, vec3( 2.0e3 ) );
}
`;

const FRAGMENT = COMMON + VIEW + NOISE + GBUFFER + BRDF + SKY + STARS + AERIAL + BACKGROUND + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tDirect, tSpecular, tGi, tGiMeta, tAo, tReflection, tMirror;
uniform ivec2 uGiStride;
uniform float uGiIntensity, uGiSaturation, uAoIntensity, uReflection, uFresnel, uPlanar;
uniform int uDebug;

vec3 gatherIndirect( ivec2 px, Surface s ) {
	if ( uGiStride.x == 1 ) return texelFetch( tGi, px, 0 ).rgb;
	vec2 grid = vec2( px ) / vec2( uGiStride );
	ivec2 base = ivec2( floor( grid ) ), top = textureSize( tGi, 0 ) - 1;
	vec2 f = grid - vec2( base );
	vec3 sum = vec3( 0.0 );
	float total = 0.0, bestW = - 1.0;
	vec3 best = vec3( 0.0 );
	for ( int i = 0; i < 4; i ++ ) {
		ivec2 o = ivec2( i & 1, i >> 1 ), q = min( base + o, top );
		vec4 m = texelFetch( tGiMeta, q, 0 );
		vec3 Q = ( uInvView * vec4( viewPosition( ( vec2( q * uGiStride ) + 0.5 ) * uInvRes, m.y ), 1.0 ) ).xyz;
		float g = exp( - abs( dot( Q - s.P, s.Ng ) ) / ( 0.004 * s.z + 0.002 ) ) * pow( saturate( dot( octDecode( m.zw ), s.N ) ), 8.0 );
		vec3 c = texelFetch( tGi, q, 0 ).rgb;
		if ( g > bestW ) { bestW = g; best = c; }
		float w = g * ( o.x == 1 ? f.x : 1.0 - f.x ) * ( o.y == 1 ? f.y : 1.0 - f.y );
		sum += c * w;
		total += w;
	}
	return total > 1e-3 ? sum / total : best;
}

/* Coloured multi-bounce occlusion (Jimenez 2016): bright materials re-fill their own crevices. */
vec3 multiBounce( float ao, vec3 rho ) {
	vec3 a = 2.0404 * rho - 0.3324, b = - 4.7951 * rho + 0.6417, c = 2.7552 * rho + 0.6903;
	return max( vec3( ao ), ( ( ao * a + b ) * ao + c ) * ao );
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	Surface s = readSurface( px, vUv );
	if ( s.z >= SKY_Z ) { outColor = vec4( background( viewRay( vUv ) ), 0.0 ); return; }

	float NoV = max( dot( s.N, s.V ), 1e-3 );
	vec3 E = gatherIndirect( px, s );
	E = max( mix( vec3( luma( E ) ), E, uGiSaturation ), 0.0 ) * uGiIntensity;
	float ao = mix( 1.0, texelFetch( tAo, px, 0 ).r, uAoIntensity );
	vec3 occlusion = multiBounce( saturate( ao ) * s.ao, s.diffuse );

	vec4 direct = texelFetch( tDirect, px, 0 );
	vec3 diffuse = direct.rgb + s.diffuse * INV_PI * E * occlusion;

	/* Fresnel boost only touches grazing angles, facing reflectance stays physical */
	vec3 F = environmentBRDF( s.f0, s.rough, NoV ) * ( 1.0 + ( uFresnel - 1.0 ) * pow5( 1.0 - NoV ) );
	vec3 incoming = texelFetch( tReflection, px, 0 ).rgb;
	if ( s.planar > 0.5 && uPlanar > 0.0 && s.rough < 0.14 ) {
		vec2 uv = vec2( 1.0 - vUv.x, vUv.y );
		vec3 bend = mat3( uView ) * ( s.N - s.Ng );
		uv += vec2( - bend.x, bend.y ) * 0.35;
		/* the image blurs with roughness, and with the distance between the surface and what it mirrors */
		float gap = saturate( 1.0 - distance( s.P, uCamPos ) / max( textureLod( tMirror, uv, 2.0 ).a, 1e-3 ) );
		float spread = 1.2 * sq( s.rough ) * gap * uRes.y * uProj[ 1 ][ 1 ] * 0.5;
		vec3 mirror = textureLod( tMirror, uv, log2( max( spread, 1.0 ) ) ).rgb;
		incoming = mix( incoming, mirror, uPlanar * ( 1.0 - smoothstep( 0.05, 0.14, s.rough ) ) );
	}
	float specularOcclusion = saturate( pow( NoV + ao * s.ao, exp2( - 16.0 * s.rough - 1.0 ) ) - 1.0 + ao * s.ao );
	vec3 highlight = texelFetch( tSpecular, px, 0 ).rgb;
	vec3 image = incoming * F * specularOcclusion * uReflection;
	vec3 L = min( diffuse + highlight + image + s.emissive, vec3( 2.0e3 ) );
	/* alpha notes how much of this pixel looks the same from everywhere: not its highlights and, on water or
	   polish, not the mirror image either. Reflections, which see it from elsewhere, take that part only.
	   0 is sky. Half a unit on top marks what keeps moving: transparent surfaces, and light thrown by water. */
	float everywhere = saturate( luma( diffuse + image * ( 1.0 - polish( s.rough ) ) + s.emissive * ( 1.0 - s.panel ) ) / max( luma( L ), 1e-8 ) );

	if ( s.z > 30.0 ) L = aerial( L, - s.V, distance( s.P, uCamPos ) );

	if ( uDebug == 1 ) L = direct.rgb + texelFetch( tSpecular, px, 0 ).rgb;
	else if ( uDebug == 2 ) L = E * INV_PI * occlusion;
	else if ( uDebug == 3 ) L = vec3( ao );
	else if ( uDebug == 4 ) L = incoming * F;
	else if ( uDebug == 5 ) L = s.N * 0.5 + 0.5;
	else if ( uDebug == 6 ) L = s.albedo;
	float moving = direct.a * luma( direct.rgb ) > 0.02 * luma( L ) ? 0.5 : 0.0;
	outColor = vec4( L, max( 0.49 * everywhere, 1e-6 ) + moving );
}`;

/** Assembles every light-transport term into one linear HDR image. */
export class CompositePass {

	constructor( width, height, uniformsIn ) {

		this.targets = new PingPong( () => createTarget( width, height ) );
		this.uniforms = uniforms( {
			tGi: null, tGiMeta: null, tReflection: null,
			uGiIntensity: 1, uGiSaturation: 1, uAoIntensity: 1, uReflection: 1, uFresnel: 1, uPlanar: 1, uDebug: 0
		} );
		this.pass = new FullscreenPass( 'composite', FRAGMENT, { ...uniformsIn, ...this.uniforms } );

	}

	/** This frame's opaque image. */
	get texture() {

		return this.targets.read.texture;

	}

	render( renderer ) {

		this.pass.render( renderer, this.targets.write );
		this.targets.swap();

	}

	setSize( width, height ) {

		this.targets.setSize( width, height );

	}

	dispose() {

		this.targets.dispose();
		this.pass.dispose();

	}

}
