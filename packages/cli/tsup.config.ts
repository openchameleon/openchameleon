import { defineConfig } from 'tsup'

const shared = {
  // The build resolves `openchameleon` and `@openchameleon/s3` from node_modules (dependencies), not
  // from their source, which the typecheck and the tests map them to.
  tsconfig: 'tsconfig.build.json',
  sourcemap: true,
  target: 'node22' as const,
  outExtension: ({ format }: { format: string }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
}

// Two builds so the executable is ESM only: `dist/bin.js` carries the shebang; the library entry
// (`run`) ships in both module systems with per-condition types. The two builds run side by side, so
// neither cleans `dist`: the `build` script empties it first.
export default defineConfig([
  { ...shared, entry: ['src/index.ts'], format: ['esm', 'cjs'], dts: true, clean: false },
  { ...shared, entry: ['src/bin.ts'], format: ['esm'], dts: false, clean: false },
])
