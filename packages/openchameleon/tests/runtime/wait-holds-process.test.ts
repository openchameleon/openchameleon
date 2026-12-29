import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const hooks = fileURLToPath(new URL('../helpers/ts-register.mjs', import.meta.url))
const script = fileURLToPath(new URL('../helpers/waiting-child.ts', import.meta.url))
const children: ChildProcess[] = []
/** Long enough for a loaded machine to start Node; a hung child fails the test, not the run. */
const LIMIT = 30_000

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})

function run(mode: string) {
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      '--import',
      // A URL, not a path: `--import` would read `C:...` as a URL with the scheme `c:`.
      pathToFileURL(hooks).href,
      script,
      mode,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  children.push(child)
  const output = { out: '', err: '' }
  child.stdout.on('data', (chunk: Buffer) => void (output.out += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => void (output.err += chunk.toString()))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => resolve(code))
  })
  return { child, output, exited }
}

describe('waiting for ready keeps the process running', () => {
  it(
    'until its timeout rejects: the program sees the rejection and exits 1',
    { timeout: LIMIT },
    async () => {
      const { output, exited } = run('timeout')
      expect(await exited).toBe(1)
      expect(output.err).toContain('not ready after 300 ms')
    },
  )

  it.each([
    ['waitUntilReady without timeoutMs', 'forever'],
    ['a ready listener', 'listener'],
    ['create on a store that never answers', 'create'],
  ])('%s, for as long as it is not ready', { timeout: LIMIT }, async (_, mode) => {
    const { child, output, exited } = run(mode)
    const said = new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
    await Promise.race([said, exited])
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(output).toEqual({ out: 'waiting\n', err: '' })
    expect(child.exitCode).toBeNull()
  })

  it(
    'and not when nobody waits, though the first load is still running',
    { timeout: LIMIT },
    async () => {
      const { output, exited } = run('nobody')
      expect(await exited).toBe(0)
      expect(output).toEqual({ out: 'started\n', err: '' })
    },
  )

  it(
    'and not after: a program whose wait timed out ends by itself',
    { timeout: LIMIT },
    async () => {
      const { output, exited } = run('gave-up')
      expect(await exited).toBe(0)
      expect(output).toEqual({ out: 'gave up\n', err: '' })
    },
  )

  it(
    'and not after: a program whose wait resolved ends by itself',
    { timeout: LIMIT },
    async () => {
      const { output, exited } = run('ready')
      expect(await exited).toBe(0)
      expect(output).toEqual({ out: 'waiting\nready\n', err: '' })
    },
  )
})
