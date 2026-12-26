import { describe, expect, it, vi } from 'vitest'
import { StartupError } from '@/core/errors.js'
import { viewOf } from '@/core/lifecycle.js'
import { matchesShape } from '@/core/shape.js'
import { Reporter } from '@/runtime/reporter.js'
import { systemClock } from '@/runtime/clock.js'
import { Runtime } from '@/runtime/runtime.js'
import { compileInstance } from '@/runtime/snapshot.js'
import { Staleness } from '@/runtime/staleness.js'
import type { Clock } from '@/runtime/clock.js'
import type { CreateOptions, LogFields } from '@/runtime/types.js'
import {
  arm,
  bytesOf,
  controlledAdapter,
  doc,
  FakeClock,
  startHarness,
} from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const DEADLINE = 90_000
const CYCLE = INTERVAL + DEADLINE
const BOUND = 3000
const hang = (): Promise<never> => new Promise<never>(() => undefined)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const defaults = { layout: 'classic', trialDays: 7 }

const quiet = {
  logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  onExposure: () => undefined,
}

describe('a store call that never answers cannot stop the refreshing', () => {
  it(
    'a hung listing fails the pass at the deadline, keeps scheduling, goes stale, and recovers',
    { timeout: BOUND },
    async () => {
      const h = await startHarness(async (a) => a.put('paywall', doc()))
      const original = h.adapter.list.bind(h.adapter)
      h.adapter.list = hang
      await h.clock.advance(INTERVAL)
      await h.clock.advance(DEADLINE)
      expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
      expect(h.lines('REFRESH_FAILED')[0]?.fields.error).toBe('unreachable')
      expect(h.clock.pending).toBe(1)
      for (let i = 0; i < 15 && h.lines('CONFIG_STALE').length === 0; i++) {
        await h.clock.advance(CYCLE)
        expect(h.clock.pending).toBe(1)
      }
      expect(h.lines('CONFIG_STALE')).toHaveLength(1)
      h.adapter.list = original
      await h.clock.advance(CYCLE)
      expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
      expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
    },
  )

  it(
    'a hung read fails the pass at the deadline and recovers when the store answers',
    { timeout: BOUND },
    async () => {
      const h = await startHarness(async (a) => a.put('paywall', doc()))
      const original = h.adapter.read.bind(h.adapter)
      await h.adapter.put('paywall', doc({ state: 'live' }))
      h.adapter.read = hang
      await h.clock.advance(INTERVAL)
      await h.clock.advance(DEADLINE)
      expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
      expect(h.chameleon.getActiveInstances()).toEqual([])
      expect(h.clock.pending).toBe(1)
      h.adapter.read = original
      await h.clock.advance(CYCLE)
      expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
      expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
    },
  )

  it(
    'a hung listing at startup rejects create with STORE_UNREACHABLE and leaves no timer',
    { timeout: BOUND },
    async () => {
      const adapter = controlledAdapter()
      adapter.list = hang
      const clock = new FakeClock()
      const outcome = Runtime.start({ storage: adapter, ...quiet } as CreateOptions, {
        clock,
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      await clock.advance(DEADLINE)
      const error = await outcome
      expect(error).toBeInstanceOf(StartupError)
      expect((error as StartupError).code).toBe('STORE_UNREACHABLE')
      expect(clock.pending).toBe(0)
    },
  )

  it('a pass that answers after its deadline changes nothing', { timeout: BOUND }, async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    const before = instance.view()
    const original = h.adapter.list.bind(h.adapter)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    h.adapter.list = async (prefix) => {
      await gate
      return original(prefix)
    }
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    await h.clock.advance(DEADLINE)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(instance.view()).toBe(before)
    expect(h.refreshes).toEqual([])
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(0)
  })
})

describe('nothing after the read can end the loop or escape as an unhandled rejection', () => {
  it(
    'survives a random source that throws when the next refresh is scheduled',
    { timeout: BOUND },
    async () => {
      const unhandled: unknown[] = []
      const listener = (reason: unknown): number => unhandled.push(reason)
      process.on('unhandledRejection', listener)
      try {
        let draws = 0
        const h = await startHarness(
          async (a) => a.put('paywall', doc()),
          { refreshIntervalMs: 20 },
          {},
          () => {
            if (++draws === 2) throw new Error('random failed')
            return 0.5
          },
        )
        await h.clock.advance(20)
        await sleep(80)
        await h.clock.advance(0)
        expect(h.clock.pending).toBe(1)
        h.adapter.calls.list = 0
        await h.clock.advance(20)
        expect(h.adapter.calls.list).toBe(1)
        await h.chameleon.close()
        await sleep(10)
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', listener)
      }
    },
  )

  it('survives a clock whose setTimeout throws once', { timeout: BOUND }, async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown): number => unhandled.push(reason)
    process.on('unhandledRejection', listener)
    try {
      const inner = new FakeClock()
      let sets = 0
      const clock: Clock = {
        now: () => inner.now(),
        setTimeout: (callback, ms) => {
          if (++sets === 3) throw new Error('timer failed')
          return inner.setTimeout(callback, ms)
        },
        clearTimeout: (handle) => inner.clearTimeout(handle),
      }
      const adapter = controlledAdapter()
      const runtime = await Runtime.start(
        { storage: adapter, refreshIntervalMs: 20, ...quiet } as CreateOptions,
        { clock, random: () => 0.5 },
      )
      await inner.advance(20)
      await sleep(80)
      expect(inner.pending).toBe(1)
      await runtime.close()
      await sleep(10)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', listener)
    }
  })

  it('create rejects with a StartupError for an adapter that answers with garbage', async () => {
    const shapes: Record<string, (a: ReturnType<typeof controlledAdapter>) => void> = {
      'list without entries': (a) => void (a.list = async () => ({ ok: true }) as never),
      'list answers undefined': (a) => void (a.list = async () => undefined as never),
      'read answers undefined': (a) => void (a.read = async () => undefined as never),
      'read without bytes': (a) =>
        void (a.read = async () => ({ ok: true, status: 'found', version: 'v' }) as never),
    }
    for (const [label, break_] of Object.entries(shapes)) {
      const adapter = controlledAdapter()
      await adapter.put('paywall', doc())
      break_(adapter)
      const error = await Runtime.start({ storage: adapter, ...quiet } as CreateOptions, {
        clock: new FakeClock(),
      }).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error, label).toBeInstanceOf(StartupError)
      expect((error as StartupError).code, label).toBe('STORE_UNREACHABLE')
    }
  })

  it('a refresh against an adapter that answers with garbage counts as failed and keeps going', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    const original = h.adapter.read.bind(h.adapter)
    await h.adapter.put('paywall', doc({ state: 'live' }))
    h.adapter.read = async () => undefined as never
    await h.clock.advance(INTERVAL)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.clock.pending).toBe(1)
    h.adapter.read = original
    await h.clock.advance(INTERVAL)
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
  })
})

describe('a refused document is read once per version', () => {
  const broken = bytesOf('{"formatVersion":2,"experiments":[{"__proto__":1}]}')
  const readsOf = (h: Awaited<ReturnType<typeof startHarness>>): number =>
    h.adapter.calls.reads.filter((key) => key === 'paywall.json').length

  it('does not download it again while the listing shows the same version, and counts it as stale', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    h.adapter.calls.reads.length = 0
    await h.adapter.put('paywall', broken)
    for (let i = 0; i < 10; i++) await h.clock.advance(INTERVAL)
    expect(readsOf(h)).toBe(1)
    expect(h.lines('DOCUMENT_REFUSED').length).toBeGreaterThan(1)
    expect(h.lines('CONFIG_STALE')).toHaveLength(1)
    expect(h.refreshes).toHaveLength(10)
  })

  it('reads it again when its version changes, and serves it once it is repaired', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    h.adapter.calls.reads.length = 0
    await h.adapter.put('paywall', broken)
    await h.clock.advance(INTERVAL)
    await h.clock.advance(INTERVAL)
    expect(readsOf(h)).toBe(1)
    await h.adapter.put('paywall', bytesOf('{"formatVersion":2,"experiments":[{"__proto__":2}]}'))
    await h.clock.advance(INTERVAL)
    expect(readsOf(h)).toBe(2)
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    expect(readsOf(h)).toBe(3)
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
    await h.clock.advance(INTERVAL)
    expect(readsOf(h)).toBe(3)
  })
})

describe('a clock that steps backwards counts as expired, never as muted', () => {
  it('the rate limit writes a line again when the clock goes back', () => {
    let now = 1_000_000
    const clock: Clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => undefined }
    const logged: LogFields[] = []
    const r = new Reporter({
      logger: {
        info: (_m, f) => logged.push(f),
        warn: (_m, f) => logged.push(f),
        error: (_m, f) => logged.push(f),
      },
      hooks: {},
      clock,
    })
    expect(r.emit({ code: 'INVALID_ID', message: 'm' })).toBe(true)
    now -= 10_000
    expect(r.emit({ code: 'INVALID_ID', message: 'm' })).toBe(true)
    expect(logged).toHaveLength(2)
  })

  it('the staleness repeat restarts when the clock goes back, and an age is never negative', () => {
    const s = new Staleness(1_000_000)
    let line = null as number | null
    for (let i = 0; i < 10; i++) line = s.failure(1_000_000 + i, 'unreadable').staleAgeMs
    expect(line).not.toBeNull()
    expect(s.failure(500_000, 'unreadable').staleAgeMs).toBe(0)
    expect(s.success(400_000)).toEqual({ staleMs: 0 })
  })
})

describe('callHook catches any rejecting thenable', () => {
  it('logs HOOK_FAILED for a thenable that is not a Promise', async () => {
    const logged: LogFields[] = []
    const r = new Reporter({
      logger: {
        info: (_m, f) => logged.push(f),
        warn: (_m, f) => logged.push(f),
        error: (_m, f) => logged.push(f),
      },
      hooks: {},
      clock: new FakeClock(),
    })
    const thenable = {
      then: (_ok: unknown, fail: (e: unknown) => void) => fail(new TypeError('x')),
    }
    r.callHook('onRefresh', () => thenable)
    await sleep(0)
    expect(logged).toEqual([
      expect.objectContaining({ code: 'HOOK_FAILED', hook: 'onRefresh', errorName: 'TypeError' }),
    ])
  })
})

describe('INVALID_PAYLOAD says what happens for each case', () => {
  const messageFor = async (spec: Parameters<typeof doc>[0]): Promise<string[]> => {
    const h = await startHarness(async (a) => a.put('paywall', doc(spec)))
    h.runtime.getInstance('paywall', { default: defaults })
    return h.logs.filter((l) => l.fields.code === 'INVALID_PAYLOAD').map((l) => l.message)
  }

  it('a failing locale: the locale is ignored for every arm and the experiment keeps serving', async () => {
    const [message] = await messageFor({
      state: 'live',
      control: arm('control', defaults, { es: { trialDays: 'x' } }),
      variations: [arm('slideshow', defaults, { es: { layout: 'y' } })],
    })
    expect(message).toContain('locale is ignored for every arm')
    expect(message).toContain('the experiment keeps serving')
    expect(message).not.toContain('is not served')
  })

  it('a failing base payload: the experiment is not served', async () => {
    const [message] = await messageFor({
      state: 'live',
      variations: [arm('slideshow', { layout: 1, trialDays: 7 })],
    })
    expect(message).toContain('the experiment is not served')
    expect(message).not.toContain('locale')
  })

  it('reports no locale problem for an experiment whose base payload fails', () => {
    const control = arm('control', defaults, { es: { trialDays: 'x' } })
    const bad = arm('slideshow', { layout: 1, trialDays: 7 }, { es: { layout: 'y' } })
    const document = doc({ state: 'live', control, variations: [bad] })
    const entry = {
      name: 'paywall',
      version: 'v',
      configVersion: 'c',
      experiments: document.experiments.map((experiment) => ({
        experiment,
        view: viewOf(experiment),
      })),
    }
    const check = (payload: unknown): boolean => matchesShape(defaults, payload as never)
    const { problems } = compileInstance('paywall', entry, check as never)
    expect(problems).toEqual([{ experiment: 'paywall-2026', variation: 'slideshow', kind: 'base' }])
    const withLocale = doc({
      state: 'live',
      control,
      variations: [arm('slideshow', defaults, { es: { layout: 'y' } })],
    })
    const localeEntry = {
      ...entry,
      experiments: withLocale.experiments.map((experiment) => ({
        experiment,
        view: viewOf(experiment),
      })),
    }
    expect(compileInstance('paywall', localeEntry, check as never).problems).toEqual([
      { experiment: 'paywall-2026', variation: 'control', kind: 'locale' },
    ])
  })
})

describe('onRefresh follows a successful refresh only', () => {
  it('a refused-only refresh reads the store cleanly and calls onRefresh', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    await h.adapter.put('paywall', bytesOf('{"formatVersion":2,"experiments":[{"__proto__":1}]}'))
    await h.clock.advance(INTERVAL)
    expect(h.lines('DOCUMENT_REFUSED')).toHaveLength(1)
    expect(h.refreshes).toHaveLength(1)
  })

  it('a refresh with a failed read applies the rest but does not call onRefresh; the next clean one does', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
      await a.put('search', doc({ name: 'ranking' }))
    })
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.adapter.put('search', doc({ name: 'ranking', state: 'live' }))
    h.adapter.readFaultFor = { name: 'search', fault: 'unreachable' }
    await h.clock.advance(INTERVAL)
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.refreshes).toEqual([])
    h.adapter.readFaultFor = undefined
    await h.clock.advance(INTERVAL)
    expect(h.refreshes).toEqual([{ changed: ['search'], removed: [] }])
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
  })
})

describe('the scheduling fallback timer', () => {
  it('is cleared by close', async () => {
    const inner = new FakeClock()
    let sets = 0
    const clock: Clock = {
      now: () => inner.now(),
      setTimeout: (callback, ms) => {
        if (++sets === 2) throw new Error('timer failed')
        return inner.setTimeout(callback, ms)
      },
      clearTimeout: (handle) => inner.clearTimeout(handle),
    }
    const spy = vi.spyOn(systemClock, 'clearTimeout')
    try {
      const runtime = await Runtime.start(
        { storage: controlledAdapter(), refreshIntervalMs: 60_000, ...quiet } as CreateOptions,
        { clock, random: () => 0.5 },
      )
      // The startup schedule used the first set; make the next schedule throw.
      await inner.advance(60_000)
      expect(sets).toBe(2)
      const before = spy.mock.calls.length
      await runtime.close()
      expect(spy.mock.calls.length).toBe(before + 1)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('an abandoned pass stops reading', () => {
  it('starts no further reads after its deadline', { timeout: BOUND }, async () => {
    const h = await startHarness(async (a) => {
      for (let i = 0; i < 20; i++) await a.put(`inst${String(i).padStart(2, '0')}`, doc())
    })
    for (let i = 0; i < 20; i++) {
      await h.adapter.put(`inst${String(i).padStart(2, '0')}`, doc({ state: 'live' }))
    }
    const original = h.adapter.read.bind(h.adapter)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    let count = 0
    h.adapter.read = async (key, options) => {
      count += 1
      await gate
      return original(key, options)
    }
    await h.clock.advance(INTERVAL)
    const started = count
    expect(started).toBeGreaterThan(0)
    expect(started).toBeLessThan(20)
    await h.clock.advance(DEADLINE)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(count).toBe(started)
  })
})
