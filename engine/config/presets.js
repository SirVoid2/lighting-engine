/**
 * Eight curated moods. A preset is a partial configuration laid over the defaults, so it only says
 * what makes it different. Scenes keep their own sun azimuth unless a preset names one.
 */
export const PRESETS = {

	'real-life-daylight': {
		label: 'Real-life daylight',
		description: 'Clear late-morning sun, neutral white balance, physical bounce. The reference look.',
		config: {
			sun: { elevation: 50, intensity: 10 }, sky: { turbidity: 2 },
			volumetrics: { density: 0.12, dustDensity: 0.3 }, exposure: { ev: 0.1 }
		}
	},

	'golden-hour-godrays': {
		label: 'Golden hour god-rays',
		description: 'Sun 14° above the horizon through dusty air. Long amber shafts, deep warm shadows.',
		config: {
			sun: { elevation: 14, intensity: 10 }, sky: { turbidity: 2.8 },
			volumetrics: { density: 0.36, shafts: 1.6, dustDensity: 0.8 },
			color: { warmth: 5200, splitToning: 0.3 }, exposure: { contrast: 1.08, darkness: 0.15, saturation: 1.08 },
			bloom: { strength: 0.08 }
		}
	},

	'overcast-softbox': {
		label: 'Overcast softbox',
		description: 'A sky-sized softbox: no hard edges, true material colours, gentle contact shadows.',
		config: {
			sun: { elevation: 50, intensity: 10 }, sky: { overcast: 1, turbidity: 4 },
			volumetrics: { density: 0.1, dust: false }, ao: { intensity: 0.7 }, exposure: { contrast: 1.05, ev: 0.1 }
		}
	},

	'warm-tungsten-interior': {
		label: 'Warm tungsten interior',
		description: 'Dusk outside, 3000 K lamps inside, camera balanced half-way between them. Pools of light, amber bounce, a breath of blue in the shadows.',
		config: {
			sun: { enabled: false, elevation: - 5.5, intensity: 10 }, sky: { intensity: 1 },
			lamps: { enabled: true, intensity: 1, kelvin: 3000 },
			exposure: { minEV: - 7.4, darkness: 0.02, contrast: 1.02, ev: - 0.2 }, color: { warmth: 8800, whiteBalanceShift: 0.2 },
			volumetrics: { density: 0.13, dustDensity: 0.2 }, bloom: { strength: 0.07 }, lens: { vignette: 0.5 }
		}
	},

	'dark-cinematic-noir': {
		label: 'Dark cinematic noir',
		description: 'One hard shaft, almost no fill, near-monochrome. Shapes emerge from black.',
		config: {
			sun: { elevation: 38, intensity: 6, kelvin: 6400 }, sky: { intensity: 0.25 },
			gi: { intensity: 0.45, saturation: 0.6 }, volumetrics: { density: 0.3, shafts: 1.3 },
			exposure: { ev: - 1.1, minEV: - 3.5, darkness: 0.7, contrast: 1.28, saturation: 0.35 },
			color: { splitToning: 0.3, shadowTint: '#c4d6ff', highlightTint: '#fff4e4' }, lens: { vignette: 0.75, grain: 0.42 }
		}
	},

	'liminal-fluorescent': {
		label: 'Liminal fluorescent',
		description: 'Buzzing ceiling panels, faint green cast, light that is even and slightly wrong.',
		config: {
			sun: { enabled: false, elevation: - 10, intensity: 0 }, sky: { enabled: false },
			panels: { enabled: true, intensity: 1, kelvin: 4300 },
			color: { whiteBalanceShift: - 0.42, tint: '#eef6d8', tintStrength: 0.4 },
			exposure: { contrast: 0.94, saturation: 0.82, darkness: 0.05, ev: 0.25, minEV: - 7 }, volumetrics: { density: 0.1, dust: false },
			lens: { grain: 0.34, vignette: 0.25 }
		}
	},

	'moonlit-night': {
		label: 'Moonlit night',
		description: 'The moon as key light: cold, crisp and very dark, with stars outside.',
		config: {
			sun: { elevation: 46, intensity: 0.02, kelvin: 4300 }, sky: { stars: 1, nightGlow: 0.00012, turbidity: 1.6 },
			exposure: { minEV: - 8.6, ev: - 1.35, darkness: 0.12, saturation: 0.42, contrast: 1.12 },
			color: { warmth: 7400, tint: '#9db8ff', tintStrength: 0.35, splitToning: 0.45, shadowTint: '#86a8ff', highlightTint: '#fff6e8' }, volumetrics: { density: 0.2, shafts: 1.4, dustDensity: 0.3 }, bloom: { strength: 0.13 }, lens: { grain: 0.4, vignette: 0.5 }
		}
	},

	'pitch-black-flashlight': {
		label: 'Pitch-black flashlight',
		description: 'No light but the one in your hand. For corridors that should not be entered.',
		config: {
			sun: { enabled: false, elevation: - 10, intensity: 0 }, sky: { enabled: false },
			flashlight: { enabled: true, intensity: 2.6 }, gi: { intensity: 0.9 },
			volumetrics: { density: 0.2, shafts: 0.8, dustDensity: 0.7 },
			exposure: { minEV: - 5.2, ev: 0, darkness: 0.3, contrast: 1.12 }, lens: { vignette: 0.7, grain: 0.36 }, bloom: { strength: 0.08 }
		}
	}

};

export const PRESET_NAMES = Object.keys( PRESETS );
