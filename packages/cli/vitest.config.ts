import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

// The tests run before anything is built, so the two dependencies map to their source.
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
      { find: '@openchameleon/s3', replacement: here('../s3/src/index.ts') },
    ],
  },
  test: {
    name: 'cli',
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // A busy CI machine can take many times longer over a large document; a test that hangs still ends.
    testTimeout: 30_000,
  },
})
