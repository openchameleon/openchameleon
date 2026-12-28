import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    name: 'openchameleon',
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // A busy CI machine can take many times longer over a large document; a test that hangs still ends.
    testTimeout: 30_000,
  },
})
