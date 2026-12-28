import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { OpenChameleon } from '@/api/open-chameleon.js'
import { StartupError, ValidationError } from '@/core/errors.js'
import { MAX_REFRESH_INTERVAL_MS, Runtime } from '@/runtime/runtime.js'
import { STALE_AFTER_REFRESHES } from '@/runtime/staleness.js'
import type { ExposureEvent, LogFields } from '@/runtime/types.js'
import { control, slideshow } from '../helpers/management-kit.js'
import {
  arm,
  backgroundHarness,
  bytesOf,
  controlledAdapter,
  doc,
  FakeClock,
  startHarness,
  translatedBytes,
} from '../helpers/runtime-kit.js'
import type { ControlledAdapter, Fault, Harness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const DEFAULT = { layout: 'classic', trialDays: 7 }

/** A harness whose store is down at startup, with one live document stored, and every exposure recorded. */
async function degraded(
  fault: Fault = 'unreachable',
  extra: Parameters<typeof startHarness>[1] = {},
): Promise<Harness & { readonly exposures: ExposureEvent[] }> {
  const exposures: ExposureEvent[] = []
  const h = await backgroundHarness(
    async (a) => {
      await a.put('paywall', doc({ state: 'live' }))
      a.listFault = fault
    },
    { onExposure: (event) => void exposures.push(event), ...extra },
  )
  return Object.assign(h, { exposures })
}

const IDS = Array.from({ length: 40 }, (_, i) => `user-${i}`)

describe('createInBackground rejects nothing that create rejects', () => {
  it('create still rejects for every store failure', async () => {
    for (const fault of ['unreachable', 'failed', 'throw', 'accessDenied'] as const) {
      const starting = startHarness(async (a) => void (a.listFault = fault))
      await expect(starting, fault).rejects.toThrow(StartupError)
    }
  })

  it('gives an object for every store failure: unreachable, failed, a throw, a refused listing or read', async () => {
    for (const fault of ['unreachable', 'failed', 'throw', 'accessDenied'] as const) {
      const h = await degraded(fault)
      expect(h.chameleon.getAllInstances(), fault).toEqual([])
      expect(h.chameleon.status().ready, fault).toBe(false)
      await h.chameleon.close()
    }
    for (const fault of ['unreachable', 'failed', 'throw', 'accessDenied'] as const) {
      const h = await backgroundHarness(async (a) => {
        await a.put('paywall', doc({ state: 'live' }))
        a.readFault = fault
      })
      expect(h.chameleon.getAllInstances(), `read ${fault}`).toEqual([])
      expect(h.chameleon.status().ready, `read ${fault}`).toBe(false)
      await h.chameleon.close()
    }
  })
})

describe('create with a hung store', () => {
  it('rejects at the full pass deadline, no earlier', async () => {
    const storage = controlledAdapter()
    storage.list = () => new Promise(() => undefined)
    const clock = new FakeClock()
    let outcome: unknown = 'pending'
    Runtime.start({ storage }, { clock }).catch((error: unknown) => (outcome = error))
    await clock.advance(3 * INTERVAL - 1)
    expect(outcome).toBe('pending')
    await clock.advance(1)
    expect(outcome).toMatchObject({ code: 'STORE_UNREACHABLE' })
  })
})

describe('the first pass of createInBackground', () => {
  /**
   * A runtime whose listings follow `plan` in order, each answering after that many ms of fake time
   * or never, and prompt after the plan is spent. The random source is fixed, so every refresh waits
   * exactly one interval.
   */
  async function slowFirstList(plan: 'never' | readonly (number | 'never')[]) {
    const adapter = controlledAdapter()
    await adapter.put('paywall', doc({ state: 'live' }))
    const clock = new FakeClock()
    const realList = adapter.list.bind(adapter)
    const steps = plan === 'never' ? [plan] : [...plan]
    const listCalls = { count: 0 }
    adapter.list = (prefix) => {
      listCalls.count += 1
      const delayMs = steps.shift()
      if (delayMs === undefined) return realList(prefix)
      if (delayMs === 'never') return new Promise(() => undefined)
      return new Promise((resolve) => {
        clock.setTimeout(() => void realList(prefix).then(resolve), delayMs)
      })
    }
    const exposures: ExposureEvent[] = []
    const codes: { code: unknown; error: unknown }[] = []
    const ready: unknown[] = []
    const record = (_m: string, f: LogFields): void => {
      codes.push({ code: f.code, error: f.error })
    }
    const runtime = Runtime.startInBackground(
      {
        storage: adapter,
        onExposure: (e) => void exposures.push(e),
        logger: { info: record, warn: record, error: record },
      },
      { clock, random: () => 0.5 },
    ).on('ready', (info) => ready.push(info))
    await clock.advance(0)
    return { listCalls, adapter, clock, runtime, exposures, codes, ready }
  }

  it('is given up at the pass deadline, no earlier, serving defaults with REFRESH_FAILED unreachable', async () => {
    const t = await slowFirstList('never')
    await t.clock.advance(3 * INTERVAL - 1)
    expect(t.codes).toEqual([])
    await t.clock.advance(1)
    const paywall = t.runtime.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('u1').variation).toBeNull()
    expect(t.codes).toContainEqual({ code: 'REFRESH_FAILED', error: 'unreachable' })
    expect(t.exposures).toEqual([])
    await t.runtime.close()
  })

  it('goes live with no alert when the store answers just before the deadline', async () => {
    const t = await slowFirstList([3 * INTERVAL - 100])
    await t.clock.advance(3 * INTERVAL - 100)
    const paywall = t.runtime.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('u1').experiment).toBe('paywall-2026')
    expect(t.codes).toEqual([])
    expect(t.ready).toHaveLength(1)
    await t.runtime.close()
  })

  it('once given up, answering late, installs nothing and records nothing; the next refresh goes live', async () => {
    const t = await slowFirstList([3 * INTERVAL + 1000])
    await t.clock.advance(3 * INTERVAL)
    const paywall = t.runtime.getInstance('paywall', { default: DEFAULT })
    await t.clock.advance(1500) // the late answer arrives
    expect(t.adapter.calls.reads).toEqual([]) // the abandoned pass starts no reads
    for (const id of IDS) expect(paywall.getVariation(id).variation).toBeNull()
    expect(t.exposures).toEqual([])
    expect(t.ready).toEqual([])
    await t.clock.advance(INTERVAL)
    expect(paywall.getVariation('u1').experiment).toBe('paywall-2026')
    expect(t.exposures).toHaveLength(1)
    expect(t.ready).toHaveLength(1)
    await t.runtime.close()
  })

  it('answering late does not disarm the deadline of a later refresh', async () => {
    // The first listing answers at 125 s; the refresh that starts at 120 s hangs on its own listing.
    const t = await slowFirstList([4 * INTERVAL + 5000, 'never'])
    await t.clock.advance(4 * INTERVAL)
    expect(t.listCalls.count).toBe(2)
    await t.clock.advance(6000) // the abandoned pass answers, mid-refresh
    expect(t.listCalls.count).toBe(2)
    // The refresh began at 120 s, so its deadline is 210 s; it fails, and the next starts at 240 s.
    await t.clock.advance(3 * INTERVAL + INTERVAL)
    expect(t.listCalls.count).toBe(3)
    const paywall = t.runtime.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('u1').experiment).toBe('paywall-2026')
    await t.runtime.close()
    expect(t.clock.pending).toBe(0)
  })
})

describe('createInBackground, invalid documents and options', () => {
  it('serves the default for a document that is invalid or newer', async () => {
    const newer = bytesOf('{"formatVersion":3,"experiments":[]}')
    for (const bytes of [newer, bytesOf('{not json')]) {
      const h = await backgroundHarness(async (a) => a.put('paywall', bytes))
      expect(h.lines('DOCUMENT_REFUSED').map((l) => l.fields.instance)).toEqual(['paywall'])
      const paywall = h.chameleon.getInstance('paywall', { default: DEFAULT })
      expect(paywall.getVariation('u').variation).toBeNull()
      await h.chameleon.close()
    }
  })

  it('throws at once for invalid options, with the errors create rejects with, and calls no store', async () => {
    const storage = controlledAdapter()
    const bad = [
      undefined,
      {},
      { storage, refreshIntervalMs: 0 },
      { storage, refreshIntervalMs: MAX_REFRESH_INTERVAL_MS + 1 },
      { storage, maxDocumentBytes: 0 },
      { storage, maxLocaleValues: -1 },
    ]
    for (const options of bad) {
      const rejected = await Runtime.start(options as never).then(
        () => undefined,
        (e: unknown) => e as Error,
      )
      expect(rejected).toBeInstanceOf(Error)
      let thrown: unknown
      try {
        OpenChameleon.createInBackground(options as never)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toMatchObject({
        name: (rejected as Error).name,
        message: (rejected as Error).message,
      })
    }
    await new Promise((resolve) => setImmediate(resolve))
    expect(storage.calls.list).toBe(0)
  })
})

describe('while the store has not been read: every instance serves its default and records nothing', () => {
  it('getVariation answers the default the caller gave getInstance, with no arm, and records no exposure', async () => {
    const h = await degraded()
    const own = { layout: 'caller-default', trialDays: 1 }
    const instance = h.chameleon.getInstance('paywall', { default: own })
    for (const id of IDS) {
      const served = instance.getVariation(id, { locale: 'es-MX' })
      expect(served.data).toEqual(own)
      expect(served.variation).toBeNull()
      expect(served.experiment).toBeNull()
      expect(served.forced).toBeUndefined()
    }
    await h.clock.advance(0)
    expect(h.exposures).toEqual([])
  })

  it('a QA force names nothing that can be served, as for an instance without a document', async () => {
    const h = await degraded()
    const instance = h.chameleon.getInstance('paywall', { default: DEFAULT })
    expect(() =>
      instance.getVariation('u', { force: { experiment: 'paywall-2026', variation: 'slideshow' } }),
    ).toThrow(ValidationError)
    expect(h.exposures).toEqual([])
  })

  it('a copy this process writes while degraded is not served until a read of the store succeeds', async () => {
    const h = await degraded()
    const instance = h.chameleon.getInstance('written', { default: DEFAULT })
    await instance.createExperiment({ name: 'fresh' }, control, [slideshow], [50, 50])
    await instance.activateExperiment({ name: 'fresh' })
    expect(instance.getActiveExperiment()?.name).toBe('fresh')
    for (const id of IDS) expect(instance.getVariation(id).variation).toBeNull()
    expect(h.exposures).toEqual([])
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(IDS.some((id) => instance.getVariation(id).variation !== null)).toBe(true)
  })

  it('a refresh that reads only some documents installs those; the rest follow when read', async () => {
    const h = await degraded('unreachable')
    await h.adapter.put('onboarding', doc({ state: 'live' }))
    h.adapter.listFault = undefined
    h.adapter.readFaultFor = { name: 'onboarding', fault: 'unreachable' }
    const paywall = h.chameleon.getInstance('paywall', { default: DEFAULT })
    const onboarding = h.chameleon.getInstance('onboarding', { default: DEFAULT })
    await h.clock.advance(INTERVAL + 1000)
    expect(paywall.getVariation('user-1').experiment).toBe('paywall-2026')
    for (const id of IDS) expect(onboarding.getVariation(id).variation).toBeNull()
    expect(h.exposures.map((e) => e.instance)).toEqual(['paywall'])
    expect(h.ready).toEqual([])
    h.adapter.readFaultFor = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(IDS.some((id) => onboarding.getVariation(id).variation !== null)).toBe(true)
    expect(h.ready.map((s) => s.instances.map((i) => i.name))).toEqual([['onboarding', 'paywall']])
  })

  it('keeps the refresh loop running on its normal schedule, and close stops it', async () => {
    const h = await degraded()
    // The refresh timer, and the one that holds the process for the listener that waits for `ready`.
    expect(h.clock.pending).toBe(2)
    expect(h.clock.held).toBe(1)
    expect(h.clock.nextDelay).toBe(INTERVAL)
    await h.clock.advance(INTERVAL)
    expect(h.adapter.calls.list).toBe(2)
    await h.chameleon.close()
    expect(h.clock.pending).toBe(0)
  })
})

describe('the first good read switches to the stored documents', () => {
  it('serves the stored arms and records exposures from then on', async () => {
    const h = await degraded()
    const instance = h.chameleon.getInstance('paywall', { default: DEFAULT })
    expect(instance.getVariation('user-1').variation).toBeNull()
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    const served = IDS.map((id) => instance.getVariation(id))
    expect(served.every((s) => s.experiment === 'paywall-2026' && s.variation !== null)).toBe(true)
    expect(new Set(served.map((s) => s.variation))).toEqual(new Set(['control', 'slideshow']))
    expect(h.exposures).toHaveLength(IDS.length)
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
    // From here on it is the ordinary runtime: a failed refresh keeps the last good copy.
    h.adapter.listFault = 'unreachable'
    await h.clock.advance(INTERVAL + 1000)
    expect(instance.getVariation('user-1').experiment).toBe('paywall-2026')
  })

  it('reports the switch with ready once, and refresh only for refreshes after it', async () => {
    const h = await degraded()
    expect(h.ready).toEqual([])
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(h.ready).toHaveLength(1)
    expect(h.ready[0]?.instances.map((i) => i.name)).toEqual(['paywall'])
    expect(h.ready[0]?.instances[0]?.configVersion).toMatch(/^[0-9a-f]{64}$/)
    expect(h.refreshes).toEqual([])
    await h.adapter.put('paywall', doc({ state: 'live', name: 'second' }))
    await h.clock.advance(INTERVAL + 1000)
    expect(h.ready).toHaveLength(1)
    expect(h.refreshes).toEqual([{ changed: ['paywall'], removed: [] }])
  })

  it('a store with no documents still switches: the instances then serve their defaults as any empty store does', async () => {
    const h = await backgroundHarness(async (a) => void (a.listFault = 'unreachable'))
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(h.ready).toEqual([{ instances: [] }])
  })

  it('a document refused at the first good read is alerted and its instance keeps the default; the others are served', async () => {
    const h = await degraded()
    await h.adapter.put('broken', bytesOf('{not json'))
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(h.lines('DOCUMENT_REFUSED').map((l) => l.fields.instance)).toEqual(['broken'])
    const paywall = h.chameleon.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('user-1').experiment).toBe('paywall-2026')
    expect(
      h.chameleon.getInstance('broken', { default: DEFAULT }).getVariation('u').variation,
    ).toBeNull()
  })
})

describe('the alerts for a store that is down from the first moment', () => {
  it('REFRESH_FAILED at startup, CONFIG_STALE at the tenth failed pass, CONFIG_RECOVERED when it is read', async () => {
    const h = await degraded('accessDenied')
    expect(h.logs.map((l) => l.fields.code)).toEqual(['REFRESH_FAILED'])
    expect(h.lines('REFRESH_FAILED')[0]?.fields.error).toBe('accessDenied')
    for (let pass = 2; pass < STALE_AFTER_REFRESHES; pass++) await h.clock.advance(INTERVAL + 1000)
    expect(h.lines('CONFIG_STALE')).toEqual([])
    await h.clock.advance(INTERVAL + 1000)
    expect(h.lines('CONFIG_STALE')).toHaveLength(1)
    expect(h.lines('CONFIG_STALE')[0]?.fields.ageMs).toBeGreaterThanOrEqual(9 * INTERVAL)
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(h.logs.map((l) => l.fields.code)).toEqual([
      'REFRESH_FAILED',
      'CONFIG_STALE',
      'CONFIG_RECOVERED',
    ])
    expect(h.errors.map((e) => e.code)).toEqual(['REFRESH_FAILED', 'CONFIG_STALE'])
  })

  it('warns that no exposure is recorded when onExposure is missing, as a normal startup does', async () => {
    const h = await backgroundHarness(async (a) => void (a.listFault = 'unreachable'), {
      onExposure: undefined,
    })
    expect(h.logs.map((l) => l.fields.code)).toEqual(['EXPOSURES_NOT_RECORDED', 'REFRESH_FAILED'])
  })
})

// The model: the process serves defaults until a listing of the store answers; after that an
// instance serves the last copy a pass read of it, never an older one, and its default until then.
describe('a store that fails and recovers, in any order', () => {
  type Op =
    | { readonly op: 'listFault'; readonly on: boolean }
    | { readonly op: 'readFault'; readonly instance: number; readonly on: boolean }
    | { readonly op: 'bump'; readonly instance: number }
    | { readonly op: 'tick' }
    | { readonly op: 'serve'; readonly instance: number; readonly id: number }

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ op: fc.constant('listFault' as const), on: fc.boolean() }),
    fc.record({
      op: fc.constant('readFault' as const),
      instance: fc.nat(1),
      on: fc.boolean(),
    }),
    fc.record({ op: fc.constant('bump' as const), instance: fc.nat(1) }),
    { weight: 3, arbitrary: fc.constant({ op: 'tick' as const }) },
    {
      weight: 4,
      arbitrary: fc.record({
        op: fc.constant('serve' as const),
        instance: fc.nat(1),
        id: fc.nat(30),
      }),
    },
  )

  const NAMES = ['alpha', 'beta'] as const
  const generation = (n: number): ReturnType<typeof doc> =>
    doc({
      state: 'live',
      control: arm('control', { layout: 'classic', trialDays: 100 + n }),
      variations: [arm('slideshow', { layout: 'slideshow', trialDays: 100 + n })],
    })

  it('never records an exposure while degraded and never serves an arm older than the last read', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 40 }), async (ops) => {
        const exposures: ExposureEvent[] = []
        const gens = [1, 1]
        const h = await backgroundHarness(
          async (a: ControlledAdapter) => {
            for (const [i, name] of NAMES.entries())
              await a.put(name, generation(gens[i] as number))
            a.listFault = 'unreachable'
          },
          { onExposure: (e) => void exposures.push(e) },
        )
        const instances = NAMES.map((name) => h.chameleon.getInstance(name, { default: DEFAULT }))
        let listFault = true
        const readFault = [false, false]
        let live = false
        const lastRead: (number | undefined)[] = [undefined, undefined]
        let expectedExposures = 0
        let ready = false

        for (const step of ops) {
          if (step.op === 'listFault') {
            listFault = step.on
            h.adapter.listFault = step.on ? 'unreachable' : undefined
          } else if (step.op === 'readFault') {
            const faulty = step.on ? step.instance : -1
            for (const i of [0, 1]) readFault[i] = i === faulty
            h.adapter.readFaultFor =
              faulty < 0 ? undefined : { name: NAMES[faulty] as string, fault: 'unreachable' }
          } else if (step.op === 'bump') {
            gens[step.instance] = (gens[step.instance] as number) + 1
            await h.adapter.put(
              NAMES[step.instance] as string,
              generation(gens[step.instance] as number),
            )
          } else if (step.op === 'tick') {
            await h.clock.advance(INTERVAL + 1000)
            if (!listFault) {
              live = true
              // Everything the store lists was read in this one pass.
              ready ||= !readFault[0] && !readFault[1]
              for (const i of [0, 1]) if (!readFault[i]) lastRead[i] = gens[i]
            }
          } else {
            const served = (instances[step.instance] as (typeof instances)[number]).getVariation(
              `user-${step.id}`,
            )
            if (!live || lastRead[step.instance] === undefined) {
              expect(served.data).toEqual(DEFAULT)
              expect(served.variation).toBeNull()
            } else {
              const seen = lastRead[step.instance] as number
              expect(served.variation, 'a live experiment assigns every id').not.toBeNull()
              expect((served.data as typeof DEFAULT).trialDays).toBe(100 + seen)
              expectedExposures += 1
            }
          }
          expect(exposures).toHaveLength(expectedExposures)
          expect(h.ready).toHaveLength(ready ? 1 : 0)
          expect(h.chameleon.status().ready).toBe(ready)
        }
        await h.chameleon.close()
      }),
      { seed: 20261201, numRuns: 300 },
    )
  })
})

describe('createInBackground with a document over maxLocaleValues', () => {
  it('serves the default, as for any refused document', async () => {
    const h = await backgroundHarness(
      async (a) => a.put('paywall', translatedBytes(10, 3, 'live')),
      {
        maxLocaleValues: 59,
      },
    )
    expect(h.chameleon.getAllInstances()).toEqual([])
    const paywall = h.chameleon.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('u1').variation).toBeNull()
    expect(h.lines('DOCUMENT_REFUSED').map((line) => line.fields.check)).toEqual(['mergedSize'])
  })
})
