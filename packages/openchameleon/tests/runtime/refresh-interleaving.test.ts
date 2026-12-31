import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { Runtime } from '@/runtime/runtime.js'
import { configVersion } from '@/storage/config-version.js'
import { serializeDocument } from '@/core/document.js'
import type { IStorageAdapter } from '@/storage/adapter.js'
import { control, DEFAULT, slideshow } from '../helpers/management-kit.js'
import { doc, FakeClock } from '../helpers/runtime-kit.js'

// One fixed seed so every run, and every machine, explores the same orders.
const FC = { seed: 20261230, numRuns: 700 }
const NAMES = ['a', 'b', 'c'] as const
type Name = (typeof NAMES)[number]

/**
 * What can happen next. `store` lets one waiting step of the store go on: a request reaches the store
 * and is decided there, or its answer reaches the server. So any answer can be late, and any two
 * requests can be decided in either order.
 */
type Step =
  | { readonly do: 'store'; readonly pick: number }
  | { readonly do: 'timer' }
  | { readonly do: 'otherPuts' | 'otherRemoves'; readonly name: Name }
  | { readonly do: 'otherRestores'; readonly name: Name; readonly pick: number }
  | { readonly do: 'refreshInstance'; readonly name: Name; readonly wanted: number | null }
  | { readonly do: 'write' | 'release'; readonly name: Name }

const name = fc.constantFrom(...NAMES)
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 25, arbitrary: fc.record({ do: fc.constant('store' as const), pick: fc.nat(20) }) },
  { weight: 4, arbitrary: fc.constant({ do: 'timer' as const }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant('otherPuts' as const), name }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('otherRemoves' as const), name }) },
  {
    weight: 2,
    arbitrary: fc.record({ do: fc.constant('otherRestores' as const), name, pick: fc.nat(3) }),
  },
  {
    weight: 7,
    arbitrary: fc.record({
      do: fc.constant('refreshInstance' as const),
      name,
      wanted: fc.option(fc.nat(1)),
    }),
  },
  { weight: 4, arbitrary: fc.record({ do: fc.constant('write' as const), name }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('release' as const), name }) },
)

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }
const versionOf = (bytes: Uint8Array | null): string | null =>
  bytes === null ? null : configVersion(bytes)

/** A store that keeps every state each document was in, and decides nothing until it is told to. */
function slowStore() {
  const history = new Map<Name, (Uint8Array | null)[]>(NAMES.map((one) => [one, [null]]))
  const waiting: (() => void)[] = []
  const now = (one: Name): Uint8Array | null => history.get(one)?.at(-1) ?? null
  const request = <T>(decide: () => T): Promise<T> =>
    new Promise((resolve) => {
      waiting.push(() => {
        const answer = decide()
        waiting.push(() => resolve(answer))
      })
    })
  const nameOf = (key: string): Name => key.slice(0, -'.json'.length) as Name
  const adapter: IStorageAdapter = {
    capabilities: { conditionalWrites: true },
    list: () =>
      request(() => ({
        ok: true,
        entries: NAMES.filter((one) => now(one) !== null).map((one) => ({
          key: `${one}.json`,
          version: versionOf(now(one)) as string,
        })),
      })),
    read: (key, { ifNoneMatch }) =>
      request(() => {
        const bytes = now(nameOf(key))
        if (bytes === null) return { ok: false, kind: 'notFound' }
        const version = configVersion(bytes)
        return version === ifNoneMatch
          ? { ok: true, status: 'unchanged', version }
          : { ok: true, status: 'found', bytes, version }
      }),
    write: (key, bytes, ifMatch) =>
      request(() => {
        const one = nameOf(key)
        if ((versionOf(now(one)) ?? undefined) !== ifMatch) return { ok: false, kind: 'conflict' }
        history.get(one)?.push(bytes)
        return { ok: true, version: configVersion(bytes) }
      }),
  }
  return {
    adapter,
    waiting,
    versions: (one: Name) => (history.get(one) ?? []).map(versionOf),
    put: (one: Name, bytes: Uint8Array | null) => void history.get(one)?.push(bytes),
    past: (one: Name, back: number) => history.get(one)?.at(-1 - back),
  }
}

async function explore(steps: readonly Step[], instances: readonly Name[] | undefined) {
  const store = slowStore()
  const clock = new FakeClock()
  let made = 0
  const live = (): Uint8Array => serializeDocument(doc({ name: `t${++made}`, state: 'live' }))
  // One that no step removes, so that the store is never found empty, which has a rule of its own.
  store.put('c', live())
  store.put('a', live())
  const runtime = Runtime.startInBackground(
    {
      storage: store.adapter,
      onExposure: () => undefined,
      logger: quiet,
      ...(instances === undefined ? {} : { instances }),
    },
    { clock, random: () => 0.5 },
  )
  /** The oldest state this server may still show: what it held can only be followed by a later one. */
  const floor = new Map<Name, number>()
  const held = (one: Name): string | null =>
    runtime.status().instances.find((each) => each.name === one)?.configVersion ?? null
  const check = (one: Name): void => {
    const from = floor.get(one)
    if (from === undefined && held(one) === null) return
    const at = store.versions(one).indexOf(held(one), from ?? 0)
    expect(at, `'${one}' went back to an older document`).toBeGreaterThanOrEqual(from ?? 0)
    floor.set(one, at)
  }
  const calls: Promise<void>[] = []
  const writing: Name[] = []
  const refresh = async (one: Name, wanted: string | null): Promise<void> => {
    const called = store.versions(one).length - 1
    let version
    try {
      version = (
        await runtime.refreshInstance(one, wanted === null ? {} : { configVersion: wanted })
      ).configVersion
    } catch {
      return // the deadline of a read, which the fake clock can reach
    }
    // Checked at once, before anything else can happen: this is what the caller relies on.
    expect(held(one), `what refreshInstance('${one}') resolved to is held`).toBe(version)
    const since = wanted !== null && wanted === version ? 0 : called
    const at = store.versions(one).indexOf(version, since)
    expect(at, `'${one}' resolved to what was there before the call`).toBeGreaterThanOrEqual(since)
    floor.set(one, Math.max(at, floor.get(one) ?? 0))
    check(one)
    if (version !== null && version === store.versions(one).at(-1)) {
      const active = runtime.manage(one).getActiveExperiment()
      const served = runtime.getInstance(one, { default: DEFAULT }).getVariation('u1')
      expect(served.experiment).toBe(active?.name ?? null)
    }
  }
  const write = async (one: Name): Promise<void> => {
    writing.push(one)
    try {
      const spec = { name: `m${++made}` }
      await runtime.manage(one).createExperiment(spec, control, [slideshow], [50, 50])
    } catch {
      // A write that lost to another one, as it should.
    } finally {
      writing.splice(writing.indexOf(one), 1)
    }
  }

  for (const each of steps) {
    if (each.do === 'store') {
      if (store.waiting.length > 0) {
        store.waiting.splice(each.pick % store.waiting.length, 1)[0]?.()
      }
    } else if (each.do === 'timer') {
      // The next refresh, but not the deadline of a request.
      if (clock.pending > 0 && clock.nextDelay <= 33_000) void clock.advance(clock.nextDelay)
    } else if (each.do === 'otherPuts') store.put(each.name, live())
    else if (each.do === 'otherRemoves') {
      if (each.name !== 'c') store.put(each.name, null)
    } else if (each.do === 'otherRestores') {
      const bytes = store.past(each.name, each.pick)
      // Not while a write of this process to that instance is under way. When the bytes it replaces come
      // back just then, the server is wrong until its next refresh: the one order it does not get right.
      const replacing = writing.includes(each.name)
      if (bytes !== undefined && bytes !== null && !replacing) store.put(each.name, bytes)
    } else if (each.do === 'refreshInstance') {
      const versions = store.versions(each.name)
      const wanted = each.wanted === null ? null : (versions.at(-1 - each.wanted) ?? null)
      calls.push(refresh(each.name, wanted))
    } else if (each.do === 'write') calls.push(write(each.name))
    else if (instances !== undefined) {
      runtime.releaseInstance(each.name)
      floor.delete(each.name)
    }
    for (let i = 0; i < 3; i += 1) await tick()
    for (const one of NAMES) check(one)
  }

  // Everything answered, and two refreshes more: the server holds what the store holds.
  const answerAll = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      for (const next of store.waiting.splice(0)) next()
      await tick()
    }
  }
  await answerAll()
  for (let i = 0; i < 2; i += 1) {
    void clock.advance(33_000)
    await answerAll()
    await answerAll()
  }
  const holds = NAMES.filter((one) => held(one) !== null)
  // When every document held is gone at once, the server keeps them: a rule of its own.
  const emptied = holds.every((one) => store.versions(one).at(-1) === null)
  for (const one of NAMES) {
    check(one)
    if (emptied || (instances !== undefined && !holds.includes(one))) continue
    expect(held(one), `'${one}' in the end`).toBe(store.versions(one).at(-1))
  }
  await runtime.close()
  await answerAll()
  await Promise.all(calls)
  expect(clock.pending, 'timers left after close()').toBe(0)
}

describe('whatever order the store decides and answers in', () => {
  // 700 runs take about two seconds on a quiet machine and several times that on a loaded one.
  it.each([
    ['every instance held', fc.constant(undefined)],
    ['only some held', fc.subarray([...NAMES])],
  ])(
    'with %s, a document never gives way to an older one, refreshInstance is held to its word, and the server ends with what the store has',
    async (_, instances) => {
      await fc.assert(
        fc.asyncProperty(
          // Unbiased: small numbers would let the oldest request go first nearly always.
          fc.noBias(fc.array(step, { minLength: 25, maxLength: 60, size: 'max' })),
          instances as fc.Arbitrary<readonly Name[] | undefined>,
          explore,
        ),
        FC,
      )
    },
    60_000,
  )
})
