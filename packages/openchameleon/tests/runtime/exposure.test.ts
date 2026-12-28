import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import v8 from 'node:v8'
import vm from 'node:vm'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assign } from '@/core/assign.js'
import { parseDocument, serializeDocument } from '@/core/document.js'
import type { StoredArm, StoredDocument } from '@/core/document.js'
import {
  activateExperiment,
  createExperiment,
  deactivateExperiment,
  EMPTY_DOCUMENT,
  updateExperiment,
} from '@/core/lifecycle.js'
import { countsToRanges } from '@/core/splits.js'
import { Runtime } from '@/runtime/runtime.js'
import { RATE_LIMIT_WINDOW_MS } from '@/runtime/reporter.js'
import type { ExposureEvent, GetVariationOptions } from '@/runtime/types.js'
import type { VectorCase, VectorsFile } from '../conformance/runner.js'
import { arm, controlledAdapter, FakeClock, startHarness } from '../helpers/runtime-kit.js'

const VECTORS_URL = new URL('../conformance/assignment-vectors.json', import.meta.url)
const SEED = 2903771455
const EXPERIMENT = 'paywall-2026'
const classic = { layout: 'classic', trialDays: 7 }
const slideshow = { layout: 'slideshow', trialDays: 7 }
const defaults = classic
const at = { at: '2026-01-01T00:00:00.000Z' }
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const FORCE = { experiment: EXPERIMENT, variation: 'slideshow' } as const

type State = 'none' | 'draft' | 'live' | 'stopped'

interface DocInput {
  readonly state?: State
  readonly seed?: number
  readonly splits?: readonly number[]
  /** Stored counts written over the ones the percentages give, for splits percentages cannot say. */
  readonly counts?: readonly number[]
  readonly unit?: string
  readonly arms?: readonly StoredArm[]
  readonly secret?: string
}

/** A document with one experiment in a state. */
function document(input: DocInput = {}): StoredDocument {
  const state = input.state ?? 'live'
  if (state === 'none') return EMPTY_DOCUMENT
  const arms = input.arms ?? [arm('control', classic), arm('slideshow', slideshow)]
  let d = createExperiment(
    EMPTY_DOCUMENT,
    {
      name: EXPERIMENT,
      seed: input.seed ?? SEED,
      ...(input.unit === undefined ? {} : { unit: input.unit }),
      control: arms[0] as StoredArm,
      variations: arms.slice(1),
      splits: input.splits ?? [50, 50],
    },
    at,
  )
  if (input.counts !== undefined) {
    d = { ...d, experiments: [{ ...d.experiments[0]!, splits: input.counts }] }
  }
  if (state !== 'draft') d = activateExperiment(d, EXPERIMENT, at)
  if (state === 'stopped') d = deactivateExperiment(d, EXPERIMENT, at)
  return d
}

interface Run {
  readonly h: Awaited<ReturnType<typeof startHarness>>
  readonly events: ExposureEvent[]
  readonly instance: ReturnType<Awaited<ReturnType<typeof startHarness>>['runtime']['getInstance']>
}

async function run(
  input: DocInput = {},
  options: Parameters<typeof startHarness>[1] = {},
  validate?: (payload: unknown) => payload is typeof defaults,
): Promise<Run> {
  const events: ExposureEvent[] = []
  const h = await startHarness((a) => a.put('paywall', document(input)), {
    onExposure: (event: ExposureEvent) => void events.push(event),
    ...options,
  })
  const instance = h.runtime.getInstance(
    'paywall',
    validate === undefined ? { default: defaults } : { default: defaults, validate },
  )
  return { h, events, instance }
}

const bytesOfDoc = (d: StoredDocument): Uint8Array => serializeDocument(d)

describe('the event', () => {
  it('carries exactly the eleven fields, with the values the specs name', async () => {
    const { h, events, instance } = await run({ unit: 'account' })
    const result = instance.getVariation('user-42')
    expect(events).toHaveLength(1)
    const event = events[0] as ExposureEvent
    expect(Object.keys(event).sort()).toEqual(
      [
        'algorithmVersion',
        'configVersion',
        'exposureKey',
        'experiment',
        'instance',
        'revision',
        'schemaVersion',
        'timestamp',
        'unit',
        'unitId',
        'variation',
      ].sort(),
    )
    expect(event.schemaVersion).toBe(1)
    expect(event.instance).toBe('paywall')
    expect(event.experiment).toBe(EXPERIMENT)
    expect(event.variation).toBe(result.variation)
    expect(event.unit).toBe('account')
    expect(event.unitId).toBe('user-42')
    expect(event.revision).toBe(1)
    expect(event.algorithmVersion).toBe(2)
    expect(event.configVersion).toBe(
      createHash('sha256')
        .update(bytesOfDoc(document({ unit: 'account' })))
        .digest('hex'),
    )
    expect(event.exposureKey).toBe(
      JSON.stringify(['paywall', EXPERIMENT, result.variation, 'user-42']),
    )
    void h
  })

  it('has unit "user" by default', async () => {
    const { events, instance } = await run()
    instance.getVariation('u')
    expect(events[0]?.unit).toBe('user')
  })

  it('uses the normalized id: the number 42 and the text "42" give the same unitId and key', async () => {
    const { events, instance } = await run()
    instance.getVariation(42)
    instance.getVariation('42')
    expect(events.map((e) => e.unitId)).toEqual(['42', '42'])
    expect(events[0]?.exposureKey).toBe(events[1]?.exposureKey)
  })

  it('takes its timestamp from the injected clock: ISO 8601 UTC with milliseconds', async () => {
    const { h, events, instance } = await run()
    instance.getVariation('a')
    await h.clock.advance(1234)
    instance.getVariation('a')
    expect(events.map((e) => e.timestamp)).toEqual([
      '2001-02-03T04:05:06.000Z',
      '2001-02-03T04:05:07.234Z',
    ])
    for (const e of events) expect(e.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  })

  it('never carries the payload, the locale or anything beyond the eleven fields', async () => {
    const arms = [
      arm('control', { layout: 'classic', trialDays: 7 }, { 'es-MX': { layout: 'CLASICO-MARK' } }),
      arm(
        'slideshow',
        { layout: 'PAYLOAD-MARK', trialDays: 7 },
        { 'es-MX': { layout: 'DIAPOSITIVAS-MARK' } },
      ),
    ]
    const { events, instance } = await run({ arms })
    for (let i = 0; i < 20; i++) instance.getVariation(`u${i}`, { locale: 'es-MX' })
    expect(events).toHaveLength(20)
    for (const event of events) {
      const text = JSON.stringify(event)
      expect(text).not.toMatch(/MARK|es-MX|locale|data|payload/i)
      expect(Object.keys(event)).toHaveLength(11)
    }
  })

  it('is a fresh object on every call', async () => {
    const { events, instance } = await run()
    instance.getVariation('a')
    instance.getVariation('a')
    expect(events[0]).not.toBe(events[1])
    expect(events[0]).toEqual({ ...events[1], timestamp: events[0]?.timestamp })
  })

  it('is called inside getVariation, after the result is built, before it returns', async () => {
    const order: string[] = []
    const { instance } = await run(
      {},
      {
        onExposure: () => {
          order.push('exposure')
        },
      },
    )
    order.push('before')
    const result = instance.getVariation('a')
    order.push('after')
    expect(result.variation).not.toBeNull()
    expect(order).toEqual(['before', 'exposure', 'after'])
  })
})

describe('E1: an exposure is recorded only when a user is put in an arm', () => {
  const states: State[] = ['none', 'draft', 'live', 'stopped']
  const runs = new Map<State, Run>()
  beforeEach(async () => {
    for (const state of states) runs.set(state, await run({ state }))
  })

  const invalidIds: unknown[] = ['', null, undefined, 1.5, {}, [], true, 2 ** 60, 'x'.repeat(300)]
  const idArb = fc.oneof(
    fc.string({ minLength: 1, maxLength: 20 }),
    fc.integer(),
    fc.constantFrom(...invalidIds),
  )
  const optionsArb = fc.oneof(
    fc.constant(undefined),
    fc.constant({ locale: 'es-MX' } as GetVariationOptions),
    fc.constant({ force: FORCE } as GetVariationOptions),
    fc.constant({ force: { experiment: EXPERIMENT, variation: 'control' } } as GetVariationOptions),
  )
  const validId = (id: unknown): boolean =>
    (typeof id === 'string' && id.length > 0 && Buffer.byteLength(id) <= 256) ||
    (typeof id === 'number' && Number.isSafeInteger(id))

  it('holds over random states, ids and options', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...states),
        fc.array(fc.tuple(idArb, optionsArb), { minLength: 1, maxLength: 8 }),
        (state, calls) => {
          const { events, instance } = runs.get(state) as Run
          for (const [id, options] of calls) {
            const before = events.length
            const forced = options !== undefined && options.force !== undefined
            if (forced && state === 'none') {
              // Nothing to force: the override does not resolve and throws, with no exposure.
              expect(() => instance.getVariation(id as string, options)).toThrow()
              expect(events.length).toBe(before)
              continue
            }
            const result = instance.getVariation(id as string, options)
            const recorded = events.length - before
            const expected = state === 'live' && !forced && validId(id) ? 1 : 0
            expect(recorded).toBe(expected)
            expect(result.variation !== null && result.forced !== true).toBe(expected === 1)
            if (recorded === 1) {
              const event = events[events.length - 1] as ExposureEvent
              expect(event.variation).toBe(result.variation)
              expect(event.experiment).toBe(result.experiment)
            }
          }
        },
      ),
      { seed: 20261128, numRuns: 200 },
    )
  })
})

describe('E2: never for the default, a forced view or an invalid id', () => {
  it('records nothing when no experiment is live (none, draft, stopped)', async () => {
    for (const state of ['none', 'draft', 'stopped'] as const) {
      const { events, instance } = await run({ state })
      expect(instance.getVariation('user-1').variation).toBeNull()
      expect(events).toEqual([])
    }
  })

  it('records nothing when the live experiment is not served on this server', async () => {
    const onlyClassic = (payload: unknown): payload is typeof defaults =>
      (payload as { layout?: unknown }).layout === 'classic'
    const { events, instance } = await run({}, {}, onlyClassic)
    expect(instance.getVariation('user-1').variation).toBeNull()
    expect(events).toEqual([])
  })

  it('records nothing for an invalid id, with a live experiment', async () => {
    const { events, instance } = await run()
    for (const id of ['', 1.5, null, {}, 'x'.repeat(300)]) {
      expect(instance.getVariation(id as never).variation).toBeNull()
    }
    expect(events).toEqual([])
  })

  it('records nothing for a forced view, in any state the force can serve', async () => {
    for (const state of ['live', 'stopped', 'draft'] as const) {
      const { events, instance } = await run({ state })
      const result = instance.getVariation('user-1', { force: FORCE })
      expect(result.forced).toBe(true)
      expect(instance.getVariation('', { force: FORCE }).forced).toBe(true)
      expect(events).toEqual([])
    }
  })

  it('records nothing when a force does not resolve', async () => {
    const { events, instance } = await run()
    expect(() =>
      instance.getVariation('u', { force: { experiment: 'nope', variation: 'x' } }),
    ).toThrow()
    expect(events).toEqual([])
  })
})

describe('E3: one call per assigning getVariation, one exposureKey per repeat', () => {
  it('holds over repeated calls on random ids', async () => {
    const { events, instance } = await run()
    await fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.string({ minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 6 })),
          {
            minLength: 1,
            maxLength: 12,
          },
        ),
        (plan) => {
          events.length = 0
          const keys = new Map<string, Set<string>>()
          let calls = 0
          for (const [id, repeats] of plan) {
            for (let i = 0; i < repeats; i++) {
              const result = instance.getVariation(id)
              calls += 1
              expect(result.variation).not.toBeNull()
              const event = events[events.length - 1] as ExposureEvent
              expect(event.exposureKey).toBe(
                JSON.stringify(['paywall', EXPERIMENT, result.variation, id]),
              )
              const set = keys.get(id) ?? new Set<string>()
              set.add(event.exposureKey)
              keys.set(id, set)
            }
          }
          expect(events).toHaveLength(calls)
          for (const set of keys.values()) expect(set.size).toBe(1)
        },
      ),
      { seed: 20261128, numRuns: 100 },
    )
  })

  it('keeps the key when a payload fix gives a new revision and configVersion', async () => {
    const { h, events, instance } = await run()
    const before = instance.getVariation('user-7')
    const first = events[0] as ExposureEvent
    const fixed = updateExperiment(
      document(),
      EXPERIMENT,
      { control: arm('control', { layout: 'classic', trialDays: 14 }) },
      { at: '2026-02-01T00:00:00.000Z' },
    )
    await h.adapter.put('paywall', fixed)
    await h.clock.advance(60_000)
    const after = instance.getVariation('user-7')
    const second = events[1] as ExposureEvent
    expect(events).toHaveLength(2)
    expect(after.variation).toBe(before.variation)
    expect(second.revision).toBe(2)
    expect(first.revision).toBe(1)
    expect(second.configVersion).not.toBe(first.configVersion)
    expect(second.exposureKey).toBe(first.exposureKey)
  })

  it('does not de-duplicate: a second call for one user is a second event', async () => {
    const { events, instance } = await run()
    instance.getVariation('same')
    instance.getVariation('same')
    expect(events).toHaveLength(2)
  })
})

describe('E4: a failing onExposure never reaches the caller', () => {
  const unhandled: unknown[] = []
  const listener = (reason: unknown): void => void unhandled.push(reason)
  beforeEach(() => {
    unhandled.length = 0
    process.on('unhandledRejection', listener)
  })
  afterEach(() => {
    process.off('unhandledRejection', listener)
  })

  const secretError = (): Error =>
    Object.assign(new TypeError('SECRET-sk-live-12345 paywall-2026 user-1'), { code: 'E_SINK' })

  function noLeak(h: Run['h']): void {
    const text = JSON.stringify([h.logs, h.errors])
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('sk-live')
  }

  it('catches a throw: the result is intact, the line is delivered after the call returns', async () => {
    const { h, instance } = await run(
      {},
      {
        onExposure: () => {
          throw secretError()
        },
      },
    )
    const result = instance.getVariation('user-1')
    expect(result.variation).not.toBeNull()
    expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(0)
    await settle()
    const [line] = h.lines('ON_EXPOSURE_FAILED')
    expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(1)
    expect(line?.level).toBe('error')
    expect(line?.fields).toMatchObject({
      instance: 'paywall',
      errorName: 'TypeError',
      errorCode: 'E_SINK',
    })
    expect(h.errors.filter((e) => e.code === 'ON_EXPOSURE_FAILED')).toHaveLength(1)
    noLeak(h)
    expect(unhandled).toEqual([])
  })

  it('catches a rejection: nothing unhandled, the line carries name and code only', async () => {
    const { h, instance } = await run({}, { onExposure: () => Promise.reject(secretError()) })
    const result = instance.getVariation('user-1')
    expect(result.variation).not.toBeNull()
    await settle()
    await settle()
    const [line] = h.lines('ON_EXPOSURE_FAILED')
    expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(1)
    expect(line?.fields).toMatchObject({ errorName: 'TypeError', errorCode: 'E_SINK' })
    expect(h.errors.filter((e) => e.code === 'ON_EXPOSURE_FAILED')).toHaveLength(1)
    noLeak(h)
    expect(unhandled).toEqual([])
  })

  it('catches a thenable whose then throws, and one that rejects through a getter', async () => {
    for (const hostile of [
      { then: () => Promise.reject(secretError()) },
      {
        then: () => {
          throw secretError()
        },
      },
      {
        get then(): never {
          throw secretError()
        },
      },
    ]) {
      const { h, instance } = await run({}, { onExposure: () => hostile })
      expect(instance.getVariation('user-1').variation).not.toBeNull()
      await settle()
      await settle()
      noLeak(h)
      expect(unhandled).toEqual([])
      expect(h.lines('ON_EXPOSURE_FAILED').length).toBeLessThanOrEqual(1)
    }
  })

  it('reports a thrown value that is not an error by its type, never its content', async () => {
    const { h, instance } = await run(
      {},
      {
        onExposure: () => {
          throw 'SECRET-text'
        },
      },
    )
    instance.getVariation('user-1')
    await settle()
    expect(h.lines('ON_EXPOSURE_FAILED')[0]?.fields).toMatchObject({ errorName: 'string' })
    noLeak(h)
  })

  it('shares the rate limit: many failures in a minute make one line, the next minute another', async () => {
    const { h, instance } = await run(
      {},
      {
        onExposure: () => {
          throw secretError()
        },
      },
    )
    for (let i = 0; i < 50; i++) instance.getVariation(`u${i}`)
    await settle()
    expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(1)
    await h.clock.advance(RATE_LIMIT_WINDOW_MS)
    instance.getVariation('again')
    await settle()
    expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(2)
  })

  it('survives a logger and an onError that throw as well', async () => {
    const boom = (): never => {
      throw new Error('SECRET-logger')
    }
    const { instance } = await run(
      {},
      {
        onExposure: () => Promise.reject(secretError()),
        logger: { info: boom, warn: boom, error: boom },
        onError: boom,
      },
    )
    expect(instance.getVariation('user-1').variation).not.toBeNull()
    await settle()
    await settle()
    expect(unhandled).toEqual([])
  })

  it('still serves and records the next call after a failure', async () => {
    let calls = 0
    const { instance } = await run(
      {},
      {
        onExposure: () => {
          calls += 1
          throw secretError()
        },
      },
    )
    instance.getVariation('a')
    instance.getVariation('b')
    expect(calls).toBe(2)
  })
})

describe('E5: a missing onExposure', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('warns once at startup to the console when no logger is given, calls onError, records nothing', async () => {
    const adapter = controlledAdapter()
    await adapter.put('paywall', document())
    const errors: { code: string; level: string }[] = []
    const runtime = await Runtime.start(
      { storage: adapter, onError: (info) => errors.push({ code: info.code, level: info.level }) },
      { clock: new FakeClock() },
    )
    const instance = runtime.getInstance('paywall', { default: defaults })
    for (let i = 0; i < 20; i++) expect(instance.getVariation(`u${i}`).variation).not.toBeNull()
    await settle()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(vi.mocked(console.warn).mock.calls[0]?.[1]).toMatchObject({
      code: 'EXPOSURES_NOT_RECORDED',
    })
    expect(console.error).not.toHaveBeenCalled()
    expect(errors).toEqual([{ code: 'EXPOSURES_NOT_RECORDED', level: 'warn' }])
    await runtime.close()
  })

  it('writes the one warning to a given logger instead of the console', async () => {
    const h = await startHarness(undefined, { onExposure: undefined })
    expect(h.lines('EXPOSURES_NOT_RECORDED')).toHaveLength(1)
    expect(console.warn).not.toHaveBeenCalled()
    await h.runtime.close()
  })

  it('counts null and a non-function value as missing: one warning, no events, no throw', async () => {
    for (const value of [null, 'track', 42, {}]) {
      const h = await startHarness(undefined, { onExposure: value as never })
      expect(h.lines('EXPOSURES_NOT_RECORDED')).toHaveLength(1)
      const instance = h.runtime.getInstance('paywall', { default: defaults })
      expect(() => instance.getVariation('user-1')).not.toThrow()
      await settle()
      expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(0)
      await h.runtime.close()
    }
  })

  it('does not warn when onExposure is given', async () => {
    const h = await startHarness()
    expect(h.lines('EXPOSURES_NOT_RECORDED')).toHaveLength(0)
    await h.runtime.close()
  })
})

describe('E6: an event plus the configuration at its configVersion reproduces the assignment', () => {
  // Every case of the published assignment vectors is served through getVariation, grouped by seed
  // and split table (the file gives bucket counts, which are written into the stored document). Each result must equal the variation the file publishes, and the event it
  // records, with the configuration stored at its configVersion, must reproduce that assignment.
  const vectors = JSON.parse(readFileSync(VECTORS_URL, 'utf8')) as Pick<VectorsFile, 'cases'>
  const groups = new Map<string, VectorCase[]>()
  for (const c of vectors.cases) {
    const key = `${c.seed} ${c.splits.join('/')}`
    groups.set(key, [...(groups.get(key) ?? []), c])
  }

  for (const [key, cases] of groups) {
    it(`seed ${key.split(' ')[0]}, splits ${(cases[0] as VectorCase).splits.join('/')} (${cases.length} ids)`, async () => {
      const first = cases[0] as VectorCase
      const arms = first.arms.map((name, i) => arm(name, { layout: `l${i}`, trialDays: i }))
      const stored = document({
        seed: first.seed,
        splits: first.arms.map((_, i) => (i === 0 ? 100 : 0)),
        counts: first.splits,
        arms,
      })
      // Stored as pretty-printed JSON, not the library's own serialization, so a configVersion taken
      // over a re-serialized document instead of the stored bytes would not be found below.
      const bytesByVersion = new Map<string, Uint8Array>()
      const bytes = new TextEncoder().encode(
        JSON.stringify(JSON.parse(new TextDecoder().decode(bytesOfDoc(stored))), null, 2) + '\n',
      )
      bytesByVersion.set(createHash('sha256').update(bytes).digest('hex'), bytes)
      const events: ExposureEvent[] = []
      const h = await startHarness((a) => a.put('paywall', bytes), {
        onExposure: (event: ExposureEvent) => void events.push(event),
      })
      const instance = h.runtime.getInstance('paywall', {
        default: { layout: 'l0', trialDays: 0 },
      })
      try {
        for (const c of cases) {
          events.length = 0
          const served = instance.getVariation(c.id as string | number)
          expect(served.variation).toBe(c.variation)
          expect(events).toHaveLength(1)
          const event = events[0] as ExposureEvent
          expect(event.variation).toBe(c.variation)
          const configBytes = bytesByVersion.get(event.configVersion) as Uint8Array
          expect(configBytes).toBeDefined()
          const parsed = parseDocument(configBytes)
          if (!parsed.ok) throw new Error('the replay document must parse')
          const experiment = parsed.document.experiments.find((e) => e.name === event.experiment)
          if (experiment === undefined) throw new Error('the experiment must be in the document')
          const table = countsToRanges(
            [experiment.control.name, ...experiment.variations.map((v) => v.name)],
            experiment.splits,
          )
          const replay = assign(event.unitId, {
            seed: experiment.seed,
            algorithmVersion: event.algorithmVersion,
            table,
          })
          expect(replay.kind).toBe('assigned')
          expect(replay.kind === 'assigned' && replay.variation).toBe(c.variation)
          // The bucket too: an event whose unitId changed but landed in the same arm would pass on the arm alone.
          expect(replay.kind === 'assigned' && replay.bucket).toBe(c.bucket)
        }
      } finally {
        await h.runtime.close()
      }
    })
  }
})

describe('E7: no per-user state', () => {
  /**
   * Measure growth of the collections code touches while `work` runs. `Map.set`, `Set.add` and
   * `Array.push` are wrapped for the duration of the synchronous call and every receiver is noted.
   * A collection the library keeps grows when more distinct ids pass through it: the same
   * collections (by identity) are compared after two equal batches, and the largest collection
   * touched is reported. Heap snapshots are not deterministic, so none is used.
   */
  function touched(work: () => void): Map<object, number> {
    const seen = new WeakSet<object>()
    const list: object[] = []
    const sizes = new Map<object, number>()
    const mapSet = Map.prototype.set
    const setAdd = Set.prototype.add
    const push = Array.prototype.push
    const note = (receiver: object): void => {
      if (!seen.has(receiver)) {
        seen.add(receiver)
        push.call(list, receiver)
      }
    }
    Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      note(this)
      return mapSet.call(this, k, v)
    } as typeof Map.prototype.set
    Set.prototype.add = function (this: Set<unknown>, v: unknown) {
      note(this)
      return setAdd.call(this, v)
    } as typeof Set.prototype.add
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      note(this)
      return push.apply(this, items)
    }
    try {
      work()
    } finally {
      Map.prototype.set = mapSet
      Set.prototype.add = setAdd
      Array.prototype.push = push
    }
    for (const receiver of list) {
      const size =
        receiver instanceof Map || receiver instanceof Set
          ? receiver.size
          : (receiver as unknown[]).length
      sizes.set(receiver, size)
    }
    return sizes
  }

  /** The collections present in both batches whose size changed, and the largest size seen. */
  function growth(
    first: Map<object, number>,
    second: Map<object, number>,
  ): { grown: number; largest: number } {
    let grown = 0
    for (const [receiver, size] of second) {
      const before = first.get(receiver)
      if (before !== undefined && before !== size) grown += 1
    }
    return { grown, largest: Math.max(0, ...second.values()) }
  }

  const HEAP_CAP = 1024 * 1024
  const BATCH = 50_000
  const batch = (start: number): string[] =>
    Array.from({ length: BATCH }, (_, i) => `user-${start + i}`)

  it('the detector sees a collection that grows with distinct ids (control)', async () => {
    const leaky = new Set<string>()
    const { instance } = await run(
      {},
      { onExposure: (e: ExposureEvent) => void leaky.add(e.exposureKey) },
    )
    const first = touched(() => batch(0).forEach((id) => instance.getVariation(id)))
    const second = touched(() => batch(BATCH).forEach((id) => instance.getVariation(id)))
    const { grown, largest } = growth(first, second)
    expect(grown).toBeGreaterThan(0)
    expect(largest).toBeGreaterThanOrEqual(BATCH)
  })

  it('no collection the runtime holds grows over 50,000 distinct ids, twice', async () => {
    let calls = 0
    const { instance } = await run({}, { onExposure: () => void (calls += 1) })
    // Warm up so lazily built structures exist before the first measured batch.
    instance.getVariation('warm-up')
    instance.getVariation('')
    const first = touched(() => batch(0).forEach((id) => instance.getVariation(id)))
    const second = touched(() => batch(BATCH).forEach((id) => instance.getVariation(id)))
    expect(calls).toBe(2 * BATCH + 1)
    const { grown, largest } = growth(first, second)
    expect(grown).toBe(0)
    expect(largest).toBeLessThan(1000)
  }, 60_000)

  /** A full collection from inside the test: no CLI flag, the flag is set at run time. */
  function fullGc(): void {
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc') as () => void
    gc()
    gc()
  }

  const HEAP_BATCH = 100_000
  const longId = (n: number): string => `user-${String(n).padStart(12, '0')}-${'x'.repeat(60)}`

  /** Heap growth in bytes between the end of two batches of distinct long ids, each after a full GC. */
  async function heapGrowth(options: Parameters<typeof run>[1]): Promise<number> {
    const { instance } = await run({}, options)
    const feed = (start: number): void => {
      for (let i = 0; i < HEAP_BATCH; i++) instance.getVariation(longId(start + i))
    }
    feed(0)
    fullGc()
    const before = process.memoryUsage().heapUsed
    feed(HEAP_BATCH)
    fullGc()
    return process.memoryUsage().heapUsed - before
  }

  it('the heap does not grow over two batches of 100,000 distinct long ids (a loose cap)', async () => {
    const growth = await heapGrowth({ onExposure: () => undefined })
    expect(growth).toBeLessThan(HEAP_CAP)
  }, 60_000)

  it('the heap check sees a plain object that keeps every id (control)', async () => {
    const memo: Record<string, number> = {}
    const growth = await heapGrowth({
      onExposure: (e: ExposureEvent) => void (memo[e.unitId] = 1),
    })
    expect(growth).toBeGreaterThan(HEAP_CAP * 4)
  }, 60_000)
})
