import * as THREE from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { support, uniforms } from '../core/Pass.js';
import { kelvinToRGB } from '../core/color.js';
import { materialState, patchMaterial } from '../core/GBuffer.js';

/**
 * Collects ordinary three lights from the scene and turns them into physically based emitters:
 *   SpotLight      candela, PCSS from a 2 × 2 shadow atlas
 *   PointLight     candela, ray-traced soft shadow
 *   RectAreaLight  cd/m² ÷ 10 000, LTC shading, ray-traced soft shadow — or a sky portal
 *                  when `light.userData.portal === true`. Lit panels draw their own glowing face;
 *                  set `light.userData.visible = false` if you model the fixture yourself
 *   glowing meshes small meshes with an emissive or unlit material: see `collectGlow`
 *
 * Falloff is always I(d) = I₀ / (d² + ε); `distance` and `decay` are ignored on purpose.
 */

export const MAX_LIGHTS = 12;
export const MAX_SPOT_SHADOWS = 4;

const SPOT = 0, POINT = 1, RECT = 2;
const vectors = ( n ) => Array.from( { length: n }, () => new THREE.Vector4() );

export class LightRig {

	/** @param {number} atlas  Edge of the spotlight shadow atlas, shared by four lamps. */
	constructor( atlas = 4096 ) {

		this.atlas = atlas;
		this.camera = new THREE.PerspectiveCamera( 60, 1, 0.1, 40 );
		this.material = new THREE.MeshBasicMaterial( { colorWrite: false, side: THREE.DoubleSide } );
		this.quads = [];
		this.glow = [];
		this.rig = { lamp: null, panel: null };
		this.target = null;

		this.uniforms = uniforms( {
			uLightCount: 0,
			uLightA: vectors( MAX_LIGHTS ), uLightB: vectors( MAX_LIGHTS ), uLightC: vectors( MAX_LIGHTS ),
			uLightD: vectors( MAX_LIGHTS ), uLightE: vectors( MAX_LIGHTS ),
			uSunColor: new THREE.Color(),
			uSpotShadow: null,
			uSpotMatrix: Array.from( { length: MAX_SPOT_SHADOWS }, () => new THREE.Matrix4() ),
			uSpotInfo: vectors( MAX_SPOT_SHADOWS ),
			uLtc1: null, uLtc2: null,
			uPortalCount: 0,
			uPortalA: vectors( 4 ), uPortalU: vectors( 4 ), uPortalV: vectors( 4 )
		} );

		/** Camera-mounted torch, controlled by `config.flashlight`. */
		this.flashlight = new THREE.SpotLight( 0xffffff, 0, 0, 0.4, 0.5 );
		this.flashlight.name = 'engine-flashlight';
		this.flashlight.userData.flashlight = true;

	}

	_ltc() {

		if ( ! THREE.UniformsLib.LTC_FLOAT_1 ) RectAreaLightUniformsLib.init();
		const precision = support.floatLinear ? 'FLOAT' : 'HALF';
		this.uniforms.uLtc1.value = THREE.UniformsLib[ `LTC_${ precision }_1` ];
		this.uniforms.uLtc2.value = THREE.UniformsLib[ `LTC_${ precision }_2` ];

	}

	/**
	 * Lamp presets must work in any scene. When one asks for lamps or panels and there are none, a
	 * stand-in is hung near the viewer; it goes away as soon as the scene has a light of its own.
	 *
	 * @returns {boolean} true when the ray-tracing tree has to be rebuilt
	 */
	ensureRig( scene, camera, config ) {

		let lamps = 0, panels = 0;
		scene.traverse( ( o ) => {

			if ( o.userData.engineRig ) return;
			if ( o.isSpotLight || o.isPointLight ) lamps ++;
			else if ( o.isRectAreaLight && ! o.userData.portal ) panels ++;

		} );

		const forward = new THREE.Vector3(), right = new THREE.Vector3().setFromMatrixColumn( camera.matrixWorld, 0 ), eye = new THREE.Vector3().setFromMatrixPosition( camera.matrixWorld );
		camera.getWorldDirection( forward );
		const clear = ( direction, wish ) => {

			// Stay on this side of walls and ceilings.
			const hit = new THREE.Raycaster( eye, direction, 0.05, wish + 0.3 ).intersectObjects( scene.children, true ).find( ( h ) => h.object.isMesh );
			return hit ? Math.max( hit.distance - 0.3, 0 ) : wish;

		};

		const hang = ( key, needed, build ) => {

			if ( needed && ! this.rig[ key ] ) { scene.add( this.rig[ key ] = build() ); this.rig[ key ].updateMatrixWorld( true ); return true; }
			if ( ! needed && this.rig[ key ] ) { this.rig[ key ].removeFromParent(); this.rig[ key ] = null; return true; }
			return false;

		};

		const up = new THREE.Vector3( 0, 1, 0 );
		hang( 'lamp', config.lamps.enabled && ! lamps, () => {

			const light = new THREE.SpotLight( 0xffffff, 0.35, 0, 0.75, 1 );
			light.position.copy( eye ).addScaledVector( up, clear( up, 1.1 ) ).addScaledVector( right, clear( right, 1.5 ) );
			light.target.position.copy( eye ).addScaledVector( forward, 3.5 ).addScaledVector( up, - 0.7 ).sub( light.position );
			light.add( light.target );
			light.userData.engineRig = true;
			return light;

		} );

		return hang( 'panel', config.panels.enabled && ! panels, () => {

			const light = new THREE.RectAreaLight( 0xffffff, 0.36, 1.2, 1.2 );
			light.position.copy( eye ).addScaledVector( up, clear( up, 2.2 ) + 0.28 ).addScaledVector( forward.setY( 0 ).normalize(), clear( forward, 2.2 ) );
			light.rotation.x = - Math.PI / 2;
			light.userData.engineRig = true;
			return light;

		} );

	}

	/** A light you can look at: the glowing face of a RectAreaLight, drawn only while it is on. */
	_emitter( light, colour, power ) {

		let face = light.userData.face;

		if ( ! face ) {

			if ( light.userData.visible === false ) return;
			face = new THREE.Mesh( new THREE.PlaneGeometry( light.width, light.height ), new THREE.MeshBasicMaterial( { side: THREE.BackSide } ) );
			face.material.userData.lighting = { panel: true };
			patchMaterial( face.material );             // it appears between two scans of the scene and must be ready at once
			face.userData.gi = false;
			face.userData.castSunShadow = false;
			light.userData.face = face;
			light.add( face );

		}

		face.visible = power > 0;
		face.material.color.copy( colour );

	}

	/** Runs `draw` with the glowing faces out of sight: rays that look things up in a photograph of the room meet the panels themselves. */
	withoutFaces( draw ) {

		const lit = [ ...this.quads.map( ( q ) => q.light?.userData.face ), ...this.glow.map( ( g ) => g.mesh ) ].filter( ( face, i, all ) => face?.visible && all.indexOf( face ) === i );
		for ( const face of lit ) face.visible = false;
		draw();
		for ( const face of lit ) face.visible = true;

	}

	/** Rectangles that must exist in the BVH so rays can hit them. */
	collectQuads( scene ) {

		this.quads = [];
		scene.traverse( ( light ) => {

			if ( ! light.isRectAreaLight || light.userData.portal ) return;
			const m = light.matrixWorld;
			const u = new THREE.Vector3().setFromMatrixColumn( m, 0 ).normalize().multiplyScalar( light.width / 2 );
			const v = new THREE.Vector3().setFromMatrixColumn( m, 1 ).normalize().multiplyScalar( light.height / 2 );
			this.quads.push( { light, u, v, center: new THREE.Vector3().setFromMatrixPosition( m ) } );

		} );
		return this.quads;

	}

	/**
	 * Signs, screens, light strips, bulbs: rays shot at random would find anything so small and bright too seldom and
	 * leave blotches. So the strongest glowing meshes get an analytic stand-in, noise-free and with soft shadows: a
	 * rectangle on every open side of a flat or long one, a sphere for a compact one. They use the light slots your
	 * own lamps leave free; the rest keep glowing the ordinary way, through bounce light.
	 * `mesh.userData.light = false` leaves a mesh out.
	 *
	 * @param {THREE.Mesh[]} meshes                    What the BVH will contain.
	 * @param {THREE.Mesh[]} moving                    Meshes that have been seen to move. Their light moves along.
	 * @param {(material) => { emissive }} describe    Average surface of a material.
	 * @returns {Set<THREE.Material>} materials whose light now comes from here
	 */
	collectGlow( scene, meshes, moving, describe ) {

		for ( const { mesh } of this.glow ) { const state = materialState( mesh.material ); if ( state ) state.own.leSurface.value.z = 0; }
		this.glow = [];
		let slots = MAX_LIGHTS - 1, brightest = 0;                // one is kept for the flashlight
		scene.traverse( ( o ) => {

			if ( ! o.isSpotLight && ! o.isPointLight && ! ( o.isRectAreaLight && ! o.userData.portal ) ) return;
			slots --;
			brightest = Math.max( brightest, o.intensity * ( o.isRectAreaLight ? o.width * o.height : 1 ) );

		} );

		const groups = new Map();
		for ( const mesh of [ ...meshes, ...moving ] ) {

			const material = mesh.material;
			if ( Array.isArray( material ) || ! ( material.isMeshBasicMaterial || material.emissive ) ) continue;
			if ( ! groups.has( material ) ) groups.set( material, [] );
			groups.get( material )?.push( mesh );

		}

		const found = [], ray = new THREE.Raycaster(), taken = new Set();

		for ( const [ material, members ] of groups ) {

			const average = describe( material ).emissive, peak = Math.max( average.r, average.g, average.b );
			if ( peak <= 0 || members.length > slots ) continue;
			const now = ( out ) => material.isMeshBasicMaterial ? out.copy( material.color ) : out.copy( material.emissive ).multiplyScalar( material.emissiveIntensity ?? 1 );
			const base = now( new THREE.Color() ), map = new THREE.Color( base.r ? average.r / base.r : 1, base.g ? average.g / base.g : 1, base.b ? average.b / base.b : 1 );
			const parts = [];

			for ( const mesh of members ) {

				if ( mesh.userData.light === false || mesh.userData.giProxy || mesh.isInstancedMesh ) { parts.length = 0; break; }
				const travels = moving.includes( mesh ), one = this._shapeOf( mesh, travels ? [] : meshes, ray );
				// Something large is found by random rays easily; a sky dome is not a lamp.
				if ( ! one ) { parts.length = 0; break; }
				if ( travels ) {

					const home = mesh.matrixWorld.clone().invert();
					for ( const p of one ) p.local = [ p.center, ...( p.u ? [ p.u, p.v, p.normal ].map( ( d ) => d.clone().add( p.center ) ) : [] ) ].map( ( q ) => q.clone().applyMatrix4( home ) );

				}

				parts.push( ...one );

			}

			const power = peak * parts.reduce( ( sum, p ) => sum + p.area, 0 );
			if ( parts.length && power > 0.02 * brightest ) found.push( { material, parts, power, radiance: ( out ) => now( out ).multiply( map ) } );

		}

		for ( const { material, parts, radiance } of found.sort( ( a, b ) => b.power - a.power ) ) {

			if ( parts.length > slots || this.quads.length + parts.filter( ( p ) => p.u && ! p.local ).length > 16 ) continue;
			slots -= parts.length;
			for ( const part of parts ) {

				this.glow.push( { ...part, radiance } );
				if ( part.u && ! part.local ) this.quads.push( this.glow.at( - 1 ) );

			}

			taken.add( material );
			const state = materialState( material );
			if ( state ) state.own.leSurface.value.z = 1;

		}

		return taken;

	}

	/** Stand-ins for one glowing mesh, or null when it is too large to need any. */
	_shapeOf( mesh, meshes, ray ) {

		const geometry = mesh.geometry, m = mesh.matrixWorld;
		if ( ! geometry.boundingBox ) geometry.computeBoundingBox();
		const half = geometry.boundingBox.getSize( new THREE.Vector3() ).multiplyScalar( 0.5 );
		const center = geometry.boundingBox.getCenter( new THREE.Vector3() ).applyMatrix4( m );
		const sides = [ 0, 1, 2 ].map( ( k ) => {

			const direction = new THREE.Vector3().setFromMatrixColumn( m, k ), length = direction.length() * half.getComponent( k );
			return { direction: direction.normalize(), length };

		} ).sort( ( a, b ) => b.length - a.length );
		const [ a, b, c ] = sides;
		if ( a.length > 2.5 || a.length < 1e-3 ) return null;

		// How much of the glowing skin faces each way: letters of light fill only part of their rectangle.
		const position = geometry.attributes.position, index = geometry.index, count = Math.min( index ? index.count : position.count, 60000 );
		const p = [ 0, 1, 2 ].map( () => new THREE.Vector3() ), n = new THREE.Vector3(), e = new THREE.Vector3(), facing = [ b, c ].map( () => [ 0, 0 ] );
		let skin = 0;
		for ( let i = 0; i + 2 < count; i += 3 ) {

			for ( let k = 0; k < 3; k ++ ) p[ k ].fromBufferAttribute( position, index ? index.getX( i + k ) : i + k ).applyMatrix4( m );
			n.subVectors( p[ 1 ], p[ 0 ] ).cross( e.subVectors( p[ 2 ], p[ 0 ] ) ).multiplyScalar( 0.5 );
			skin += n.length();
			[ b, c ].forEach( ( side, k ) => { const x = n.dot( side.direction ); facing[ k ][ x > 0 ? 0 : 1 ] += Math.abs( x ); } );

		}

		if ( skin <= 0 ) return null;
		const long = a.length > 2.5 * b.length, flat = c.length < 0.35 * b.length;
		if ( ! long && ! flat ) return [ { mesh, center, radius: Math.cbrt( a.length * b.length * c.length ), area: skin / 4 } ];

		// Which sides look out into the open? A sign on a wall shines one way, a hanging one both.
		const wanted = flat ? [ [ c, b, 1 ] ] : [ [ c, b, 1 ], [ b, c, 0 ] ], open = [];
		for ( const [ out, width, k ] of wanted ) for ( const sign of [ 1, - 1 ] ) {

			const normal = out.direction.clone().multiplyScalar( sign ), start = center.clone().addScaledVector( normal, out.length + 0.004 ), area = facing[ k ][ sign > 0 ? 0 : 1 ] || facing[ k ][ sign > 0 ? 1 : 0 ] * ( mesh.material.side === THREE.DoubleSide ? 1 : 0 );
			ray.set( start, normal );
			ray.near = 0;
			ray.far = 3;
			const hit = ray.intersectObjects( meshes.filter( ( other ) => other !== mesh ), false )[ 0 ], room = hit ? hit.distance : 3;
			if ( area > 0 && room > Math.max( 0.3 * width.length, 0.02 ) ) open.push( { normal, start, width, area, room } );

		}

		open.sort( ( x, y ) => y.room - x.room );
		return open.slice( 0, 2 ).map( ( { normal, start, width, area } ) => {

			// The BVH and the shaders expect the light to leave along −u × v.
			const u = a.direction.clone().multiplyScalar( a.length ), v = width.direction.clone().multiplyScalar( Math.max( width.length, 1e-3 ) );
			if ( u.clone().cross( v ).dot( normal ) > 0 ) u.negate();
			return { mesh, center: start, u, v, normal, area, fill: area / ( 4 * a.length * Math.max( width.length, 1e-3 ) ) };

		} );

	}

	/** Refreshes uniforms and spot shadow maps. Returns a signature string that changes when any light does. */
	update( renderer, scene, camera, config, bvh ) {

		this._ltc();
		const u = this.uniforms;
		const lights = [];
		scene.traverseVisible( ( o ) => { if ( o.isSpotLight || o.isPointLight || o.isRectAreaLight ) lights.push( o ); } );
		this._aimFlashlight( camera, config.flashlight );
		if ( config.flashlight.enabled ) lights.unshift( this.flashlight );

		let count = 0, slots = 0, portals = 0;
		const position = new THREE.Vector3(), axis = new THREE.Vector3(), aim = new THREE.Vector3();
		const signature = [];
		this.spots = [];

		for ( const light of lights ) {

			position.setFromMatrixPosition( light.matrixWorld );

			if ( light.isRectAreaLight && light.userData.portal ) {

				if ( portals >= 4 || ! config.portals.enabled ) continue;
				const m = light.matrixWorld;
				u.uPortalA.value[ portals ].set( position.x, position.y, position.z, light.width * light.height );
				axis.setFromMatrixColumn( m, 0 ).normalize().multiplyScalar( light.width / 2 );
				u.uPortalU.value[ portals ].set( axis.x, axis.y, axis.z, 0 );
				axis.setFromMatrixColumn( m, 1 ).normalize().multiplyScalar( light.height / 2 );
				u.uPortalV.value[ portals ++ ].set( axis.x, axis.y, axis.z, 0 );
				continue;

			}

			const group = light.isRectAreaLight ? config.panels : light === this.flashlight ? config.flashlight : config.lamps;
			const power = group.enabled ? light.intensity * ( light === this.flashlight ? 1 : group.intensity ) : 0;
			const quad = light.isRectAreaLight ? this.quads.find( ( q ) => q.light === light ) : null;
			const kelvin = light === this.flashlight ? config.flashlight.kelvin : group.kelvin || light.userData.kelvin;
			const colour = kelvin ? kelvinToRGB( kelvin ) : light.color.clone();
			colour.multiplyScalar( power );

			if ( light.isRectAreaLight ) this._emitter( light, colour, power );

			if ( quad?.entry !== undefined ) bvh.setQuadRadiance( quad.entry, colour );
			if ( power <= 0 || count >= MAX_LIGHTS ) continue;

			const A = u.uLightA.value[ count ], B = u.uLightB.value[ count ], C = u.uLightC.value[ count ];
			const D = u.uLightD.value[ count ], E = u.uLightE.value[ count ];
			C.set( colour.r, colour.g, colour.b, 0 );

			if ( light.isSpotLight ) {

				if ( light === this.flashlight ) aim.copy( light.userData.aim );
				else aim.setFromMatrixPosition( light.target.matrixWorld ).sub( position ).normalize();
				const outer = light.angle, inner = outer * ( 1 - light.penumbra );
				A.set( position.x, position.y, position.z, SPOT );
				B.set( aim.x, aim.y, aim.z, Math.cos( outer ) );
				C.w = Math.min( Math.cos( inner ), Math.cos( outer ) + 1 - 1e-4 );
				if ( C.w <= B.w ) C.w = B.w + 1e-4;
				const shadowed = slots < MAX_SPOT_SHADOWS && light.userData.shadow !== false;
				const field = Math.min( outer + 0.38, 1.25 );
				D.set( light.userData.radius ?? 0.03, shadowed ? slots : - 1, light.userData.spill ?? 0.012, Math.cos( field ) );
				if ( shadowed ) this.spots.push( { slot: slots ++, position: position.clone(), aim: aim.clone(), angle: field, near: light.userData.near ?? 0.08, far: light.userData.far ?? 40 } );

			} else if ( light.isPointLight ) {

				A.set( position.x, position.y, position.z, POINT );
				D.set( light.userData.radius ?? 0.04, - 1, 0, 0 );

			} else {

				const m = light.matrixWorld;
				axis.setFromMatrixColumn( m, 2 ).normalize().negate();
				A.set( position.x, position.y, position.z, RECT );
				B.set( axis.x, axis.y, axis.z, light.width * light.height );
				axis.setFromMatrixColumn( m, 0 ).normalize().multiplyScalar( light.width / 2 );
				D.set( axis.x, axis.y, axis.z, 0 );
				axis.setFromMatrixColumn( m, 1 ).normalize().multiplyScalar( light.height / 2 );
				E.set( axis.x, axis.y, axis.z, 0 );

			}

			signature.push( A.x, A.y, A.z, B.x, B.y, B.z, B.w, C.x, C.y, C.z, D.x );
			count ++;

		}

		const colour = new THREE.Color();
		for ( const glow of this.glow ) {

			if ( glow.local ) {

				const [ center, u, v, normal ] = glow.local.map( ( q ) => q.clone().applyMatrix4( glow.mesh.matrixWorld ) );
				glow.center = center;
				if ( u ) Object.assign( glow, { u: u.sub( center ), v: v.sub( center ), normal: normal.sub( center ).normalize() } );

			}

			glow.radiance( colour );
			if ( ! glow.mesh.visible ) colour.setRGB( 0, 0, 0 );
			if ( glow.u ) { colour.multiplyScalar( glow.fill ); if ( glow.entry !== undefined ) bvh.setQuadRadiance( glow.entry, colour ); }
			else colour.multiplyScalar( glow.area );              // seen from anywhere, a convex body shows a quarter of its skin
			if ( colour.r + colour.g + colour.b <= 0 || count >= MAX_LIGHTS ) continue;

			const c = glow.center, A = u.uLightA.value[ count ];
			A.set( c.x, c.y, c.z, glow.u ? RECT : POINT );
			u.uLightC.value[ count ].set( colour.r, colour.g, colour.b, 0 );
			if ( glow.u ) {

				u.uLightB.value[ count ].set( glow.normal.x, glow.normal.y, glow.normal.z, 4 * glow.u.length() * glow.v.length() );
				u.uLightD.value[ count ].set( glow.u.x, glow.u.y, glow.u.z, 0 );
				u.uLightE.value[ count ].set( glow.v.x, glow.v.y, glow.v.z, glow.local ? 1 : 0 );       // 1: the probes know nothing of it

			} else u.uLightD.value[ count ].set( glow.radius, - 1, 0, 1 );       // the 1: this lamp has a body one can see in mirrors

			signature.push( ...( glow.local ? [] : [ c.x, c.y, c.z ] ), colour.r, colour.g, colour.b );
			count ++;

		}

		u.uLightCount.value = count;
		u.uPortalCount.value = portals;
		return signature.map( ( n ) => n.toFixed( 4 ) ).join();

	}

	_aimFlashlight( camera, settings ) {

		const light = this.flashlight, m = camera.matrixWorld;
		const right = new THREE.Vector3().setFromMatrixColumn( m, 0 ), up = new THREE.Vector3().setFromMatrixColumn( m, 1 ), back = new THREE.Vector3().setFromMatrixColumn( m, 2 );
		light.position.setFromMatrixPosition( m ).addScaledVector( right, 0.24 ).addScaledVector( up, - 0.2 );
		light.matrixWorld.makeTranslation( light.position.x, light.position.y, light.position.z );
		light.userData.aim = back.negate().addScaledVector( right, - 0.05 ).addScaledVector( up, 0.035 ).normalize();
		light.angle = THREE.MathUtils.degToRad( settings.angle );
		light.penumbra = settings.softness;
		light.intensity = settings.intensity;
		light.userData.radius = 0.012;
		light.userData.spill = 0.02;

	}

	/** `jitter` shifts every map by a fraction of a texel, see `SunShadow.render`. */
	renderShadows( renderer, scene, jitter = [ 0, 0 ] ) {

		if ( ! this.spots?.length ) return;

		if ( ! this.target ) {

			const size = this.atlas;
			const depth = new THREE.DepthTexture( size, size, THREE.FloatType );
			depth.minFilter = depth.magFilter = THREE.NearestFilter;
			this.target = new THREE.WebGLRenderTarget( size, size, { depthTexture: depth, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } );
			this.uniforms.uSpotShadow.value = depth;

		}

		const half = this.target.width / 2;
		const previous = scene.overrideMaterial, background = scene.background;
		scene.overrideMaterial = this.material;
		scene.background = null;
		const biasMatrix = this.camera;
		renderer.setRenderTarget( this.target );
		this.target.viewport.set( 0, 0, half * 2, half * 2 );
		this.target.scissorTest = false;
		renderer.setRenderTarget( this.target );
		renderer.clear( true, true, false );

		for ( const spot of this.spots ) {

			const camera = biasMatrix;
			camera.fov = THREE.MathUtils.radToDeg( spot.angle ) * 2 + 3;
			camera.near = spot.near;
			camera.far = spot.far;
			camera.position.copy( spot.position );
			camera.up.set( 0, Math.abs( spot.aim.y ) > 0.99 ? 0 : 1, Math.abs( spot.aim.y ) > 0.99 ? 1 : 0 );
			camera.lookAt( spot.position.clone().add( spot.aim ) );
			camera.updateProjectionMatrix();
			camera.projectionMatrix.elements[ 8 ] += jitter[ 0 ] * 2 / half;
			camera.projectionMatrix.elements[ 9 ] += jitter[ 1 ] * 2 / half;
			camera.updateMatrixWorld( true );

			const tan = Math.tan( THREE.MathUtils.degToRad( camera.fov / 2 ) );
			this.uniforms.uSpotMatrix.value[ spot.slot ].multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
			this.uniforms.uSpotInfo.value[ spot.slot ].set( spot.near, spot.far, tan, 2 * tan / half );

			this.target.viewport.set( ( spot.slot & 1 ) * half, ( spot.slot >> 1 ) * half, half, half );
			this.target.scissor.copy( this.target.viewport );
			this.target.scissorTest = true;
			renderer.setRenderTarget( this.target );
			renderer.render( scene, camera );

		}

		scene.overrideMaterial = previous;
		scene.background = background;

	}

	dispose() {

		this.target?.dispose();
		this.material.dispose();

	}

}
