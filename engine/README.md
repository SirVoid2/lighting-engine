# Engine and configuration manual

Everything the engine exports, every setting, every preset, and recipes for common moods. If you are an AI assistant: read [Recipes](#recipes) for the closest match first, then look settings up in [All settings](#all-settings). Names are exact; unknown names throw an error that lists the valid groups.

1. [How a frame is made](#how-a-frame-is-made)
2. [Units](#units)
3. [LightingEngine](#lightingengine)
4. [Other exports](#other-exports)
5. [Tagging meshes, materials and lights](#tagging-meshes-materials-and-lights)
6. [All settings](#all-settings)
7. [Presets](#presets)
8. [Recipes](#recipes)
9. [Extending the engine](#extending-the-engine)

## How a frame is made

| Step | Module | What it does |
|---|---|---|
| 1 | `sky/Atmosphere` | Only when sun or air changed: bakes transmittance, multiple scattering, sky and its spherical harmonics, then a `THREE.PMREMGenerator` environment that also becomes `scene.environment` |
| 2 | `lights/SunShadow`, `lights/LightRig` | Only when something changed: depth maps for the sun and up to four spots. During the first second of a still view they are redrawn with sub-texel offsets, which averages their stair-steps away |
| 3 | `gi/ProbeVolume` | 48 to 128 rays from every probe; each update adds one more bounce |
| 4 | `core/GBuffer` | Albedo, normal, roughness, metalness, emission, motion, linear depth and thickness, half-float |
| 5 | `lights/DirectLightPass` | Sun and lamps with PCSS, GGX specular, energy-preserving Oren-Nayar diffuse. In surfaces as smooth as still water (roughness below 0.05) they appear as true images: a round sun, not a streak. Light panels and small glowing meshes shade analytically, without noise. Spot beams carry the faint rings and streaks of real reflectors |
| 6 | `gi/SSGIPass` | 16 cosine-weighted rays per pixel through depth and thickness buffers. Metals pass on what they mirror |
| 7 | `gi/WorldTracePass` | Rays the screen could not answer: scene BVH, sky, portals, area-light shadows |
| 8 | `gi/GTAOPass` | Contact darkness, multiplied into indirect diffuse light only |
| 9 | `gi/Denoiser` | Temporal accumulation and edge-stopping blur; it blurs less where step 8 found a contact |
| 10 | `reflections/SSRPass` | GGX-jittered rays, hierarchical march, bisection; misses continue in the BVH, then the sky. Highlights and mirror images depend on where one stands: at each hit they are worked out for the ray, never copied from the camera's view |
| 11 | `lights/CompositePass` | Sums direct, bounce, reflection, emission, aerial perspective, sky |
| 12 | `surfaces/*` | Water, glass and any other transparent object, drawn on top. `Caustics` keeps tracing photons from the sun and the spots through them |
| 13 | `post/VolumetricPass` | Dual-lobe Henyey-Greenstein haze (g₁ 0.72, g₂ −0.25), Beer-Lambert extinction |
| 14 | `post/TemporalAA` | Reprojected anti-aliasing; an average of up to 256 samples while still, taken in exposed light so that even blown-out windows get smooth edges |
| 15 | `post/*` | Dust, iris, bloom, AgX film curve, grade, vignette, grain |

When nothing has changed for 220 frames, steps 3 to 11 stop. Water and dust keep moving at almost no cost.

## Units

One unit of light is **10 000 lux** (light arriving) or **10 000 cd/m²** (light leaving). One unit of length is one metre. Falloff is always I(d) = I₀ / (d² + ε).

| Real light | Value |
|---|---|
| Noon sun | `sun.intensity: 10` |
| Full moon, photographic | `sun.intensity: 0.02` |
| 60 W household bulb, 800 lumen | `PointLight` intensity `0.0064` |
| Gallery spotlight, 2 000 to 4 000 cd | `SpotLight` intensity `0.2` to `0.4` |
| Strong torch | `flashlight.intensity: 2` |
| Office ceiling panel | `RectAreaLight` intensity `0.3` to `0.5` |
| Candle flame | `PointLight` intensity `0.0001`, `userData.kelvin = 1850` |

Convert with: units = candela ÷ 10 000, or units = cd/m² ÷ 10 000. A lamp of L lumens shining in all directions has L ÷ 12.57 candela.

### Checked against the real sky

With default settings (`sun.intensity: 10`, `sky.turbidity: 2`) the engine was measured against the clear-day formulas lighting engineers use (IES RP-21: sun 127.5 · e^(−0.21 ÷ sin h), sky 0.8 + 15.5 · √(sin h), h being the height of the sun). All values in kilolux.

| Sun height | Sun, engine | Sun, published | Open sky, engine | Open sky, published |
|---|---|---|---|---|
| 10° | 36.2 | 38.0 | 7.0 | 7.3 |
| 25° | 74.8 | 77.6 | 12.0 | 10.9 |
| 50° | 95.0 | 96.9 | 15.5 | 14.4 |
| 70° | 100.3 | 102.0 | 16.8 | 15.8 |

The sun is measured on a surface facing it, the sky on level ground. This ratio is what makes shadows outdoors look right, so change `sky.intensity` only on purpose.

## LightingEngine

```js
const engine = new LightingEngine( { renderer, scene, camera, preset, config, reflectionPoint } );
```

| Option | Type | Default | Meaning |
|---|---|---|---|
| `renderer` | `THREE.WebGLRenderer` | required | Create it with `antialias: false`; the engine does its own. Add `preserveDrawingBuffer: true` only if other code reads the canvas |
| `scene` | `THREE.Scene` | required | Ordinary scene. `scene.background` is replaced by the sky |
| `camera` | `THREE.PerspectiveCamera` | required | Perspective only. `near` 0.05 to 0.1; `far` as large as you need |
| `preset` | string | `'real-life-daylight'` | Any of the eight names |
| `config` | object | `{}` | Partial settings laid over the preset |
| `reflectionPoint` | `THREE.Vector3` | centre of the scene | Where the room cubemap is photographed. Pick open air near your shiniest object |

### Methods

| Call | What it does |
|---|---|
| `render( delta, target )` | Draws one frame to the canvas, or into a render target. Both are optional; without `delta` (seconds) the engine keeps time itself |
| `prepare( onProgress )` | Promise. Compiles all shaders in parallel; `onProgress` receives 0 to 1 |
| `setSize( width, height, pixelRatio )` | Call after `renderer.setSize()`, CSS pixels |
| `applyPreset( name, { config, duration, keepAzimuth } )` | Lays a preset over the defaults, then `config` over the preset. `duration` in seconds cross-fades. The sun keeps its compass direction unless `keepAzimuth: false` |
| `set( path, value )`, `get( path )` | `engine.set( 'gi.intensity', 0.4 )` |
| `addWater( mesh, options )` | `ripple` slope of the waves: 0.002 a still mirror, 0.006 a breath of air (default), 0.02 a breeze. `scale` waves per metre, `speed`, `absorption` [r, g, b] per metre: [0.4, 0.09, 0.05] is clear water (default), ten times that looks like paint. `scatter` colour of what floats in it, `roughness` |
| `addGlass( mesh, options )` | Convex mesh, at most 32 faces. `ior`, `dispersion`, `absorption` [r, g, b] per metre. Call `.update()` on the returned object after moving it |
| `addMirror( { point, normal } )` | One flat opaque mirror plane for materials flagged `planar` |
| `addPortal( rectAreaLight )` | Declares a window or skylight. It guides sky rays and adds no light |
| `rebuild()` | After static meshes or materials changed |
| `setVolume( box3 )` | Region filled with radiosity probes. Set it for large outdoor scenes: the few metres that matter. Ground beyond it is taken to lie under open sky, so indoors it must cover every room |
| `setShadowBounds( box3 )` | Region covered by the sun's shadow map. Smaller is sharper |
| `setReflectionPoint( vector3 )` | Moves the room cubemap |
| `setScene( scene, camera )` | Switches level without recompiling. Add water, glass, mirrors and portals of the new scene again |
| `toBlob()` | Promise of a PNG of the current frame |
| `on( 'change', listener )` | Called with the path of every changed setting; returns an unsubscribe function |
| `dispose()` | Frees the GPU and restores renderer, scene and materials |

### Properties

`config` live settings, `preset` name of the last preset, `converged` true when a still view is final, `still` frames since the last change, `stats` (`triangles`, `probes`, `samples`, `width`, `height`, `tier`, `frozen`), `atmosphere.sunColor`, `atmosphere.environment`, `lights.flashlight`, `debug`.

`debug` shows a single term: `1` direct light, `2` indirect light, `3` ambient occlusion, `4` reflections, `5` normals, `6` albedo, `0` off.

## Other exports

| Export | Use |
|---|---|
| `Config` | The settings tree on its own. `assign( partial )`, `set( path, value )`, `get( path )`, `reset()`, `onChange( fn )`, `toJSON( full )` |
| `SCHEMA`, `PARAMETERS` | Machine-readable description of every setting: build your own panel from it |
| `defaults()`, `validate( path, value )` | A fresh set of defaults; range check for one value |
| `PRESETS`, `PRESET_NAMES` | The presets as data |
| `kelvinToRGB( kelvin, neutral = 5600 )` | Linear `THREE.Color` of a blackbody with luminance 1 |
| `tintToRGB( hex, strength )` | Brightness-neutral tint |
| `sunDirection( elevation, azimuth )` | Unit vector towards the sun |
| `luminance( r, g, b )`, `NEUTRAL_KELVIN` | Rec. 709 luminance; 5600 |
| `QUALITY` | The hardware tiers |
| `FORWARD_LAYER`, `PROXY_LAYER` | Render layers 30 and 31, reserved by the engine |

Save and restore a look:

```js
const saved = JSON.stringify( engine.config );          // only what differs from the defaults
engine.config.reset().assign( JSON.parse( saved ) );
```

## Tagging meshes, materials and lights

| Tag | Effect |
|---|---|
| `mesh.userData.dynamic = true` | Moves. Kept out of the ray-tracing tree, still lit, shadowed, reflected and bouncing on screen |
| `mesh.userData.gi = false` | Too detailed for ray tracing; pair it with a proxy |
| `mesh.userData.giProxy = true` | Never drawn, only ray traced. One-sided: detail that dips slightly below its stand-in still sees out |
| `mesh.userData.castSunShadow = false` | Casts no shadow |
| `material.userData.giAlbedo = 0xrrggbb`, `giRoughness` | Average colour and roughness for bounce light and reflections, when they cannot be read from the maps |
| `material.userData.lighting = { planar: true }` | Shows the image of `addMirror()` where its roughness is below 0.14. The image blurs with roughness and with the distance of what it mirrors; rougher parts trace their reflections |
| `material.userData.lighting = { anisotropy: 0..1, anisotropyRotation }` | Brushed metal. Rotation 0 smears reflections horizontally, `Math.PI / 2` vertically |
| `light.userData.kelvin` | Own colour temperature, used while the group's `kelvin` is 0 |
| `light.userData.radius` | Size of a spot or point source in metres; bigger is softer. Default 0.03 |
| `light.userData.spill` | Faint light outside a spot's beam. Default 0.012 |
| `light.userData.near` | Shadow start distance, to skip the lamp's own housing |
| `light.userData.shadow = false` | No shadow map for this spot |
| `rectAreaLight.userData.visible = false` | Do not draw the glowing face |
| `mesh.userData.light = false` | This glowing mesh is decoration, not a lamp (see [Neon, screens, bulbs](#neon-screens-bulbs)) |

Transparent, transmissive and custom-shader materials are drawn after the opaque image with three's own shading, lit by `scene.environment`. Up to twelve lamps, light panels and glowing meshes and four portals are used at a time; four spots have shadow maps.

## All settings

Set them with `engine.config.group.key = value`, `engine.set( 'group.key', value )` or `engine.config.assign( { group: { key: value } } )`. Numbers are clamped to their range.

<!-- settings:start -->
### Exposure, darkness and tone mapping

Camera first: how light becomes a picture.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `exposure.ev` | number | `0` | -4 to 4 | Exposure compensation in photographic stops. +1 doubles the light on the sensor, −1 halves it. |
| `exposure.auto` | boolean | `true` | `true`, `false` | Camera iris: meters the frame and adapts. Off = fixed exposure from `manualEV`. |
| `exposure.speed` | number | `1.6` | 0.05 to 10 | How fast the iris reacts, per second. 0.3 = sleepy eye, 5 = action camera. |
| `exposure.minEV` | number | `-5` | -14 to 14 | Darkest scene the iris will fully compensate. **Raise it to keep dark scenes dark.** |
| `exposure.maxEV` | number | `5` | -14 to 14 | Brightest scene the iris will fully compensate. Lower it to let bright scenes blow out. |
| `exposure.manualEV` | number | `0` | -14 to 14 | Scene brightness mapped to middle grey while `auto` is off. |
| `exposure.darkness` | number | `0.12` | 0 to 1 | Shadow floor. 0 = shadows keep all detail, 1 = everything dim is crushed to pure black. |
| `exposure.contrast` | number | `1` | 0.5 to 2 | Filmic contrast inside the AgX curve. 0.8 = flat log look, 1.3 = hard slide film. |
| `exposure.saturation` | number | `1` | 0 to 2 | Colour intensity inside the AgX curve. 0 = black-and-white. |

### Colour tint, warmth and split-toning

Applied to the finished image, like a filter on the lens.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `color.warmth` | number | `5600` | 1800 to 9500 | Global Kelvin warmth of the image: 1800 deep amber candlelight, 5600 neutral daylight, 9500 icy blue. |
| `color.tint` | color | `#ffffff` | any CSS colour | Atmospheric tint multiplied over the whole image (brightness is preserved). |
| `color.tintStrength` | number | `0` | 0 to 1 | Blend of `tint`. |
| `color.highlightTint` | color | `#fff1df` | any CSS colour | Split-toning colour for highlights. |
| `color.shadowTint` | color | `#dfe9ff` | any CSS colour | Split-toning colour for shadows. |
| `color.splitToning` | number | `0` | 0 to 1 | Strength of the highlight / shadow split-tone. |
| `color.whiteBalanceShift` | number | `0` | -1 to 1 | White-balance shift at right angles to Kelvin: −1 green (fluorescent), +1 magenta. |

### Sun or moon

One key light, one sky. Colour at the horizon is computed, not chosen.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `sun.enabled` | boolean | `true` | `true`, `false` | Direct sun (or moon) on or off. The sky keeps its own switch. |
| `sun.elevation` | number | `48` | -10 to 90 | Degrees above the horizon. −10 night, 2 sunset, 90 zenith. Colour and sky follow physically. |
| `sun.azimuth` | number | `135` | 0 to 360 | Compass direction of the sun. 0 = −Z, 90 = +X, 180 = +Z, 270 = −X. |
| `sun.kelvin` | number | `5778` | 1800 to 10000 | Temperature of the source itself, before the atmosphere reddens it. 5778 = the real sun. |
| `sun.intensity` | number | `10` | 0 to 20 | Strength above the atmosphere; 10 ≈ 128 000 lux, the real sun. Moonlight ≈ 0.02. Scales the sky too. |

### Sky and environment light

The dome that lights shadows outdoors and enters through windows.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `sky.enabled` | boolean | `true` | `true`, `false` | Atmosphere, sky light and background. |
| `sky.intensity` | number | `1` | 0 to 4 | Sky brightness relative to its physical ratio with the sun. |
| `sky.turbidity` | number | `2` | 0 to 10 | Haze in the air, by its textbook definition. 1 = perfectly clean, 2 = clear day, 4 = summer haze, 8 = smog. Reddens low sun, whitens the horizon, softens far mountains, strengthens the glow around sun and moon. |
| `sky.rayleigh` | number | `1` | 0 to 4 | Molecular scattering. Higher = deeper blue noon, redder sunset. |
| `sky.mieG` | number | `0.8` | 0 to 0.95 | Mie forward scattering. Higher = tighter, brighter halo around the sun. |
| `sky.overcast` | number | `0` | 0 to 1 | Blend to a CIE overcast dome: a giant softbox, no direct sun at 1. |
| `sky.stars` | number | `0` | 0 to 1 | Star field brightness. |
| `sky.nightGlow` | number | `0` | 0 to 0.05 | Airglow and starlight: a tiny constant sky radiance so night is not a void. |
| `sky.groundColor` | color | `#8c8375` | any CSS colour | Albedo of the endless ground below the horizon; bounces light upward. |
| `sky.diffuse` | number | `1` | 0 to 4 | Diffuse environment light: how strongly the sky lights surfaces. |
| `sky.specular` | number | `1` | 0 to 4 | Reflected environment light: how strongly the sky shows in reflections. |

### Area-light portals

Windows and skylights declared with `addPortal()`.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `portals.enabled` | boolean | `true` | `true`, `false` | Importance-sample windows and skylights registered with `addPortal()`. Same brightness, far less noise. |

### Lamps

All `SpotLight` and `PointLight` objects in the scene.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `lamps.enabled` | boolean | `false` | `true`, `false` | Every SpotLight and PointLight in the scene. |
| `lamps.intensity` | number | `1` | 0 to 8 | Multiplier on their candela values. |
| `lamps.kelvin` | number | `2700` | 0 to 10000 | Colour temperature of all lamps. 0 = keep each light’s own colour. |

### Panels

All `RectAreaLight` objects that are not portals.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `panels.enabled` | boolean | `false` | `true`, `false` | Every RectAreaLight that is not a sky portal: fluorescent panels, light boxes, screens. |
| `panels.intensity` | number | `1` | 0 to 8 | Multiplier on their radiance. |
| `panels.kelvin` | number | `4100` | 0 to 10000 | Colour temperature of all panels. 0 = keep each light’s own colour. |

### Flashlight

Carried by the camera.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `flashlight.enabled` | boolean | `false` | `true`, `false` | Camera-mounted torch with real PCSS shadows and a visible beam. |
| `flashlight.intensity` | number | `1.6` | 0 to 20 | Centre-beam intensity (1 = 10 000 cd). |
| `flashlight.kelvin` | number | `5200` | 1800 to 10000 | Colour temperature of the torch. |
| `flashlight.angle` | number | `17` | 4 to 60 | Half-angle of the beam in degrees. |
| `flashlight.softness` | number | `0.75` | 0.01 to 1 | Edge falloff. 0 = hard disc, 1 = all shoulder. |

### Global illumination and bounce

Everything that is not lit directly.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `gi.enabled` | boolean | `true` | `true`, `false` | All indirect light. Off = only direct light, true vacuum black elsewhere. |
| `gi.ssgi` | boolean | `true` | `true`, `false` | Screen-space ray-traced global illumination. |
| `gi.rays` | number | `16` | 4 to 32 | Hemisphere rays per pixel and frame. More = less noise while moving, same result at rest. |
| `gi.maxDistance` | number | `3` | 0.2 to 20 | Reach of screen-space rays in metres; longer rays continue in world space. |
| `gi.intensity` | number | `1` | 0 to 2.5 | Bounce strength. 0 = pitch-black unlit corners, 1 = physical, 2.5 = bright radiosity. |
| `gi.saturation` | number | `1` | 0 to 2 | Colour-bleed saturation. 0 = grey bounce, 1 = physical, 2 = exaggerated. |
| `gi.denoise` | number | `0.8` | 0 to 1 | Spatio-temporal denoise strength. Lower = crisper contact bounce, more grain in motion. |
| `gi.worldRays` | number | `2` | 0 to 8 | World-space rays per pixel for everything off-screen. 0 = SSGI + sky only. |
| `gi.offscreen` | number | `1` | 0 to 3 | Strength of off-screen bounce arriving from below: floor light on ceilings and arch undersides. |
| `gi.offscreenTint` | color | `#ffffff` | any CSS colour | Tint of that upward bounce. |
| `gi.probeSpacing` | number | `0` | 0 to 5 | Metres between radiosity probes. 0 = automatic. Applied on `rebuild()`. |

### Micro-occlusion (GTAO)

Contact shadows too fine for global illumination.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `ao.enabled` | boolean | `true` | `true`, `false` | Ground-truth ambient occlusion on indirect diffuse light only. |
| `ao.radius` | number | `0.3` | 0.02 to 3 | World-space search radius in metres. |
| `ao.intensity` | number | `0.5` | 0 to 2 | Depth of seams and creases, on top of the shadows that traced bounce light already casts. |

### Reflections

SSR, ray tracing, planar mirrors, Fresnel.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `reflections.ssr` | boolean | `true` | `true`, `false` | Hierarchical screen-space reflections. Off = world-space tracing and sky only. |
| `reflections.intensity` | number | `1` | 0 to 2 | Brightness of all indirect reflections. |
| `reflections.maxDistance` | number | `30` | 1 to 200 | How far screen-space rays travel, metres. |
| `reflections.roughnessCutoff` | number | `0.72` | 0 to 1 | Surfaces rougher than this use the radiosity cache instead of traced rays. |
| `reflections.planar` | number | `1` | 0 to 1 | Blend of true planar mirrors on water and `planar` materials. |
| `reflections.fresnel` | number | `1` | 0 to 3 | Grazing-angle boost. 1 = exact Schlick, higher = wetter, lacquered look. |

### Shadows (PCSS)

Direct sun and spot shadows.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `shadows.enabled` | boolean | `true` | `true`, `false` | PCSS. Off = fixed-width soft edge. |
| `shadows.resolution` | enum | `4096` | `1024`, `2048`, `4096` | Sun shadow map size. Phones are held to 2048. |
| `shadows.softness` | number | `1` | 0.02 to 30 | Penumbra growth. 1 = the real sun (0.53°), 8 = thin cloud, 25 = studio silk. |
| `shadows.darkness` | number | `1` | 0 to 1 | How much direct light a shadow removes. Leave at 1 for realism. |

### Volumetrics and airborne dust

What the air does to light.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `volumetrics.enabled` | boolean | `true` | `true`, `false` | Ray-marched haze and god-rays. |
| `volumetrics.density` | number | `0.14` | 0 to 1 | Air density. 0.1 = clean room, 0.35 = dusty barn, 0.7 = fog, 1 = smoke. Extinction σt = 0.3 · density². |
| `volumetrics.shafts` | number | `1` | 0 to 6 | Shaft intensity: brightness of directly lit air. |
| `volumetrics.tint` | color | `#ffffff` | any CSS colour | Scatter tint. |
| `volumetrics.heightFalloff` | number | `0` | 0 to 1 | Ground fog: density fades with height, per metre. |
| `volumetrics.maxDistance` | number | `60` | 2 to 2000 | March distance, metres. |
| `volumetrics.dust` | boolean | `true` | `true`, `false` | Floating dust motes, lit one by one. |
| `volumetrics.dustDensity` | number | `0.35` | 0 to 1 | Number of motes. |

### Optical bloom

Glow of overexposed highlights inside the lens.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `bloom.enabled` | boolean | `true` | `true`, `false` | Lens bloom. |
| `bloom.threshold` | number | `1.3` | 0.5 to 10 | Exposed luminance above which light starts to bloom. |
| `bloom.strength` | number | `0.045` | 0 to 1 | Amount of scattered light. |

### Lens and film

Finishing touches.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `lens.vignette` | number | `0.35` | 0 to 1 | Natural cos⁴ corner falloff. |
| `lens.grain` | number | `0.22` | 0 to 1 | Film grain, strongest in mid-tones. |
| `lens.sharpness` | number | `0.35` | 0 to 1 | Contrast-adaptive sharpening after temporal supersampling. |
| `lens.caustics` | number | `1` | 0 to 3 | Sun and spotlight focused by water and glass. |
| `lens.aerial` | number | `1` | 0 to 10 | Aerial perspective: how quickly distant objects sink into sky colour. |

### Quality

Hardware budget. Presets never change it.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `quality.level` | enum | `auto` | `auto`, `low`, `medium`, `high`, `ultra` | Budget for rays, steps and buffers. `auto` picks a start from the GPU and follows the frame rate. |
| `quality.scale` | number | `1` | 0.25 to 2 | Internal resolution multiplier. |
<!-- settings:end -->

## Presets

`engine.applyPreset( name )`. Each one starts from the defaults and changes only what is listed.

<!-- presets:start -->
### `real-life-daylight`

Clear late-morning sun, neutral white balance, physical bounce. The reference look.

```js
sun: { elevation: 50, intensity: 10 }
sky: { turbidity: 2 }
volumetrics: { density: 0.12, dustDensity: 0.3 }
exposure: { ev: 0.1 }
```

### `golden-hour-godrays`

Sun 14° above the horizon through dusty air. Long amber shafts, deep warm shadows.

```js
sun: { elevation: 14, intensity: 10 }
sky: { turbidity: 2.8 }
volumetrics: { density: 0.36, shafts: 1.6, dustDensity: 0.8 }
color: { warmth: 5200, splitToning: 0.3 }
exposure: { contrast: 1.08, darkness: 0.15, saturation: 1.08 }
bloom: { strength: 0.08 }
```

### `overcast-softbox`

A sky-sized softbox: no hard edges, true material colours, gentle contact shadows.

```js
sun: { elevation: 50, intensity: 10 }
sky: { overcast: 1, turbidity: 4 }
volumetrics: { density: 0.1, dust: false }
ao: { intensity: 0.7 }
exposure: { contrast: 1.05, ev: 0.1 }
```

### `warm-tungsten-interior`

Dusk outside, 3000 K lamps inside, camera balanced half-way between them. Pools of light, amber bounce, a breath of blue in the shadows.

```js
sun: { enabled: false, elevation: -5.5, intensity: 10 }
sky: { intensity: 1 }
lamps: { enabled: true, intensity: 1, kelvin: 3000 }
exposure: { minEV: -7.4, darkness: 0.02, contrast: 1.02, ev: -0.2 }
color: { warmth: 8800, whiteBalanceShift: 0.2 }
volumetrics: { density: 0.13, dustDensity: 0.2 }
bloom: { strength: 0.07 }
lens: { vignette: 0.5 }
```

### `dark-cinematic-noir`

One hard shaft, almost no fill, near-monochrome. Shapes emerge from black.

```js
sun: { elevation: 38, intensity: 6, kelvin: 6400 }
sky: { intensity: 0.25 }
gi: { intensity: 0.45, saturation: 0.6 }
volumetrics: { density: 0.3, shafts: 1.3 }
exposure: { ev: -1.1, minEV: -3.5, darkness: 0.7, contrast: 1.28, saturation: 0.35 }
color: { splitToning: 0.3, shadowTint: '#c4d6ff', highlightTint: '#fff4e4' }
lens: { vignette: 0.75, grain: 0.42 }
```

### `liminal-fluorescent`

Buzzing ceiling panels, faint green cast, light that is even and slightly wrong.

```js
sun: { enabled: false, elevation: -10, intensity: 0 }
sky: { enabled: false }
panels: { enabled: true, intensity: 1, kelvin: 4300 }
color: { whiteBalanceShift: -0.42, tint: '#eef6d8', tintStrength: 0.4 }
exposure: { contrast: 0.94, saturation: 0.82, darkness: 0.05, ev: 0.25, minEV: -7 }
volumetrics: { density: 0.1, dust: false }
lens: { grain: 0.34, vignette: 0.25 }
```

### `moonlit-night`

The moon as key light: cold, crisp and very dark, with stars outside.

```js
sun: { elevation: 46, intensity: 0.02, kelvin: 4300 }
sky: { stars: 1, nightGlow: 0.00012, turbidity: 1.6 }
exposure: { minEV: -8.6, ev: -1.35, darkness: 0.12, saturation: 0.42, contrast: 1.12 }
color: { warmth: 7400, tint: '#9db8ff', tintStrength: 0.35, splitToning: 0.45, shadowTint: '#86a8ff', highlightTint: '#fff6e8' }
volumetrics: { density: 0.2, shafts: 1.4, dustDensity: 0.3 }
bloom: { strength: 0.13 }
lens: { grain: 0.4, vignette: 0.5 }
```

### `pitch-black-flashlight`

No light but the one in your hand. For corridors that should not be entered.

```js
sun: { enabled: false, elevation: -10, intensity: 0 }
sky: { enabled: false }
flashlight: { enabled: true, intensity: 2.6 }
gi: { intensity: 0.9 }
volumetrics: { density: 0.2, shafts: 0.8, dustDensity: 0.7 }
exposure: { minEV: -5.2, ev: 0, darkness: 0.3, contrast: 1.12 }
lens: { vignette: 0.7, grain: 0.36 }
bloom: { strength: 0.08 }
```
<!-- presets:end -->

## Recipes

Each recipe starts from whatever preset you are on. Apply the steps in order and stop when it looks right.

### Darker, without losing the light

Lowering `exposure.ev` dims lamps and shadows alike and looks like a dirty photo. Darkness is contrast between what is lit and what is not.

1. Stop the iris from brightening the room: raise `exposure.minEV` by 1 to 3.
2. Take away fill: `gi.intensity` 0.5, then 0.25.
3. Let shadows fall: `exposure.darkness` 0.4 to 0.8.
4. Only then trim with `exposure.ev`.

```js
engine.config.assign( { exposure: { minEV: - 3, darkness: 0.5 }, gi: { intensity: 0.4 } } );
```

### Pitch black, horror corridor

```js
engine.applyPreset( 'pitch-black-flashlight' );
engine.config.assign( { flashlight: { angle: 13, intensity: 2 }, gi: { intensity: 0.5 }, volumetrics: { density: 0.4 }, exposure: { darkness: 0.7 } } );
```

For a scare, switch the torch off for a few frames with `flashlight.enabled` and slow the iris with `exposure.speed: 0.4`.

### Brighter and airier

1. `exposure.ev` +0.5 to +1.
2. `gi.intensity` 1.3 to 1.6 lifts corners without touching the sun.
3. `exposure.darkness` 0 and `exposure.contrast` 0.9.
4. Paint walls lighter. Going from albedo 0.5 to 0.8 does more than any slider.

### Warmer

- The whole picture: `color.warmth` 4500 is cosy, 3200 is candle-lit.
- Only the light source: `sun.kelvin` 4200, or `lamps.kelvin` 2200.
- Only highlights: `color.splitToning` 0.4 with `color.highlightTint` `'#ffdcb0'`.
- By time of day, the natural way: `sun.elevation` 6 to 12. Raising `sky.turbidity` to 3 reddens the low sun further.

### Cooler

`color.warmth` 7000 to 9000, `sky.rayleigh` 1.4, `color.shadowTint` `'#c4d6ff'` with `color.splitToning` 0.3.

### Moodier

```js
engine.config.assign( {
	sun: { elevation: 18 }, sky: { intensity: 0.5 },
	gi: { intensity: 0.6 }, volumetrics: { density: 0.3 },
	exposure: { contrast: 1.2, saturation: 0.8, darkness: 0.4, ev: - 0.5 }, lens: { vignette: 0.6 }
} );
```

### Foggier, god-rays

1. `volumetrics.density` 0.35 for visible shafts, 0.6 for fog. Extinction grows with the square.
2. `volumetrics.shafts` 1.5 to 3 for stronger beams without thicker air.
3. Shafts need something to cut them: a window, slats, a doorway.
4. Look towards the light. Dust scatters forward, so beams are brightest against the sun.
5. For ground fog outdoors: `volumetrics.heightFalloff` 0.3.
6. For landscapes that fade into the distance: `sky.turbidity` 3 to 6. That is real haze, so it also softens the sun and brightens the horizon.

### More reflective, wet

1. The material decides: `roughness` 0.03 is water or polish, 0.3 satin metal, 0.6 stone.
2. Wet a floor: roughness 0.03 where water stands and 0.3 to 0.5 where it is only damp, darken its colour by 40 percent, flag it `planar`, call `addMirror()`. Under standing water the surface is flat: fade out the normal map and any joints. Leave a dark, damp rim a hand wide around each puddle and let the rest dry pale, or the water looks cut out.
3. `reflections.intensity` 1.2 and `reflections.fresnel` 1.5 exaggerate tastefully.
4. Reflections need content. Put something bright behind the reflecting surface.

### Lamps you can look at

A `SpotLight` has no body, and light without a visible source looks wrong the moment someone looks up. Give each lamp a small aperture:

```js
const lens = new THREE.Mesh( new THREE.CircleGeometry( 0.045, 32 ), new THREE.MeshStandardMaterial( { color: 0x0c0c0c, emissive: kelvinToRGB( 2700 ), emissiveIntensity: 0.16 } ) );
lens.position.copy( spot.position );
lens.lookAt( spot.target.position );
lens.userData.gi = false;            // the SpotLight already lights the room
lens.userData.castSunShadow = false; // and must not be shaded by its own lens
scene.add( lens );
```

### Neon, screens, bulbs

Give a mesh an `emissive` colour, or an unlit `MeshBasicMaterial`, and it lights the scene like an area light: soft shadows, clean reflections, no noise.

```js
const sign = new THREE.Mesh( new THREE.BoxGeometry( 1.8, 0.35, 0.06 ), new THREE.MeshStandardMaterial( { color: 0x000000, emissive: 0x33d6ff, emissiveIntensity: 0.6 } ) );
sign.position.set( 0, 2.2, - 3.86 );
scene.add( sign );
```

`emissiveIntensity` is luminance ÷ 10 000 cd/m²: 0.05 a phone, 0.4 an office ceiling panel, 0.8 a neon tube, 5 a frosted bulb. Change it, or the colour, at any time. Move it, and its light moves along. This works for meshes up to 5 m long, one or two light slots each (flat things shine from every open side), strongest first, as long as your own lamps leave slots free. All others still glow and still light their surroundings through bounce light, with a little noise while they are small and bright.

### Softer shadows

`shadows.softness` 4 is a hazy sun, 12 a big window, 25 a studio. Or use `sky.overcast` 0.6.

### Stronger colour bleed

`gi.saturation` 1.4, `gi.intensity` 1.2, and let direct light fall on the coloured surface: bounce starts where light lands. For ceilings only: `gi.offscreen` 1.5 and `gi.offscreenTint`.

### Clean product shot

```js
engine.applyPreset( 'overcast-softbox' );
engine.config.assign( { volumetrics: { enabled: false }, lens: { vignette: 0.1, grain: 0 }, exposure: { darkness: 0 }, ao: { intensity: 0.8 } } );
```

### Black and white

`exposure.saturation` 0, `exposure.contrast` 1.2, `lens.grain` 0.5.

### Day to night

```js
engine.applyPreset( 'warm-tungsten-interior', { duration: 4 } );
```

## Extending the engine

- **Your own material effects:** `material.onBeforeCompile` still works. The engine runs your hook first, then reads `diffuseColor`, `normal`, `roughnessFactor`, `metalnessFactor` and `totalEmissiveRadiance`. Set those and all lighting follows.
- **Your own pass:** import `FullscreenPass` and `createTarget` from `'lighting-engine/engine/core/Pass.js'`. For that, add a second line to the import map that ends in a slash: `"lighting-engine/": "https://cdn.jsdelivr.net/gh/SirVoid2/lighting-engine@v1.0.0/"`. Useful inputs are `engine.gbuffer.uniforms`, `engine.composite.texture` (linear HDR, opaque) and `engine.resolved` (linear HDR, anti-aliased).
- **Your own panel:** iterate `PARAMETERS`; each entry has `path`, `type`, `default`, `min`, `max`, `step` or `values`, and `effect`.
- **New preset:** `PRESETS[ 'my-look' ] = { label, description, config: { … } }`, then `applyPreset( 'my-look' )`.
