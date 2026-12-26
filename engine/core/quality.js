/**
 * Hardware budgets. `rays`, `worldRays` multiply the user's own settings, so a preset looks the
 * same on every tier once the view is still; only the noise while moving differs.
 */
export const QUALITY = {
	low: { scale: 0.6, giStride: 3, rays: 0.25, worldRays: 0.5, ssgiSteps: 7, aoSlices: 1, aoSteps: 3, ssrSteps: 32, airSteps: 14, shadowTaps: [ 6, 10 ], probes: 700, probeRays: 48, probeUpdates: 1 },
	medium: { scale: 0.8, giStride: 2, rays: 0.4, worldRays: 0.5, ssgiSteps: 9, aoSlices: 1, aoSteps: 4, ssrSteps: 48, airSteps: 20, shadowTaps: [ 8, 14 ], probes: 1100, probeRays: 64, probeUpdates: 1 },
	high: { scale: 1, giStride: 2, rays: 1, worldRays: 1, ssgiSteps: 11, aoSlices: 2, aoSteps: 5, ssrSteps: 72, airSteps: 30, shadowTaps: [ 14, 22 ], probes: 1600, probeRays: 96, probeUpdates: 1 },
	ultra: { scale: 1, giStride: 1, rays: 1, worldRays: 2, ssgiSteps: 14, aoSlices: 3, aoSteps: 7, ssrSteps: 110, airSteps: 48, shadowTaps: [ 20, 32 ], probes: 2400, probeRays: 128, probeUpdates: 2 }
};

const LADDER = [ [ 'low', 0.7 ], [ 'low', 1 ], [ 'medium', 0.85 ], [ 'medium', 1 ], [ 'high', 0.85 ], [ 'high', 1 ] ];
const SLOW = 30, FAST = 17.8;      // milliseconds per frame

/**
 * Follows the measured frame time up and down a short ladder of budgets. Judged by the clock, not by
 * frame count, so a struggling GPU is relieved within a second or two.
 */
export class AdaptiveQuality {

	constructor( gl ) {

		const info = gl?.getExtension( 'WEBGL_debug_renderer_info' );
		const gpu = info ? String( gl.getParameter( info.UNMASKED_RENDERER_WEBGL ) ) : '';
		// Integrated and mobile chips start in the middle and may climb; discrete cards start at the top.
		const modest = /Intel|Iris|UHD|Mali|Adreno|PowerVR|SwiftShader|llvmpipe|Radeon\(TM\) Graphics|Vega \d+ Graphics/i.test( gpu );
		this.rung = modest ? 2 : LADDER.length - 1;
		this.ceiling = LADDER.length - 1;
		this.changed = false;
		this.total = this.count = 0;
		this.rest = 0.6;

	}

	get tier() {

		return LADDER[ this.rung ][ 0 ];

	}

	get scale() {

		return LADDER[ this.rung ][ 1 ];

	}

	sample( delta, still ) {

		if ( delta > 1 || delta <= 0 ) return;
		if ( this.rest > 0 ) { this.rest -= delta; return; }
		this.total += delta;
		this.count ++;
		if ( this.total < 0.8 || this.count < 4 ) return;
		const ms = this.total / this.count * 1000;
		this.total = this.count = 0;

		if ( ms > SLOW && this.rung > 0 ) {

			// Never climb back to a rung that has already proved too expensive.
			this.ceiling = this.rung - 1;
			this.rung = Math.max( 0, this.rung - ( ms > 90 ? 3 : ms > 50 ? 2 : 1 ) );
			this.changed = true;
			this.rest = 0.4;

		} else if ( ms < FAST && ! still && this.rung < this.ceiling ) {

			this.rung ++;
			this.changed = true;
			this.rest = 1;

		}

	}

}
