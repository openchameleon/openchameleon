import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chameleon, ExposureEvent } from '@/index.js'
import { controlledAdapter, doc } from '../helpers/runtime-kit.js'
import { tsBlocksUnder } from '../helpers/ts-blocks.js'

// The two recipes of the usage guide that drop repeated exposures are what teams paste in front of their
// analytics, and a wrong one loses exposures without a word. This runs each as it is printed, on the real
// library. Only what a recipe declares as the reader's own (`analytics`, `redis`) and the bucket are stand-ins.

const GUIDE = new URL('../../../../guide/usage.md', import.meta.url)
const LIBRARY = new URL('../../src/index.ts', import.meta.url).href

let folder: string
let send: ReturnType<typeof vi.fn<(event: ExposureEvent) => Promise<void>>>
let shared: Map<string, string>
let sharedIsDown: boolean
let started: Chameleon[]

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'oc-recipe-'))
  send = vi.fn(async () => undefined)
  shared = new Map()
  sharedIsDown = false
  started = []
  const answer = async <T>(value: () => T): Promise<T> => {
    if (sharedIsDown) throw new Error('the shared store is down')
    return value()
  }
  vi.stubGlobal('analytics', { send })
  vi.stubGlobal('redis', {
    get: (key: string) => answer(() => shared.get(key) ?? null),
    set: (key: string, value: string) => answer(() => shared.set(key, value)),
  })
})

afterEach(async () => {
  await Promise.all(started.map((chameleon) => chameleon.close()))
  vi.unstubAllGlobals()
  await rm(folder, { recursive: true, force: true })
})

/** Starts the recipe, as a new process would, and returns what serves one user and waits for the callback. */
async function start(recipe: number): Promise<(id: string) => Promise<void>> {
  const adapter = controlledAdapter()
  await adapter.put('paywall', doc({ state: 'live' }))
  vi.stubGlobal('s3', () => adapter)
  const block = tsBlocksUnder(await readFile(GUIDE, 'utf8'), 'Drop repeated exposures')[recipe]
  if (block === undefined) throw new Error('the guide no longer prints this recipe')
  const path = join(folder, `recipe-${process.hrtime.bigint()}.ts`)
  await writeFile(
    path,
    block
      .replace("import { s3 } from '@openchameleon/s3'\n", '')
      .replaceAll("'openchameleon'", JSON.stringify(LIBRARY)),
  )
  const { chameleon } = (await import(/* @vite-ignore */ pathToFileURL(path).href)) as {
    chameleon: Chameleon
  }
  started.push(chameleon)
  const instance = chameleon.getInstance('paywall', {
    default: { layout: 'classic', trialDays: 7 },
  })
  return async (id) => {
    instance.getVariation(id)
    await new Promise((resolve) => setImmediate(resolve)) // every promise of the callback has settled
  }
}

describe.each([
  ['in the process', 0],
  ['in a shared store', 1],
])('the recipe that drops repeats %s', (_name, recipe) => {
  it('sends a user once, however often they are served', async () => {
    const serve = await start(recipe)
    for (const id of ['user-1', 'user-1', 'user-2', 'user-1']) await serve(id)
    expect(send.mock.calls.map(([event]) => event.unitId)).toEqual(['user-1', 'user-2'])
  })

  it('sends again after a send that failed: nothing was marked', async () => {
    const serve = await start(recipe)
    send.mockRejectedValueOnce(new Error('analytics is down'))
    for (let i = 0; i < 3; i++) await serve('user-1')
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('the recipe that drops repeats in a shared store', () => {
  it('sends a user once for two servers', async () => {
    const [first, second] = [await start(1), await start(1)]
    await first('user-1')
    await second('user-1')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('sends every exposure while the shared store is down', async () => {
    const serve = await start(1)
    sharedIsDown = true
    await serve('user-1')
    await serve('user-1')
    expect(send).toHaveBeenCalledTimes(2)
  })
})
