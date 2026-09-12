/**
 * Architectural lint. The load-bearing rule is that the core stays pure and storage-agnostic:
 * it imports nothing but its own files (no builtin, package or outer layer), and the ESLint rules in
 * eslint.config.js ban the clock, randomness and I/O globals that need no import. This is the machine-checked half of
 * the architecture decision — without it, "the core is pure" is a promise nobody verifies.
 *
 * Known limits (plausible honest code is covered, deliberate evasion is out of scope): the rule sees only
 * import and require specifiers the static analysis can read, so a dynamic import() or require of a
 * non-literal and a /// <reference types> directive are not followed; computed access to a global
 * (Math['random']), destructured or aliased globals and Intl date formatting with no
 * argument are not imports at all and are the ESLint rules' limits, listed in eslint.config.js (which also
 * says which environment globals stay allowed).
 */
module.exports = {
  forbidden: [
    {
      name: 'core-imports-only-core',
      severity: 'error',
      comment:
        'The core imports only files inside the core: no Node builtin (with or without node:), no npm package ' +
        '(a cloud SDK included, type-only imports too, installed or not), no unresolvable module, and no ' +
        'other folder. Anything outside is injected through a port.',
      from: { path: '^packages/openchameleon/src/core/' },
      to: { pathNot: '^packages/openchameleon/src/core/' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies make ownership and initialization order unknowable.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      comment: 'An unreachable module is dead code — delete it (boy-scout rule).',
      from: { orphan: true, pathNot: ['^packages/[^/]+/src/(index|bin)\\.ts$'] },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'packages/openchameleon/tsconfig.json' },
    tsPreCompilationDeps: true,
  },
}
