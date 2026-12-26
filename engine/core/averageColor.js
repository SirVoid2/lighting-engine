import * as THREE from 'three';
import { FullscreenPass, createTarget, uniforms } from './Pass.js';
import { COMMON } from '../shaders/common.glsl.js';

/** Mean linear colour of any texture (image, canvas, data or render target), measured once on the GPU. */

const cache = new WeakMap();
let pass = null, target = null;

export function averageColor( renderer, texture ) {

	if ( cache.has( texture ) ) return cache.get( texture );
	if ( ! texture.image && ! texture.isRenderTargetTexture ) return new THREE.Color( 0.5, 0.5, 0.5 );

	pass ??= new FullscreenPass( 'average-colour', COMMON + /* glsl */`
		in vec2 vUv;
		out vec4 outColor;
		uniform sampler2D tMap;
		uniform int uGrid;
		void main() {
			vec3 sum = vec3( 0.0 );
			float size = float( textureSize( tMap, 0 ).x );
			float n = float( uGrid );
			for ( int y = 0; y < uGrid; y ++ ) for ( int x = 0; x < uGrid; x ++ ) sum += textureLod( tMap, ( vec2( x, y ) + 0.5 ) / n, max( log2( size / n ), 0.0 ) ).rgb;
			outColor = vec4( sum / ( n * n ), 1.0 );
		}`, uniforms( { tMap: null, uGrid: 24 } ) );
	target ??= createTarget( 1, 1, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );

	pass.uniforms.tMap.value = texture;
	pass.render( renderer, target );
	const data = new Float32Array( 4 );
	renderer.readRenderTargetPixels( target, 0, 0, 1, 1, data );
	const color = new THREE.Color().setRGB( data[ 0 ], data[ 1 ], data[ 2 ], THREE.LinearSRGBColorSpace );
	cache.set( texture, color );
	return color;

}
