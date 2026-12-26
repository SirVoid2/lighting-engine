/**
 * Every setting of the engine, once.
 * Validation, the demo's inspector and the README's reference table are all generated from this
 * file, so documentation can never drift away from behaviour.
 *
 * `[ type, default, min, max, effect ]` — enumerations list their values instead of a range.
 */

const n = ( value, min, max, effect, step ) => ( { type: 'number', default: value, min, max, effect, step } );
const b = ( value, effect ) => ( { type: 'boolean', default: value, effect } );
const c = ( value, effect ) => ( { type: 'color', default: value, effect } );
const e = ( value, values, effect ) => ( { type: 'enum', default: value, values, effect } );

export const SCHEMA = {

	exposure: {
		ev: n( 0, - 4, 4, 'Exposure compensation in photographic stops. +1 doubles the light on the sensor, −1 halves it.', 0.05 ),
		auto: b( true, 'Camera iris: meters the frame and adapts. Off = fixed exposure from `manualEV`.' ),
		speed: n( 1.6, 0.05, 10, 'How fast the iris reacts, per second. 0.3 = sleepy eye, 5 = action camera.', 0.05 ),
		minEV: n( - 5, - 14, 14, 'Darkest scene the iris will fully compensate. **Raise it to keep dark scenes dark.**', 0.1 ),
		maxEV: n( 5, - 14, 14, 'Brightest scene the iris will fully compensate. Lower it to let bright scenes blow out.', 0.1 ),
		manualEV: n( 0, - 14, 14, 'Scene brightness mapped to middle grey while `auto` is off.', 0.1 ),
		darkness: n( 0.12, 0, 1, 'Shadow floor. 0 = shadows keep all detail, 1 = everything dim is crushed to pure black.', 0.01 ),
		contrast: n( 1, 0.5, 2, 'Filmic contrast inside the AgX curve. 0.8 = flat log look, 1.3 = hard slide film.', 0.01 ),
		saturation: n( 1, 0, 2, 'Colour intensity inside the AgX curve. 0 = black-and-white.', 0.01 )
	},

	color: {
		warmth: n( 5600, 1800, 9500, 'Global Kelvin warmth of the image: 1800 deep amber candlelight, 5600 neutral daylight, 9500 icy blue.', 50 ),
		tint: c( '#ffffff', 'Atmospheric tint multiplied over the whole image (brightness is preserved).' ),
		tintStrength: n( 0, 0, 1, 'Blend of `tint`.', 0.01 ),
		highlightTint: c( '#fff1df', 'Split-toning colour for highlights.' ),
		shadowTint: c( '#dfe9ff', 'Split-toning colour for shadows.' ),
		splitToning: n( 0, 0, 1, 'Strength of the highlight / shadow split-tone.', 0.01 ),
		whiteBalanceShift: n( 0, - 1, 1, 'White-balance shift at right angles to Kelvin: −1 green (fluorescent), +1 magenta.', 0.01 )
	},

	sun: {
		enabled: b( true, 'Direct sun (or moon) on or off. The sky keeps its own switch.' ),
		elevation: n( 48, - 10, 90, 'Degrees above the horizon. −10 night, 2 sunset, 90 zenith. Colour and sky follow physically.', 0.5 ),
		azimuth: n( 135, 0, 360, 'Compass direction of the sun. 0 = −Z, 90 = +X, 180 = +Z, 270 = −X.', 1 ),
		kelvin: n( 5778, 1800, 10000, 'Temperature of the source itself, before the atmosphere reddens it. 5778 = the real sun.', 50 ),
		intensity: n( 10, 0, 20, 'Strength above the atmosphere; 10 ≈ 128 000 lux, the real sun. Moonlight ≈ 0.02. Scales the sky too.', 0.01 )
	},

	sky: {
		enabled: b( true, 'Atmosphere, sky light and background.' ),
		intensity: n( 1, 0, 4, 'Sky brightness relative to its physical ratio with the sun.', 0.01 ),
		turbidity: n( 2, 0, 10, 'Haze in the air, by its textbook definition. 1 = perfectly clean, 2 = clear day, 4 = summer haze, 8 = smog. Reddens low sun, whitens the horizon, softens far mountains, strengthens the glow around sun and moon.', 0.1 ),
		rayleigh: n( 1, 0, 4, 'Molecular scattering. Higher = deeper blue noon, redder sunset.', 0.05 ),
		mieG: n( 0.8, 0, 0.95, 'Mie forward scattering. Higher = tighter, brighter halo around the sun.', 0.01 ),
		overcast: n( 0, 0, 1, 'Blend to a CIE overcast dome: a giant softbox, no direct sun at 1.', 0.01 ),
		stars: n( 0, 0, 1, 'Star field brightness.', 0.01 ),
		nightGlow: n( 0, 0, 0.05, 'Airglow and starlight: a tiny constant sky radiance so night is not a void.', 0.0005 ),
		groundColor: c( '#8c8375', 'Albedo of the endless ground below the horizon; bounces light upward.' ),
		diffuse: n( 1, 0, 4, 'Diffuse environment light: how strongly the sky lights surfaces.', 0.01 ),
		specular: n( 1, 0, 4, 'Reflected environment light: how strongly the sky shows in reflections.', 0.01 )
	},

	portals: {
		enabled: b( true, 'Importance-sample windows and skylights registered with `addPortal()`. Same brightness, far less noise.' )
	},

	lamps: {
		enabled: b( false, 'Every SpotLight and PointLight in the scene.' ),
		intensity: n( 1, 0, 8, 'Multiplier on their candela values.', 0.01 ),
		kelvin: n( 2700, 0, 10000, 'Colour temperature of all lamps. 0 = keep each light’s own colour.', 50 )
	},

	panels: {
		enabled: b( false, 'Every RectAreaLight that is not a sky portal: fluorescent panels, light boxes, screens.' ),
		intensity: n( 1, 0, 8, 'Multiplier on their radiance.', 0.01 ),
		kelvin: n( 4100, 0, 10000, 'Colour temperature of all panels. 0 = keep each light’s own colour.', 50 )
	},

	flashlight: {
		enabled: b( false, 'Camera-mounted torch with real PCSS shadows and a visible beam.' ),
		intensity: n( 1.6, 0, 20, 'Centre-beam intensity (1 = 10 000 cd).', 0.01 ),
		kelvin: n( 5200, 1800, 10000, 'Colour temperature of the torch.', 50 ),
		angle: n( 17, 4, 60, 'Half-angle of the beam in degrees.', 0.5 ),
		softness: n( 0.75, 0.01, 1, 'Edge falloff. 0 = hard disc, 1 = all shoulder.', 0.01 )
	},

	gi: {
		enabled: b( true, 'All indirect light. Off = only direct light, true vacuum black elsewhere.' ),
		ssgi: b( true, 'Screen-space ray-traced global illumination.' ),
		rays: n( 16, 4, 32, 'Hemisphere rays per pixel and frame. More = less noise while moving, same result at rest.', 1 ),
		maxDistance: n( 3, 0.2, 20, 'Reach of screen-space rays in metres; longer rays continue in world space.', 0.1 ),
		intensity: n( 1, 0, 2.5, 'Bounce strength. 0 = pitch-black unlit corners, 1 = physical, 2.5 = bright radiosity.', 0.01 ),
		saturation: n( 1, 0, 2, 'Colour-bleed saturation. 0 = grey bounce, 1 = physical, 2 = exaggerated.', 0.01 ),
		denoise: n( 0.8, 0, 1, 'Spatio-temporal denoise strength. Lower = crisper contact bounce, more grain in motion.', 0.01 ),
		worldRays: n( 2, 0, 8, 'World-space rays per pixel for everything off-screen. 0 = SSGI + sky only.', 1 ),
		offscreen: n( 1, 0, 3, 'Strength of off-screen bounce arriving from below: floor light on ceilings and arch undersides.', 0.01 ),
		offscreenTint: c( '#ffffff', 'Tint of that upward bounce.' ),
		probeSpacing: n( 0, 0, 5, 'Metres between radiosity probes. 0 = automatic. Applied on `rebuild()`.', 0.05 )
	},

	ao: {
		enabled: b( true, 'Ground-truth ambient occlusion on indirect diffuse light only.' ),
		radius: n( 0.3, 0.02, 3, 'World-space search radius in metres.', 0.01 ),
		intensity: n( 0.5, 0, 2, 'Depth of seams and creases, on top of the shadows that traced bounce light already casts.', 0.01 )
	},

	reflections: {
		ssr: b( true, 'Hierarchical screen-space reflections. Off = world-space tracing and sky only.' ),
		intensity: n( 1, 0, 2, 'Brightness of all indirect reflections.', 0.01 ),
		maxDistance: n( 30, 1, 200, 'How far screen-space rays travel, metres.', 1 ),
		roughnessCutoff: n( 0.72, 0, 1, 'Surfaces rougher than this use the radiosity cache instead of traced rays.', 0.01 ),
		planar: n( 1, 0, 1, 'Blend of true planar mirrors on water and `planar` materials.', 0.01 ),
		fresnel: n( 1, 0, 3, 'Grazing-angle boost. 1 = exact Schlick, higher = wetter, lacquered look.', 0.01 )
	},

	shadows: {
		enabled: b( true, 'PCSS. Off = fixed-width soft edge.' ),
		resolution: e( 4096, [ 1024, 2048, 4096 ], 'Sun shadow map size. Phones are held to 2048.' ),
		softness: n( 1, 0.02, 30, 'Penumbra growth. 1 = the real sun (0.53°), 8 = thin cloud, 25 = studio silk.', 0.05 ),
		darkness: n( 1, 0, 1, 'How much direct light a shadow removes. Leave at 1 for realism.', 0.01 )
	},

	volumetrics: {
		enabled: b( true, 'Ray-marched haze and god-rays.' ),
		density: n( 0.14, 0, 1, 'Air density. 0.1 = clean room, 0.35 = dusty barn, 0.7 = fog, 1 = smoke. Extinction σt = 0.3 · density².', 0.01 ),
		shafts: n( 1, 0, 6, 'Shaft intensity: brightness of directly lit air.', 0.01 ),
		tint: c( '#ffffff', 'Scatter tint.' ),
		heightFalloff: n( 0, 0, 1, 'Ground fog: density fades with height, per metre.', 0.01 ),
		maxDistance: n( 60, 2, 2000, 'March distance, metres.', 1 ),
		dust: b( true, 'Floating dust motes, lit one by one.' ),
		dustDensity: n( 0.35, 0, 1, 'Number of motes.', 0.01 )
	},

	bloom: {
		enabled: b( true, 'Lens bloom.' ),
		threshold: n( 1.3, 0.5, 10, 'Exposed luminance above which light starts to bloom.', 0.05 ),
		strength: n( 0.045, 0, 1, 'Amount of scattered light.', 0.005 )
	},

	lens: {
		vignette: n( 0.35, 0, 1, 'Natural cos⁴ corner falloff.', 0.01 ),
		grain: n( 0.22, 0, 1, 'Film grain, strongest in mid-tones.', 0.01 ),
		sharpness: n( 0.35, 0, 1, 'Contrast-adaptive sharpening after temporal supersampling.', 0.01 ),
		caustics: n( 1, 0, 3, 'Sun and spotlight focused by water and glass.', 0.01 ),
		aerial: n( 1, 0, 10, 'Aerial perspective: how quickly distant objects sink into sky colour.', 0.05 )
	},

	quality: {
		level: e( 'auto', [ 'auto', 'low', 'medium', 'high', 'ultra' ], 'Budget for rays, steps and buffers. `auto` picks a start from the GPU and follows the frame rate.' ),
		scale: n( 1, 0.25, 2, 'Internal resolution multiplier.', 0.05 )
	}

};

/** Flat list: `{ path: 'sun.elevation', group, key, …entry }`. */
export const PARAMETERS = Object.entries( SCHEMA ).flatMap( ( [ group, entries ] ) =>
	Object.entries( entries ).map( ( [ key, entry ] ) => ( { path: `${ group }.${ key }`, group, key, ...entry } ) ) );

/** A fresh plain object holding every default. */
export function defaults() {

	return Object.fromEntries( Object.entries( SCHEMA ).map( ( [ group, entries ] ) =>
		[ group, Object.fromEntries( Object.entries( entries ).map( ( [ key, entry ] ) => [ key, entry.default ] ) ) ] ) );

}

/** Coerces and clamps one value; throws on nonsense so mistakes surface where they are made. */
export function validate( path, value ) {

	const [ group, key ] = path.split( '.' ), entry = SCHEMA[ group ]?.[ key ];
	if ( ! entry ) throw new Error( `[lighting-engine] Unknown setting "${ path }". Known groups: ${ Object.keys( SCHEMA ).join( ', ' ) }.` );

	if ( entry.type === 'number' ) {

		const number = Number( value );
		if ( ! Number.isFinite( number ) ) throw new Error( `[lighting-engine] "${ path }" needs a number, got ${ value }.` );
		return Math.min( entry.max, Math.max( entry.min, number ) );

	}

	if ( entry.type === 'boolean' ) return Boolean( value );

	if ( entry.type === 'enum' ) {

		const match = entry.values.find( ( v ) => String( v ) === String( value ) );
		if ( match === undefined ) throw new Error( `[lighting-engine] "${ path }" must be one of ${ entry.values.join( ', ' ) }, got ${ value }.` );
		return match;

	}

	return typeof value === 'number' ? '#' + value.toString( 16 ).padStart( 6, '0' ) : String( value );

}
