import { defineConfig } from 'vitest/config'

// A machine that must cap test parallelism can set VITEST_MAX_FORKS (the name Vitest 2 read). Vitest 5
// reads only VITEST_MAX_WORKERS, which still wins when set, so map that cap onto maxWorkers.
const runnerCap = Number.parseInt(process.env.VITEST_MAX_FORKS ?? '', 10)

// One run for the whole workspace: every folder under packages/ is a project with its own config.
export default defineConfig({
  test: {
    projects: ['packages/*'],
    ...(runnerCap > 0 ? { maxWorkers: runnerCap } : {}),
  },
})
