import * as THREE from 'three';
import { FullscreenPass, uniforms } from '../core/Pass.js';
import { COMMON } from '../shaders/common.glsl.js';
import { kelvinToRGB, tintToRGB } from '../core/color.js';

/**
 * Lens and film: exposure, bloom, vignette, white balance, tint, shadow crush, AgX tone mapping with
 * a print look, split toning, grain, dither, sRGB.
 *
 * The curve is the same AgX transform as `THREE.AgXToneMapping` (Rec.2020 inset, 16.5-stop log
 * encoding, 6th-order sigmoid). Contrast and saturation are applied as an ASC-CDL look *inside* the
 * AgX display space, which is why highlights roll off like film instead of clipping or greying out.
 */
const FRAGMENT = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tColor, tBloom, tExposure;
uniform float uEV, uBloom, uVignette, uDarkness, uContrast, uSaturation, uSplit, uGrain, uAspect;
uniform vec3 uBalance, uTint, uHighlight, uShadow;
uniform int uFrame;

const mat3 TO_2020 = mat3( vec3( 0.6274, 0.0691, 0.0164 ), vec3( 0.3293, 0.9195, 0.0880 ), vec3( 0.0433, 0.0113, 0.8956 ) );
const mat3 FROM_2020 = mat3( vec3( 1.6605, - 0.1246, - 0.0182 ), vec3( - 0.5876, 1.1329, - 0.1006 ), vec3( - 0.0728, - 0.0083, 1.1187 ) );
const mat3 INSET = mat3( vec3( 0.856627153315983, 0.137318972929847, 0.11189821299995 ), vec3( 0.0951212405381588, 0.761241990602591, 0.0767994186031903 ), vec3( 0.0482516061458583, 0.101439036467562, 0.811302368396859 ) );
const mat3 OUTSET = mat3( vec3( 1.1271005818144368, - 0.1413297634984383, - 0.14132976349843826 ), vec3( - 0.11060664309660323, 1.157823702216272, - 0.11060664309660294 ), vec3( - 0.016493938717834573, - 0.016493938717834257, 1.2519364065950405 ) );

vec3 agxCurve( vec3 x ) {
	vec3 x2 = x * x, x4 = x2 * x2;
	return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

/* Contrast half per channel, half on luminance, so one paint keeps one hue from shade to sun. AgX
   bleaches bright colours harder than a camera does; saturation rises with luminance to give that back. */
vec3 agxLook( vec3 c ) {
	c = max( c, 0.0 );
	float l = max( luma( c ), 1e-5 );
	c = mix( pow( c, vec3( uContrast ) ), c * pow( l, uContrast - 1.0 ), 0.45 );
	l = luma( c );
	return l + uSaturation * mix( 1.0, 2.1, smoothstep( 0.25, 0.85, l ) ) * ( c - l );
}

vec3 agx( vec3 c ) {
	c = INSET * ( TO_2020 * c );
	c = saturate( ( log2( max( c, 1e-10 ) ) + 12.47393 ) / ( 4.026069 + 12.47393 ) );
	c = OUTSET * agxLook( agxCurve( c ) );
	return saturate( FROM_2020 * pow( max( c, 0.0 ), vec3( 2.2 ) ) );
}

vec3 toSRGB( vec3 c ) {
	return mix( c * 12.92, 1.055 * pow( max( c, 1e-5 ), vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}

void main() {
	vec3 c = textureLod( tColor, vUv, 0.0 ).rgb * exp2( uEV - texelFetch( tExposure, ivec2( 0 ), 0 ).r );
	c += textureLod( tBloom, vUv, 0.0 ).rgb * uBloom;

	/* natural cos⁴ falloff of a real lens, scaled by the control */
	vec2 q = ( vUv - 0.5 ) * vec2( uAspect, 1.0 );
	float r2 = dot( q, q ) * 1.25;
	c *= mix( 1.0, 1.0 / sq( 1.0 + r2 ), uVignette );

	c *= uBalance * uTint;

	/* shadow floor: light below the toe falls quadratically towards black */
	float l = max( luma( c ), 1e-7 );
	float toe = uDarkness * 0.06;
	c *= l / ( l + toe ) * ( 1.0 + toe );

	/* split toning, luminance preserving */
	float w = l / ( l + 0.18 );
	c *= mix( vec3( 1.0 ), mix( uShadow, uHighlight, smoothstep( 0.15, 0.85, w ) ), uSplit );

	c = agx( c );

	/* silver-halide grain: strongest in the mid-tones, absent in black and white */
	float g = hash12( gl_FragCoord.xy + float( uFrame % 97 ) * 17.13 ) + hash12( gl_FragCoord.yx * 1.31 + float( uFrame % 89 ) * 9.7 ) - 1.0;
	vec3 s = toSRGB( c );
	float y = luma( s );
	s += g * uGrain * 0.11 * sqrt( max( y * ( 1.0 - y ), 0.0 ) );

	s += ( hash12( gl_FragCoord.xy * 0.73 + float( uFrame % 61 ) ) - 0.5 ) / 255.0;
	outColor = vec4( s, 1.0 );
}`;

export class FilmPass {

	constructor() {

		this.uniforms = uniforms( {
			tColor: null, tBloom: null, tExposure: null, uEV: 0, uBloom: 0.05, uVignette: 0.3, uDarkness: 0, uContrast: 1, uSaturation: 1,
			uSplit: 0, uGrain: 0.2, uAspect: 1.6, uBalance: new THREE.Color( 1, 1, 1 ), uTint: new THREE.Color( 1, 1, 1 ),
			uHighlight: new THREE.Color( 1, 1, 1 ), uShadow: new THREE.Color( 1, 1, 1 ), uFrame: 0
		} );
		this.pass = new FullscreenPass( 'film', FRAGMENT, this.uniforms );

	}

	configure( { exposure, color, bloom, lens } ) {

		const u = this.uniforms;
		u.uEV.value = exposure.ev;
		u.uDarkness.value = exposure.darkness;
		// 1.0 on the public control is a normal photographic print; bare AgX is deliberately flat.
		u.uContrast.value = 1.22 * exposure.contrast;
		u.uSaturation.value = exposure.saturation;
		u.uBalance.value.copy( kelvinToRGB( color.warmth ) );
		const shift = color.whiteBalanceShift * 0.22;
		u.uBalance.value.r *= 1 + shift * 0.5;
		u.uBalance.value.g *= 1 - shift * 0.5;
		u.uBalance.value.b *= 1 + shift * 0.5;
		u.uTint.value.copy( tintToRGB( color.tint, color.tintStrength ) );
		u.uHighlight.value.copy( tintToRGB( color.highlightTint ) );
		u.uShadow.value.copy( tintToRGB( color.shadowTint ) );
		u.uSplit.value = color.splitToning;
		u.uBloom.value = bloom.enabled ? bloom.strength : 0;
		u.uVignette.value = lens.vignette;
		u.uGrain.value = lens.grain;

	}

	render( renderer, target = null ) {

		this.pass.render( renderer, target );

	}

	dispose() {

		this.pass.dispose();

	}

}
