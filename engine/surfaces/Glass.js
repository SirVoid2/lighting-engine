import * as THREE from 'three';
import { uniforms } from '../core/Pass.js';
import { FORWARD_LAYER } from '../core/GBuffer.js';
import { COMMON, VIEW, NOISE } from '../shaders/common.glsl.js';
import { SKY } from '../shaders/sky.glsl.js';
import { SHADOWS, SPOT_SHADOWS } from '../shaders/shadows.glsl.js';
import { BVH, PROBES, LIGHTS, HIT_RADIANCE } from '../shaders/tracing.glsl.js';
import { WORLD_RADIANCE } from '../reflections/SSRPass.js';

export const MAX_PLANES = 32;

/** Analytic light paths inside a convex solid described by its face planes. */
export const CONVEX = /* glsl */`
uniform vec4 uPlanes[ ${ MAX_PLANES } ];      // world-space outward normal, offset
uniform int uPlaneCount;

/* Unpolarised dielectric reflectance; eta = n₁ / n₂. Returns 1 on total internal reflection. */
float fresnelDielectric( float cosI, float eta ) {
	float s2 = eta * eta * ( 1.0 - cosI * cosI );
	if ( s2 >= 1.0 ) return 1.0;
	float cosT = sqrt( 1.0 - s2 );
	float rs = ( eta * cosI - cosT ) / ( eta * cosI + cosT ), rp = ( cosI - eta * cosT ) / ( cosI + eta * cosT );
	return 0.5 * ( rs * rs + rp * rp );
}

float exitConvex( vec3 ro, vec3 rd, out vec3 n ) {
	float best = 1e6;
	n = rd;
	for ( int i = 0; i < uPlaneCount; i ++ ) {
		float d = dot( uPlanes[ i ].xyz, rd );
		if ( d < 1e-5 ) continue;
		float t = ( uPlanes[ i ].w - dot( uPlanes[ i ].xyz, ro ) ) / d;
		if ( t < best ) { best = t; n = uPlanes[ i ].xyz; }
	}
	return max( best, 0.0 );
}
`;

const VERTEX = /* glsl */`
precision highp float;
in vec3 position, normal;
uniform mat4 modelMatrix, viewMatrix, projectionMatrix;
out vec3 vWorld, vNormal;
void main() {
	vec4 w = modelMatrix * vec4( position, 1.0 );
	vWorld = w.xyz;
	vNormal = mat3( modelMatrix ) * normal;
	gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAGMENT = COMMON + VIEW + NOISE + SKY + SHADOWS + SPOT_SHADOWS + BVH + PROBES + LIGHTS + HIT_RADIANCE + WORLD_RADIANCE + CONVEX + /* glsl */`
in vec3 vWorld, vNormal;
layout( location = 0 ) out vec4 outColor;
uniform sampler2D tScene, tLinear;
uniform float uIor, uDispersion, uReflection;
uniform vec3 uAbsorb;
uniform int uPaths, uBounces;       // uniforms, so that Direct3D does not unroll the ray tracer

vec3 gather( vec3 P, vec3 rd ) {
	float dist;
	vec3 L = worldRadiance( P, rd, 0.0, 1.0, dist );
	vec4 c = uViewProj * vec4( P + rd * min( dist, 500.0 ), 1.0 );
	vec2 uv = c.xy / c.w * 0.5 + 0.5;
	if ( c.w > 0.05 && all( greaterThan( uv, vec2( 0.002 ) ) ) && all( lessThan( uv, vec2( 0.998 ) ) ) ) {
		float z = textureLod( tLinear, uv, 0.0 ).r;
		if ( ( dist > 900.0 && z >= 1.0e5 ) || abs( z - c.w ) < 0.012 * c.w + 0.01 ) L = textureLod( tScene, uv, 0.0 ).rgb;
	}
	return min( L, vec3( 60.0 ) );
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	vec3 P = vWorld, V = normalize( uCamPos - P ), N = normalize( vNormal );
	float cosI = saturate( dot( N, V ) );
	float F = fresnelDielectric( cosI, 1.0 / uIor );

	/* mirror image of the sun on the outer faces */
	vec3 H = normalize( V + uSunDir ), L = vec3( 0.0 );
	float glint = pow( saturate( dot( N, H ) ), 24000.0 ) * 900.0;
	if ( glint > 0.01 && dot( N, uSunDir ) > 0.0 ) L += uSunColor * min( glint, 200.0 ) * F * sunTap( P + N * 0.02 );

	/* path 0 is the outer reflection; paths 1–3 carry red, green and blue through the solid.
	   Each primary bends by its own index of refraction: that is dispersion. */
	float pick = noise1( px, 70, uFrame );
	for ( int k = 0; k < uPaths; k ++ ) {
		vec3 ro = P + N * 0.0006, rd = reflect( - V, N ), carry = vec3( F * uReflection );
		if ( k > 0 ) {
			float channel = float( k ) - 2.0;
			float n = uIor + uDispersion * ( channel + noise1( px, 70 + k, uFrame ) - 0.5 );
			vec3 mask = vec3( k == 1 ? 1.0 : 0.0, k == 2 ? 1.0 : 0.0, k == 3 ? 1.0 : 0.0 );
			float xi = fract( pick + float( k ) * 0.618 );
			vec3 absorb = vec3( 1.0 ), e = N;
			rd = refract( - V, N, 1.0 / n );
			ro = P - N * 1e-4;
			for ( int bounce = 0; bounce < uBounces; bounce ++ ) {
				float t = exitConvex( ro, rd, e );
				ro += rd * t;
				absorb *= exp( - uAbsorb * t );
				float R = fresnelDielectric( saturate( dot( rd, e ) ), n );
				if ( xi >= R || bounce == uBounces - 1 ) {
					rd = R < 1.0 ? normalize( refract( rd, - e, n ) ) : rd;
					ro += e * 0.0006;
					break;
				}
				xi /= max( R, 1e-4 );
				rd = reflect( rd, - e );
				ro -= e * 1e-4;
			}
			carry = mask * absorb * ( 1.0 - F );
			/* looking through the glass straight at the sun */
			if ( dot( rd, uSunDir ) > 0.99999 ) L += carry * uSunColor * 400.0 * sunTap( ro + e * 0.02 );
		}
		L += gather( ro, rd ) * carry;
	}
	outColor = vec4( L, 0.0 );
}`;

/** Unique face planes of a geometry, or null when it is not a small convex solid. */
export function convexPlanes( geometry ) {

	const position = geometry.attributes.position, index = geometry.index, count = index ? index.count : position.count;
	const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), plane = new THREE.Plane(), planes = [];

	for ( let i = 0; i < count; i += 3 ) {

		a.fromBufferAttribute( position, index ? index.getX( i ) : i );
		b.fromBufferAttribute( position, index ? index.getX( i + 1 ) : i + 1 );
		c.fromBufferAttribute( position, index ? index.getX( i + 2 ) : i + 2 );
		if ( b.clone().sub( a ).cross( c.clone().sub( a ) ).lengthSq() < 1e-16 ) continue;
		plane.setFromCoplanarPoints( a, b, c );
		if ( ! planes.some( ( p ) => p.normal.dot( plane.normal ) > 0.9995 && Math.abs( p.constant - plane.constant ) < 1e-3 ) ) planes.push( plane.clone() );
		if ( planes.length > MAX_PLANES ) return null;

	}

	for ( let i = 0; i < position.count; i ++ ) if ( planes.some( ( p ) => p.distanceToPoint( a.fromBufferAttribute( position, i ) ) > 2e-3 ) ) return null;
	return planes;

}

/**
 * Solid clear glass on a convex mesh: real refraction, internal reflection, dispersion and
 * absorption, traced analytically and finished in the scene BVH.
 * Create it through `engine.addGlass( mesh, options )`.
 */
export class Glass {

	constructor( mesh, options, { scene, view, settings } ) {

		this.mesh = mesh;
		this.planes = convexPlanes( mesh.geometry );
		if ( ! this.planes ) throw new Error( `[lighting-engine] addGlass: the mesh must be convex with at most ${ MAX_PLANES } faces. Split it into convex pieces.` );
		this.uniforms = {
			...view, ...scene, ...settings,
			...uniforms( {
				uPlanes: Array.from( { length: MAX_PLANES }, () => new THREE.Vector4() ), uPlaneCount: this.planes.length,
				uIor: options.ior ?? 1.52, uDispersion: options.dispersion ?? 0.012,
				uAbsorb: new THREE.Vector3( ...( options.absorption ?? [ 1.6, 0.5, 0.9 ] ) ), uPaths: 4, uBounces: 7
			} )
		};
		this.previousMaterial = mesh.material;
		mesh.material = new THREE.RawShaderMaterial( {
			name: 'glass', glslVersion: THREE.GLSL3, vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms,
			depthTest: true, depthWrite: true, blending: THREE.NoBlending
		} );
		mesh.layers.set( FORWARD_LAYER );
		mesh.userData.gi = false;
		mesh.userData.engineSurface = 'glass';
		this.update();

	}

	/** World-space planes + bounding sphere; call after moving the mesh. */
	update() {

		this.mesh.updateWorldMatrix( true, false );
		const plane = new THREE.Plane(), normal = new THREE.Matrix3().getNormalMatrix( this.mesh.matrixWorld );
		this.planes.forEach( ( p, i ) => {

			plane.copy( p ).applyMatrix4( this.mesh.matrixWorld, normal );
			this.uniforms.uPlanes.value[ i ].set( plane.normal.x, plane.normal.y, plane.normal.z, - plane.constant );

		} );
		if ( ! this.mesh.geometry.boundingSphere ) this.mesh.geometry.computeBoundingSphere();
		this.sphere = this.mesh.geometry.boundingSphere.clone().applyMatrix4( this.mesh.matrixWorld );

	}

	dispose() {

		this.mesh.material.dispose();
		this.mesh.material = this.previousMaterial;
		this.mesh.layers.set( 0 );

	}

}
