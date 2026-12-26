# lighting-engine

Part 1 of a reusable web graphics kit: photorealistic, real-time light transport for **three.js r160 or newer** in any plain HTML page. No build step, no dependencies besides three itself, no image files.

You keep writing ordinary three.js: `Scene`, `Mesh`, `MeshStandardMaterial`. You replace one line, `renderer.render( scene, camera )`, with `engine.render()`.

What you get in return:

- **Global illumination** from 16 screen-space rays per pixel, continued by world-space ray tracing and an infinite-bounce radiosity volume. There is no `THREE.AmbientLight` anywhere; every photon in a shadow came from somewhere.
- **A physical sky**: Rayleigh, Mie and ozone scattering from noon to moonlight, checked against the daylight formulas lighting engineers use ([table](engine/README.md#checked-against-the-real-sky)).
- **PCSS shadows** that are sharp at contact and soften with distance, plus GTAO in seams and corners.
- **Reflections** from hierarchical SSR, ray tracing and true planar mirrors, with exact Schlick Fresnel.
- **Water, solid glass and caustics**, god-rays, dust, bloom, automatic iris, AgX film response.
- **Things that glow are lamps**: neon signs, screens and bulbs light the room as area lights, straight from their `emissive` colour.
- **8 presets and 86 documented settings**, all live.

---

## Prompt block for AI assistants

Copy this into any AI coding tool together with the address of this repository.

```text
You are adding photorealistic lighting to a three.js project with the "lighting-engine" library.

1. Read README.md (this file) first. Then read engine/README.md: it lists every class, every setting
   with its range, and recipes for common moods. Do not guess setting names; unknown names throw.
2. Load the library with the import map from README.md. Use three r160 or newer.
3. Create ONE LightingEngine after the scene is built and call engine.render() every frame.
   Never call renderer.render() yourself and never add EffectComposer: the engine draws the whole image.
4. Never add THREE.AmbientLight, HemisphereLight or DirectionalLight. The sun is engine.config.sun.
   Lamps are ordinary SpotLight / PointLight (intensity in units of 10 000 candela) and
   RectAreaLight (units of 10 000 cd/m²); switch them on with config.lamps.enabled and
   config.panels.enabled. Anything that glows is a lamp too: give a neon sign, screen or bulb an
   emissive colour and it lights its surroundings, even while moving. Do not add a second light for it.
5. Build with real sizes in metres, walls with real thickness (at least 0.1), and
   MeshStandardMaterial or MeshPhysicalMaterial. Realistic albedo: 0.05 for charcoal, 0.8 for white paint.
6. Start from the preset closest to the brief, then change as few settings as possible with
   engine.config.assign( { … } ).
7. To make a scene darker, lower gi.intensity and raise exposure.minEV and exposure.darkness.
   Do not simply lower exposure.ev: that dims the bright parts too.
8. After adding, removing or moving static meshes call engine.rebuild(). Give moving meshes
   userData.dynamic = true before the first frame.
9. Judge the result only after the view has been still for about two seconds: the image refines itself.
```

---

## What is in the repository

```text
lighting-engine/
├── README.md                   this file
├── package.json
├── index.js                    public entry point, re-exports everything you need
├── examples/
│   └── quickstart.html         the snippet below as a complete page
└── engine/
    ├── README.md               full manual: classes, all settings, presets, recipes
    ├── LightingEngine.js       owns the frame; the only class most projects touch
    ├── config/
    │   ├── schema.js           every setting: type, default, range, effect
    │   ├── presets.js          the 8 presets
    │   └── Config.js           validated, observable settings tree
    ├── core/
    │   ├── GBuffer.js          material patching, G-buffer, motion, thickness buffer
    │   ├── SceneBVH.js         ray-tracing tree of the static scene
    │   ├── Pass.js             full-screen pass and render-target helpers
    │   ├── color.js            Kelvin, tint and sun-direction helpers
    │   ├── quality.js          hardware tiers and automatic adaptation
    │   ├── BlueNoise.js        the noise that spreads ray errors invisibly
    │   ├── averageColor.js     mean colour of a texture, for bounce light
    │   └── fitOrtho.js         fits a light camera around a box
    ├── shaders/                GLSL shared between passes
    │   ├── common.glsl.js      constants, view, noise, surface decoding
    │   ├── brdf.glsl.js        GGX, Schlick Fresnel, rough diffuse, area lights
    │   ├── shadows.glsl.js     PCSS for the sun and the spots
    │   ├── sky.glsl.js         atmosphere constants and lookups
    │   ├── tracing.glsl.js     ray-tree traversal, lamps, light at a ray hit
    │   └── haze.glsl.js        phase functions and aerial perspective
    ├── sky/
    │   └── Atmosphere.js       Rayleigh + Mie sky, sun colour, PMREM environment
    ├── lights/
    │   ├── SunShadow.js        sun depth map for PCSS
    │   ├── LightRig.js         spots, points, area lights, portals, flashlight
    │   ├── DirectLightPass.js  deferred direct lighting
    │   └── CompositePass.js    adds up all light transport
    ├── gi/
    │   ├── SSGIPass.js         16-ray screen-space global illumination
    │   ├── WorldTracePass.js   off-screen and sky bounce, soft area shadows
    │   ├── ProbeVolume.js      multi-bounce cavity radiosity
    │   ├── Denoiser.js         temporal accumulation + edge-stopping blur
    │   └── GTAOPass.js         ground-truth ambient occlusion
    ├── reflections/
    │   ├── SSRPass.js          hierarchical ray-marched reflections
    │   ├── HiZ.js              depth pyramid those rays skip through
    │   ├── PlanarMirror.js     true mirror images
    │   └── ViewRenderer.js     lit secondary views, room reflection cubemap
    ├── surfaces/
    │   ├── Water.js            rippling water: refraction, absorption, mirror image
    │   ├── Glass.js            solid convex glass with dispersion
    │   └── Caustics.js         sun and spotlight focused by water and glass
    └── post/
        ├── VolumetricPass.js   god-rays and haze
        ├── DustMotes.js        airborne dust, lit speck by speck
        ├── TemporalAA.js       anti-aliasing, 256-sample average at rest
        ├── AutoExposure.js     camera iris
        ├── Bloom.js            lens glow
        └── FilmPass.js         AgX curve, grade, vignette, grain
```

## Load it from a CDN

jsDelivr serves this repository directly. Pin a release tag (`@v1.0.0`) in anything you ship: branch addresses such as `@main` are cached for up to a day.

```html
<script type="importmap">
{ "imports": {
	"three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js",
	"three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/",
	"lighting-engine": "https://cdn.jsdelivr.net/gh/SirVoid2/lighting-engine@v1.0.0/index.js"
} }
</script>
<script type="module">
	import * as THREE from 'three';
	import { LightingEngine } from 'lighting-engine';
</script>
```

`three/addons/` is required: the engine takes three's area-light tables from there. The engine and your page must resolve `three` to the same file, which an import map guarantees.

## Quick start

```js
const renderer = new THREE.WebGLRenderer( { antialias: false } );
renderer.setSize( innerWidth, innerHeight );
document.body.append( renderer.domElement );
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera( 45, innerWidth / innerHeight, 0.05, 500 );
camera.position.set( 3, 1.6, 4 );
camera.lookAt( 0, 0.6, 0 );
const paint = ( color ) => new THREE.MeshStandardMaterial( { color, roughness: 0.8 } );
scene.add( new THREE.Mesh( new THREE.BoxGeometry( 12, 0.2, 12 ).translate( 0, - 0.1, 0 ), paint( 0xcfc6b8 ) ) );
scene.add( new THREE.Mesh( new THREE.BoxGeometry( 1, 1, 1 ).translate( 0, 0.5, 0 ), paint( 0xb4512f ) ) );

const engine = new LightingEngine( { renderer, scene, camera, preset: 'real-life-daylight' } );
renderer.setAnimationLoop( () => engine.render() );
```

Change anything, any time; it hot-reloads:

```js
engine.applyPreset( 'golden-hour-godrays' );
engine.config.sun.elevation = 9;
engine.config.assign( { volumetrics: { density: 0.5 }, color: { warmth: 4300 } } );
```

## The five rules

1. **One engine, one render call.** `engine.render()` replaces `renderer.render()`. On resize call `renderer.setSize()` and then `engine.setSize( width, height )`.
2. **No ambient, hemisphere or directional lights.** They are ignored. Use `config.sun` and `config.sky`; put lamps where lamps would be.
3. **Metres and thickness.** Light leaks through paper-thin walls. Give walls, floors and roofs at least 0.1 m.
4. **Say what moves.** `mesh.userData.dynamic = true` for characters, doors, vehicles. After changing static geometry call `engine.rebuild()`.
5. **Let it settle.** While the camera moves the picture is clean but soft. When it rests, the engine averages up to 256 jittered samples and then stops working, so a still view costs almost nothing.

## Special surfaces

```js
engine.addWater( pondMesh, { ripple: 0.004, scale: 1.4 } );       // flat horizontal mesh → mirror-true water
engine.addGlass( prismMesh, { ior: 1.52, dispersion: 0.012 } );   // convex mesh → refraction, rainbows, caustics
engine.addMirror( { point: new THREE.Vector3( 0, 0, 0 ) } );      // wet or polished floor at y = 0
engine.addPortal( new THREE.RectAreaLight( 0xffffff, 1, 2, 1.2 ) ); // marks a window: same light, far less noise
```

For `addMirror`, flag the floor's material before the first frame: `floor.material.userData.lighting = { planar: true }`. For brushed metal: `material.userData.lighting = { anisotropy: 0.6, anisotropyRotation: Math.PI / 2 }`.

## Presets

<!-- moods:start -->
| Name | Mood |
|---|---|
| `real-life-daylight` | Clear late-morning sun, neutral white balance, physical bounce. The reference look. |
| `golden-hour-godrays` | Sun 14° above the horizon through dusty air. Long amber shafts, deep warm shadows. |
| `overcast-softbox` | A sky-sized softbox: no hard edges, true material colours, gentle contact shadows. |
| `warm-tungsten-interior` | Dusk outside, 3000 K lamps inside, camera balanced half-way between them. Pools of light, amber bounce, a breath of blue in the shadows. |
| `dark-cinematic-noir` | One hard shaft, almost no fill, near-monochrome. Shapes emerge from black. |
| `liminal-fluorescent` | Buzzing ceiling panels, faint green cast, light that is even and slightly wrong. |
| `moonlit-night` | The moon as key light: cold, crisp and very dark, with stars outside. |
| `pitch-black-flashlight` | No light but the one in your hand. For corridors that should not be entered. |
<!-- moods:end -->

## Performance

`config.quality.level` is `'auto'`: it picks a starting point from the GPU and then follows the measured frame time between `high`, `medium` and `low`. Tiers change noise and resolution, never the look. Phones also get smaller shadow and caustics maps, to save memory. Fix a tier for screenshots (`'ultra'`) or for weak devices (`'low'`). `await engine.prepare()` behind a loading screen compiles every shader in parallel, which matters most on Windows.

Heavy meshes (above roughly 100 000 triangles) should not go into the ray-tracing tree. Set `mesh.userData.gi = false` and add a simple stand-in with `userData.giProxy = true`: it is traced but never drawn.

## If something looks wrong

| You see | Likely cause | Do this |
|---|---|---|
| Black screen | Camera inside a solid mesh, or everything switched off by a dark preset | Try `engine.applyPreset( 'overcast-softbox' )` |
| Warning about a directional or ambient light | Lights the engine replaces | Delete them, use `config.sun` |
| Light glowing along wall edges | Walls thinner than 0.1 m, or single planes | Use boxes with thickness |
| A lamp you did not place | A lamp preset found no lamps in the scene and hung a stand-in near the camera | Add your own `SpotLight`, or a `RectAreaLight` for panels; the stand-in leaves |
| Objects popping in GI when they move | A static mesh is moving | `mesh.userData.dynamic = true` |
| Colours differ from another renderer | AgX film curve | Adjust `exposure.contrast` and `exposure.saturation` |
| Slow | High pixel ratio | `renderer.setPixelRatio( 1 )`, or `config.quality.level = 'medium'` |

## Requirements

WebGL 2 with float render targets, import maps and a real GPU: any current Chrome, Edge or Firefox, and Safari 16.4 or newer. Phones that cannot filter 32-bit textures fall back to 16-bit ones by themselves. Tested so far in Chromium, with three r160, r170, r187 and r188.

Next: [engine/README.md](engine/README.md) for every class, setting and recipe.
