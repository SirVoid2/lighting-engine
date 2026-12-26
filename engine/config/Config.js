import { SCHEMA, defaults, validate } from './schema.js';

/**
 * Live settings tree. Plain property access, validated and observable:
 *
 *   config.sun.elevation = 12;          // clamps to range, notifies the engine, hot-reloads
 *   config.assign( { gi: { intensity: 0.4 }, exposure: { ev: - 0.5 } } );
 *   config.set( 'volumetrics.density', 0.4 );
 */
export class Config {

	constructor( initial = {} ) {

		Object.defineProperty( this, '_values', { value: defaults() } );
		Object.defineProperty( this, '_listeners', { value: new Set() } );

		for ( const group in SCHEMA ) {

			const proxy = {};
			for ( const key in SCHEMA[ group ] ) Object.defineProperty( proxy, key, {
				enumerable: true,
				get: () => this._values[ group ][ key ],
				set: ( value ) => this.set( `${ group }.${ key }`, value )
			} );
			Object.defineProperty( this, group, { enumerable: true, value: Object.seal( proxy ) } );

		}

		this.assign( initial );

	}

	get( path ) {

		const [ group, key ] = path.split( '.' );
		return this._values[ group ]?.[ key ];

	}

	set( path, value ) {

		const next = validate( path, value ), [ group, key ] = path.split( '.' );
		if ( this._values[ group ][ key ] === next ) return;
		this._values[ group ][ key ] = next;
		for ( const listener of this._listeners ) listener( path, next );

	}

	/** Deep-merges a partial tree. Unknown keys throw, so typos never fail silently. */
	assign( partial ) {

		for ( const group in partial ) {

			if ( ! SCHEMA[ group ] ) validate( `${ group }.?`, 0 );
			for ( const key in partial[ group ] ) this.set( `${ group }.${ key }`, partial[ group ][ key ] );

		}

		return this;

	}

	reset() {

		return this.assign( defaults() );

	}

	/** @returns {function} unsubscribe */
	onChange( listener ) {

		this._listeners.add( listener );
		return () => this._listeners.delete( listener );

	}

	/** Only what differs from the defaults (or everything with `full`). Feed it back into `assign()`. */
	toJSON( full = false ) {

		const base = defaults(), out = {};
		for ( const group in SCHEMA ) for ( const key in SCHEMA[ group ] ) {

			const value = this._values[ group ][ key ];
			if ( full === true || value !== base[ group ][ key ] ) ( out[ group ] ??= {} )[ key ] = value;

		}

		return out;

	}

}
