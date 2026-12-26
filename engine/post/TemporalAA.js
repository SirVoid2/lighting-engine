import * as THREE from 'three';
import { FullscreenPass, PingPong, createTarget, uniforms } from '../core/Pass.js';
import { COMMON, VIEW } from '../shaders/common.glsl.js';

/**
 * Temporal supersampling.
 * Moving camera: reprojected history, clipped to the local colour distribution.
 * Still camera: a true progressive average (up to 256 jittered samples), i.e. film-like
 * anti-aliasing and noise-free penumbrae, reflections and fog.
 *
 * Averaging happens in exposed, highlight-compressed values. In raw light a window ten times brighter
 * than white would win every pixel its edge touches, and the edge would come out as stairs.
 */
const TONE = /* glsl */`
uniform sampler2D tExposure, tExposureBefore;
float gainNow, gainBefore;
void readGain() {
	gainNow = exp2( - texelFetch( tExposure, ivec2( 0 ), 0 ).r );
	gainBefore = exp2( - texelFetch( tExposureBefore, ivec2( 0 ), 0 ).r );
}
vec3 compress( vec3 c ) { c *= gainNow; return c / ( 1.0 + maxOf( c ) ); }
vec3 expand( vec3 c, float gain ) { return c / max( 1.0 - maxOf( c ), 1.0 / 4096.0 ) / gain; }
/* the iris moved since last frame: restate old values at the new exposure */
vec3 restate( vec3 c ) { return abs( gainNow - gainBefore ) < 1e-5 * gainNow ? c : compress( expand( c, gainBefore ) ); }
`;

const FRAGMENT = COMMON + VIEW + TONE + /* glsl */`
in vec2 vUv;
out vec4 outColor;                  // rgb compressed colour, a accumulated sample count
uniform sampler2D tColor, tHistory, tMotion, tLinear;
uniform float uStill, uReset, uMaxCount;
uniform vec2 uJitter;

vec4 historyCubic( vec2 uv ) {
	vec2 size = vec2( textureSize( tHistory, 0 ) );
	vec2 p = uv * size, c = floor( p - 0.5 ) + 0.5, f = p - c;
	vec2 w0 = f * ( - 0.5 + f * ( 1.0 - 0.5 * f ) ), w1 = 1.0 + f * f * ( - 2.5 + 1.5 * f );
	vec2 w2 = f * ( 0.5 + f * ( 2.0 - 1.5 * f ) ), w3 = f * f * ( - 0.5 + 0.5 * f );
	vec2 w12 = w1 + w2, t0 = ( c - 1.0 ) / size, t3 = ( c + 2.0 ) / size, t12 = ( c + w2 / w12 ) / size;
	vec4 s = textureLod( tHistory, vec2( t12.x, t0.y ), 0.0 ) * w12.x * w0.y
		+ textureLod( tHistory, vec2( t0.x, t12.y ), 0.0 ) * w0.x * w12.y
		+ textureLod( tHistory, t12, 0.0 ) * w12.x * w12.y
		+ textureLod( tHistory, vec2( t3.x, t12.y ), 0.0 ) * w3.x * w12.y
		+ textureLod( tHistory, vec2( t12.x, t3.y ), 0.0 ) * w12.x * w3.y;
	return max( s / ( w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y ), 0.0 );
}

void main() {
	readGain();
	ivec2 px = ivec2( gl_FragCoord.xy ), top = ivec2( uRes ) - 1;
	vec4 raw = sane( texelFetch( tColor, px, 0 ) );
	vec3 current = compress( raw.rgb );
	float reactive = raw.a;

	if ( uStill > 0.5 && reactive < 0.5 && uReset < 0.5 ) {
		vec4 past = texelFetch( tHistory, px, 0 );
		float n = min( past.a, uMaxCount );
		/* frame n counts n-fold: bounce light and reflections keep improving, so later frames are the better ones */
		outColor = vec4( mix( restate( past.rgb ), current, 2.0 / ( n + 2.0 ) ), n + 1.0 );
		return;
	}

	vec3 mean = vec3( 0.0 ), square = vec3( 0.0 );
	float nearest = 1e9; ivec2 at = px;
	for ( int y = - 1; y <= 1; y ++ ) for ( int x = - 1; x <= 1; x ++ ) {
		ivec2 q = clamp( px + ivec2( x, y ), ivec2( 0 ), top );
		vec3 c = compress( sane( texelFetch( tColor, q, 0 ) ).rgb );
		mean += c; square += c * c;
		float z = texelFetch( tLinear, q, 0 ).r;
		if ( z < nearest ) { nearest = z; at = q; }
	}
	mean /= 9.0;
	vec3 deviation = sqrt( max( square / 9.0 - mean * mean, 0.0 ) );

	vec2 prev;
	if ( nearest >= 1.0e5 ) {
		vec4 c = uPrevViewProj * vec4( uCamPos + viewRay( vUv ) * 1.0e4, 1.0 );
		prev = c.xy / c.w * 0.5 + 0.5 - uJitter;
	} else prev = vUv - texelFetch( tMotion, at, 0 ).xy;

	if ( uReset > 0.5 || any( lessThan( prev, vec2( 0.0 ) ) ) || any( greaterThan( prev, vec2( 1.0 ) ) ) ) { outColor = vec4( current, 1.0 ); return; }

	vec4 past = historyCubic( prev );
	past.rgb = restate( min( past.rgb, 0.9997 ) );
	vec3 reach = deviation * ( reactive > 0.5 ? 1.0 : 1.35 ) + 1e-4;
	vec3 d = past.rgb - mean, unit = abs( d ) / reach;
	float m = maxOf( unit );
	vec3 clipped = m > 1.0 ? mean + d / m : past.rgb;
	/* light thrown by moving water must stay a net and not become a fog: a short memory for it */
	float n = min( past.a, reactive >= 0.999 ? 10.0 : reactive >= 0.5 ? 5.0 : 14.0 );
	outColor = vec4( mix( clipped, current, 1.0 / ( n + 1.0 ) ), n + 1.0 );
}`;

const EXPAND = COMMON + TONE + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tResolved;
uniform float uSharpness;

void main() {
	readGain();
	ivec2 p = ivec2( gl_FragCoord.xy ), top = textureSize( tResolved, 0 ) - 1;
	vec3 e = texelFetch( tResolved, p, 0 ).rgb;
	/* contrast-adaptive sharpening restores the micro-contrast a pixel-wide filter removes */
	vec3 a = texelFetch( tResolved, clamp( p + ivec2( 0, 1 ), ivec2( 0 ), top ), 0 ).rgb, b = texelFetch( tResolved, clamp( p - ivec2( 0, 1 ), ivec2( 0 ), top ), 0 ).rgb;
	vec3 c = texelFetch( tResolved, clamp( p + ivec2( 1, 0 ), ivec2( 0 ), top ), 0 ).rgb, d = texelFetch( tResolved, clamp( p - ivec2( 1, 0 ), ivec2( 0 ), top ), 0 ).rgb;
	vec3 lo = min( e, min( min( a, b ), min( c, d ) ) ), hi = max( e, max( max( a, b ), max( c, d ) ) );
	vec3 w = sqrt( clamp( min( lo, 1.0 - hi ) / max( hi, 1e-4 ), 0.0, 1.0 ) ) * - 0.2 * uSharpness;
	vec3 s = clamp( ( e + ( a + b + c + d ) * w ) / ( 1.0 + 4.0 * w ), lo * 0.85, min( hi * 1.12, 0.9999 ) );
	outColor = vec4( expand( s, gainNow ), 1.0 );
}`;

export class TemporalAA {

	constructor( width, height, uniformsIn ) {

		this.history = new PingPong( () => createTarget( width, height, { type: THREE.FloatType } ) );
		this.output = createTarget( width, height );
		this.uniforms = uniforms( { tColor: null, tHistory: null, tExposure: null, tExposureBefore: null, uStill: 0, uReset: 1, uMaxCount: 255 } );
		this.resolve = new FullscreenPass( 'temporal-aa', FRAGMENT, { ...uniformsIn, ...this.uniforms } );
		this.expand = new FullscreenPass( 'sharpen', EXPAND, { tExposure: this.uniforms.tExposure, tExposureBefore: this.uniforms.tExposureBefore, ...uniforms( { tResolved: null, uSharpness: 0.3 } ) } );
		this.fresh = true;

	}

	/** @param {PingPong} exposure  The iris: this frame's reading and the one before it. */
	render( renderer, colorTexture, exposure, { still, sharpness } ) {

		const u = this.uniforms;
		u.tExposure.value = exposure.read.texture;
		u.tExposureBefore.value = exposure.write.texture;
		u.tColor.value = colorTexture;
		u.tHistory.value = this.history.read.texture;
		u.uStill.value = still ? 1 : 0;
		u.uReset.value = this.fresh ? 1 : 0;
		this.fresh = false;
		this.resolve.render( renderer, this.history.write );
		this.history.swap();
		this.expand.uniforms.tResolved.value = this.history.read.texture;
		this.expand.uniforms.uSharpness.value = sharpness;
		this.expand.render( renderer, this.output );
		return this.output.texture;

	}

	setSize( width, height ) {

		this.history.setSize( width, height );
		this.output.setSize( width, height );
		this.fresh = true;

	}

	dispose() {

		this.history.dispose();
		this.output.dispose();
		this.resolve.dispose();
		this.expand.dispose();

	}

}
