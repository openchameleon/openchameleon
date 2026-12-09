// @ts-check
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '.worktrees/**', '.scratch/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Plain-JS config/script files run under Node — give them Node globals.
    files: ['**/*.{js,cjs,mjs}'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        module: 'writable',
        require: 'readonly',
        exports: 'writable',
        __dirname: 'readonly',
        __filename: 'readonly',
      },
    },
  },
  {
    // Pure core: assignment must be a pure function of its inputs. No clock, no randomness, no I/O,
    // no timers, no ambient process/env — those arrive through injected ports. The imports half
    // (no builtin, package or outer folder) is the lint:arch rule core-imports-only-core.
    // Adapters, runtime wiring and tests are free to use the real ones.
    // Known limits (plausible honest code is covered, deliberate evasion is out of scope): computed access
    // (Math['random']), destructured or aliased globals beyond those banned here
    // (const { random } = Math), Intl date formatting with no argument (new Intl.DateTimeFormat().format()
    // reads the clock; Intl itself stays allowed, core/names.ts uses Intl.getCanonicalLocales), dynamic
    // import() or require of a non-literal, and /// <reference types> directives. Environment globals not
    // banned above stay allowed (import.meta, navigator, self, window, WebSocket, Buffer, TextEncoder,
    // structuredClone).
    files: ['packages/openchameleon/src/core/**/*.{ts,mts,cts,js,mjs,cjs}'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'crypto',
          message:
            'Pure core: no crypto global (randomness, digests) — inject a Random port or take the bytes in.',
        },
        {
          name: 'performance',
          message: 'Pure core: no performance global (a clock) — inject a Clock port.',
        },
        {
          name: 'Date',
          message:
            'Pure core: no Date (Date(), new Date(), Date.now, aliased or passed) — a clock read; inject a Clock port.',
        },
        {
          name: 'console',
          message: 'Pure core: no console (I/O) — return the value or inject a logger port.',
        },
        {
          name: 'AbortSignal',
          message: 'Pure core: no AbortSignal (AbortSignal.timeout is a timer) — inject a port.',
        },
        { name: 'fetch', message: 'Pure core: no fetch (network I/O) — inject a port.' },
        {
          name: 'setTimeout',
          message: 'Pure core: no setTimeout (a timer reads the clock) — inject a port.',
        },
        {
          name: 'setInterval',
          message: 'Pure core: no setInterval (a timer reads the clock) — inject a port.',
        },
        { name: 'setImmediate', message: 'Pure core: no setImmediate (a timer) — inject a port.' },
        {
          name: 'queueMicrotask',
          message: 'Pure core: no queueMicrotask (scheduling) — keep the core synchronous.',
        },
        {
          name: 'globalThis',
          message:
            'Pure core: no globalThis (reaches crypto, performance, fetch and timers without naming them).',
        },
        {
          name: 'global',
          message:
            'Pure core: no global (reaches crypto, performance, fetch and timers without naming them).',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: 'Pure core: inject a Random port instead of Math.random().',
        },
        {
          selector: "MemberExpression[object.name='process']",
          message: 'Pure core: no ambient process/env access — pass values in via config or ports.',
        },
      ],
    },
  },
  {
    // A CommonJS script loads what it needs with require().
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
)
