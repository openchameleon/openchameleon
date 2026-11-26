import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

// Measurements, not gates: `pnpm bench` runs them; `pnpm check` does not.
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    name: 'openchameleon-bench',
    include: ['tests/**/*.bench.ts'],
    environment: 'node',
  },
})
