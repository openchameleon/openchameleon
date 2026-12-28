import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

// The tests run before the core is built, so `openchameleon/...` maps to the core's source.
export default defineConfig({
  resolve: {
    alias: [
      { find: '@', replacement: here('./src') },
      { find: /^openchameleon$/, replacement: here('../openchameleon/src/index.ts') },
      {
        find: 'openchameleon/adapter-kit',
        replacement: here('../openchameleon/src/storage/adapter-kit.ts'),
      },
      {
        find: 'openchameleon/testing',
        replacement: here('../openchameleon/src/testing/index.ts'),
      },
    ],
  },
  test: {
    name: 's3',
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // A busy CI machine can take many times longer over a large document; a test that hangs still ends.
    testTimeout: 30_000,
  },
})
