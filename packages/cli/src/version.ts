import pkg from '../package.json' with { type: 'json' }

/** The version this package was published with. */
export const VERSION: string = pkg.version
