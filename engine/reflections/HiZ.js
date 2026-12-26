import * as THREE from 'three';
import { FullscreenPass, createTarget, uniforms } from '../core/Pass.js';
import { COMMON } from '../shaders/common.glsl.js';

/**
 * Hierarchical depth pyramid (nearest depth per tile). While building, levels alternate between two
 * atlases, so a level is always reduced from the other texture and no driver sees a feedback loop.
 * The even levels are then copied across: readers need one texture only.
 */

export const HIZ_LEVELS = 7;

/** Needs `uProj` and `tLinear`; level 0 is recovered from linear depth. */
export const HIZ = /* glsl */`
uniform sampler2D tHiz;
uniform ivec2 uHizOffset[ ${ HIZ_LEVELS + 1 } ];

float hizDepth( ivec2 p, int level ) {
	if ( level == 0 ) {
		float z = texelFetch( tLinear, p, 0 ).r;
		return z >= 1.0e5 ? 1.0 : ( uProj[ 3 ][ 2 ] / z - uProj[ 2 ][ 2 ] ) * 0.5 + 0.5;
	}
	return texelFetch( tHiz, p + uHizOffset[ level ], 0 ).r;
}
`;

const REDUCE = COMMON + /* glsl */`
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tSource;
uniform ivec2 uTarget, uSource, uSourceSize;       // atlas offsets of this level and of the one above
uniform int uCopy;
void main() {
	if ( uCopy == 1 ) { outColor = texelFetch( tSource, ivec2( gl_FragCoord.xy ), 0 ); return; }
	ivec2 p = ( ivec2( gl_FragCoord.xy ) - uTarget ) * 2, m = uSourceSize - 1;
	float a = texelFetch( tSource, uSource + min( p, m ), 0 ).r, b = texelFetch( tSource, uSource + min( p + ivec2( 1, 0 ), m ), 0 ).r;
	float c = texelFetch( tSource, uSource + min( p + ivec2( 0, 1 ), m ), 0 ).r, d = texelFetch( tSource, uSource + min( p + ivec2( 1, 1 ), m ), 0 ).r;
	outColor = vec4( min( min( a, b ), min( c, d ) ) );
}`;

export class HiZ {

	constructor( width, height, depth ) {

		const make = () => createTarget( 1, 1, { type: THREE.FloatType, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
		this.depth = depth;
		this.targets = [ make(), make() ];
		this.uniforms = uniforms( { tHiz: this.targets[ 0 ].texture, uHizOffset: new Int32Array( ( HIZ_LEVELS + 1 ) * 2 ) } );
		this.pass = new FullscreenPass( 'hiz', REDUCE, uniforms( { tSource: null, uTarget: new THREE.Vector2(), uSource: new THREE.Vector2(), uSourceSize: new THREE.Vector2(), uCopy: 0 } ) );
		this.setSize( width, height );

	}

	setSize( width, height ) {

		this.sizes = [ [ width, height ] ];
		for ( let i = 1; i <= HIZ_LEVELS; i ++ ) this.sizes.push( [ Math.ceil( this.sizes[ i - 1 ][ 0 ] / 2 ), Math.ceil( this.sizes[ i - 1 ][ 1 ] / 2 ) ] );
		const offsets = this.uniforms.uHizOffset.value;
		let y = 0;
		for ( let i = 1; i <= HIZ_LEVELS; i ++ ) {

			offsets.set( [ i === 1 ? 0 : this.sizes[ 1 ][ 0 ], i === 1 ? 0 : y ], i * 2 );
			if ( i > 1 ) y += this.sizes[ i ][ 1 ];

		}

		for ( const target of this.targets ) target.setSize( this.sizes[ 1 ][ 0 ] + this.sizes[ 2 ][ 0 ], Math.max( this.sizes[ 1 ][ 1 ], y ) );

	}

	_draw( renderer, level, target, source, copy ) {

		const u = this.pass.uniforms, o = this.uniforms.uHizOffset.value;
		target.viewport.set( o[ level * 2 ], o[ level * 2 + 1 ], this.sizes[ level ][ 0 ], this.sizes[ level ][ 1 ] );
		target.scissor.copy( target.viewport );
		target.scissorTest = true;
		u.tSource.value = source;
		u.uTarget.value.set( o[ level * 2 ], o[ level * 2 + 1 ] );
		u.uSource.value.set( level === 1 ? 0 : o[ level * 2 - 2 ], level === 1 ? 0 : o[ level * 2 - 1 ] );
		u.uSourceSize.value.set( this.sizes[ level - 1 ][ 0 ], this.sizes[ level - 1 ][ 1 ] );
		u.uCopy.value = copy;
		this.pass.render( renderer, target );

	}

	render( renderer ) {

		const [ odd, even ] = this.targets;
		for ( let i = 1; i <= HIZ_LEVELS; i ++ ) this._draw( renderer, i, i & 1 ? odd : even, i === 1 ? this.depth : ( i & 1 ? even : odd ).texture, 0 );
		for ( let i = 2; i <= HIZ_LEVELS; i += 2 ) this._draw( renderer, i, odd, even.texture, 1 );

	}

	dispose() {

		for ( const target of this.targets ) target.dispose();
		this.pass.dispose();

	}

}
