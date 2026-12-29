import { describe, expect, it, vi } from 'vitest'
import { OpenChameleon } from '@/api/open-chameleon.js'
import { MAX_REFRESH_INTERVAL_MS, MAX_WAIT_MS, Runtime } from '@/runtime/runtime.js'
import type { ErrorInfo, LogFields, RefreshInfo } from '@/runtime/types.js'
import { control, slideshow } from '../helpers/management-kit.js'
import {
  backgroundHarness,
  bytesOf,
  controlledAdapter,
  doc,
  FakeClock,
  startHarness,
  type ControlledAdapter,
} from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const DEFAULT = { layout: 'classic', trialDays: 7 }
const NOT_READY_MESSAGE =
  'getVariation served a default before everything the store lists was loaded'

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }

/** A store holding one document, and `start`, which calls `createInBackground` over it. */
async function prepared(setup: 'live' | 'broken' | 'down' = 'live') {
  const adapter = controlledAdapter()
  await adapter.put('paywall', setup === 'broken' ? bytesOf('{not json') : doc({ state: 'live' }))
  if (setup === 'down') adapter.listFault = 'unreachable'
  const clock = new FakeClock()
  const logs: LogFields[] = []
  const record = (_m: string, f: LogFields): void => void logs.push(f)
  const start = (): Runtime =>
    Runtime.startInBackground(
      {
        storage: adapter,
        onExposure: () => undefined,
        logger: { info: record, warn: record, error: record },
      },
      { clock, random: () => 0.5 },
    )
  return { adapter, clock, logs, start }
}

/** The same, started. The first pass may have run by the time the caller has it. */
async function started(setup: 'live' | 'broken' | 'down' = 'live') {
  const t = await prepared(setup)
  return { ...t, chameleon: t.start() }
}

/** The outcome of a promise, readable while it is still pending. */
function watch(promise: Promise<void>): { state: string; error?: Error & { code?: string } } {
  const outcome: { state: string; error?: Error & { code?: string } } = { state: 'pending' }
  promise.then(
    () => void (outcome.state = 'resolved'),
    (error: Error) => void Object.assign(outcome, { state: 'rejected', error }),
  )
  return outcome
}

describe('createInBackground returns at once', () => {
  it('has called no store when it returns, so listeners on the next lines miss nothing', async () => {
    const p = await prepared('down')
    const t = { ...p, chameleon: p.start() }
    expect(t.adapter.calls.list).toBe(0)
    const errors: string[] = []
    t.chameleon.on('error', (info) => errors.push(info.code))
    await t.clock.advance(0)
    expect(t.adapter.calls.list).toBe(1)
    expect(errors).toEqual(['REFRESH_FAILED'])
    await t.chameleon.close()
  })

  it('from the public entry point too', async () => {
    const storage = controlledAdapter()
    const chameleon = OpenChameleon.createInBackground({ storage, logger: quiet })
    expect(storage.calls.list).toBe(0)
    await chameleon.waitUntilReady()
    expect(chameleon.status().ready).toBe(true)
    await chameleon.close()
  })
})

describe('before ready', () => {
  it('says ready false, lists no instance, and logs no INSTANCE_NOT_FOUND from getInstance', async () => {
    const p = await prepared()
    const list = p.adapter.list.bind(p.adapter)
    let answer = (): void => undefined
    p.adapter.list = async (prefix) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return list(prefix)
    }
    const t = { ...p, chameleon: p.start() }
    t.chameleon.getInstance('paywal', { default: DEFAULT })
    const written = t.chameleon.manage('written')
    await written.createExperiment({ name: 'w' }, control, [slideshow], [50, 50])
    await written.activateExperiment({ name: 'w' })
    expect(t.chameleon.status().ready).toBe(false)
    expect(t.chameleon.getAllInstances()).toEqual([])
    expect(t.chameleon.getActiveInstances()).toEqual([])
    expect(t.logs.map((l) => l.code)).not.toContain('INSTANCE_NOT_FOUND')
    answer()
    await t.clock.advance(0)
    // Once the store has answered, the name with no document is said.
    expect(t.logs.map((l) => l.code)).toContain('INSTANCE_NOT_FOUND')
    await t.chameleon.close()
  })

  it('the first getVariation logs NOT_READY once, as a warning that reaches error listeners', async () => {
    const t = await started('down')
    const errors: ErrorInfo[] = []
    t.chameleon.on('error', (info) => errors.push(info))
    const paywall = t.chameleon.getInstance('paywall', { default: DEFAULT })
    const other = t.chameleon.getInstance('other', { default: DEFAULT })
    expect(paywall.getVariation('u1')).toEqual({ data: DEFAULT, variation: null, experiment: null })
    // Nothing is delivered inside the request.
    expect(t.logs).toEqual([])
    paywall.getVariation('u2')
    other.getVariation('u3')
    await t.clock.advance(120_000)
    paywall.getVariation('u4')
    await settle()
    expect(errors.filter((e) => e.code === 'NOT_READY')).toEqual([
      { code: 'NOT_READY', level: 'warn', message: NOT_READY_MESSAGE },
    ])
    expect(t.logs.filter((l) => l.code === 'NOT_READY')).toHaveLength(1)
    await t.chameleon.close()
  })

  it('logs NOT_READY also when the store answered but nothing could be loaded', async () => {
    const t = await started('broken')
    await t.clock.advance(0)
    t.chameleon.getInstance('paywall', { default: DEFAULT }).getVariation('u1')
    await settle()
    expect(t.logs.map((l) => l.code)).toContain('NOT_READY')
    await t.chameleon.close()
  })

  it('logs no NOT_READY once ready, nor on an object from create', async () => {
    const t = await started()
    await t.clock.advance(0)
    t.chameleon.getInstance('nothing', { default: DEFAULT }).getVariation('u1')
    const created = await startHarness()
    created.chameleon.getInstance('nothing', { default: DEFAULT }).getVariation('u1')
    await settle()
    expect(t.logs.map((l) => l.code)).not.toContain('NOT_READY')
    expect(created.lines('NOT_READY')).toEqual([])
    await t.chameleon.close()
  })

  it('says nothing on an object from create: it is ready, even with nothing left to load', async () => {
    // A document that is listed and then gone when read: create resolves, and nothing is held.
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
      a.read = async () => ({ ok: false, kind: 'notFound' })
    })
    expect(h.chameleon.status().ready).toBe(true)
    h.chameleon.getInstance('paywall', { default: DEFAULT }).getVariation('u1')
    await settle()
    expect(h.lines('NOT_READY')).toEqual([])
    await h.chameleon.close()
  })

  it('a force throws FORCE_UNRESOLVED and says nothing', async () => {
    const t = await started()
    const paywall = t.chameleon.getInstance('paywall', { default: DEFAULT })
    expect(() =>
      paywall.getVariation('u', { force: { experiment: 'paywall-2026', variation: 'control' } }),
    ).toThrow(expect.objectContaining({ code: 'FORCE_UNRESOLVED' }))
    await settle()
    expect(t.logs.map((l) => l.code)).not.toContain('NOT_READY')
    await t.chameleon.close()
  })

  it('says once, not at every refresh, that onExposure is missing', async () => {
    const h = await backgroundHarness((a) => a.put('paywall', doc()), { onExposure: undefined })
    await h.clock.advance(5 * INTERVAL)
    expect(h.lines('EXPOSURES_NOT_RECORDED')).toHaveLength(1)
    await h.chameleon.close()
  })

  it('reads a document again that was read while it was being written', async () => {
    const p = await prepared()
    const read = p.adapter.read.bind(p.adapter)
    p.adapter.read = async () => {
      p.adapter.read = read
      return { ok: true, status: 'found', bytes: bytesOf('{"half'), version: 'half' }
    }
    const chameleon = p.start()
    await p.clock.advance(0)
    expect(chameleon.status().ready).toBe(false)
    // The listing shows the same version as before: that of the whole document.
    await p.clock.advance(INTERVAL)
    expect(chameleon.status().ready).toBe(true)
    await chameleon.close()
  })

  it('warns STORE_EMPTY when the only document was refused and then goes', async () => {
    const h = await backgroundHarness((a) => a.put('paywall', bytesOf('{not json')))
    expect(h.lines('STORE_EMPTY')).toEqual([])
    h.adapter.remove('paywall')
    await h.clock.advance(INTERVAL)
    expect(h.ready).toEqual([{ instances: [] }])
    expect(h.lines('STORE_EMPTY').map((l) => l.level)).toEqual(['warn'])
    await h.chameleon.close()
  })

  it('close stops everything: no store call, no event, no log line, no timer', async () => {
    const p = await prepared('down')
    const t = { ...p, chameleon: p.start() }
    const events: string[] = []
    for (const event of ['ready', 'change', 'refresh', 'error'] as const) {
      t.chameleon.on(event, () => events.push(event))
    }
    await t.chameleon.close()
    t.chameleon.getInstance('paywall', { default: DEFAULT }).getVariation('u1')
    await t.clock.advance(10 * INTERVAL)
    expect(t.adapter.calls.list).toBe(0)
    expect(events).toEqual([])
    expect(t.logs).toEqual([])
    expect(t.clock.pending).toBe(0)
  })

  it('close during the first pass: no read follows, no event, no log line', async () => {
    const p = await prepared()
    const t = { ...p, chameleon: p.start() }
    const list = t.adapter.list.bind(t.adapter)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    t.adapter.list = async (prefix) => {
      await gate
      return list(prefix)
    }
    const events: string[] = []
    t.chameleon.on('ready', () => events.push('ready')).on('error', () => events.push('error'))
    await t.clock.advance(0)
    await t.chameleon.close()
    release()
    await t.clock.advance(10 * INTERVAL)
    expect(t.adapter.calls.reads).toEqual([])
    expect(events).toEqual([])
    expect(t.logs).toEqual([])
    expect(t.clock.pending).toBe(0)
  })
})

describe('waitUntilReady', () => {
  it('resolves when ready turns true, however long that takes, and at once afterwards', async () => {
    const t = await started('down')
    const waiting = watch(t.chameleon.waitUntilReady())
    await t.clock.advance(20 * INTERVAL)
    expect(waiting.state).toBe('pending')
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    expect(waiting.state).toBe('resolved')
    await expect(t.chameleon.waitUntilReady({ timeoutMs: 1 })).resolves.toBeUndefined()
    await t.chameleon.close()
    await expect(t.chameleon.waitUntilReady()).resolves.toBeUndefined()
  })

  it('rejects after timeoutMs, saying why the store could not be read, and loading goes on', async () => {
    const t = await started('down')
    const waiting = watch(t.chameleon.waitUntilReady({ timeoutMs: 1000 }))
    await t.clock.advance(999)
    expect(waiting.state).toBe('pending')
    await t.clock.advance(1)
    expect(waiting.error).toMatchObject({
      name: 'StartupError',
      code: 'NOT_READY',
      message: expect.stringMatching(
        /^not ready after 1000 ms: the store could not be reached.*Loading goes on$/s,
      ) as unknown,
      cause: { code: 'STORE_UNREACHABLE' },
    })
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    expect(t.chameleon.status().ready).toBe(true)
    await t.chameleon.close()
  })

  it('names the document that holds it back when the store answered', async () => {
    const t = await started('broken')
    await t.clock.advance(0)
    const waiting = watch(t.chameleon.waitUntilReady({ timeoutMs: 5000 }))
    await t.clock.advance(5000)
    expect(waiting.error?.message).toMatch(
      /^not ready after 5000 ms: the document of instance 'paywall' is invalid: .* Loading goes on$/,
    )
    await t.chameleon.close()
  })

  it('clears its timer when it resolves and when close rejects it', async () => {
    const t = await started()
    const resolved = watch(t.chameleon.waitUntilReady({ timeoutMs: 60_000 }))
    await t.clock.advance(0)
    expect(resolved.state).toBe('resolved')
    expect(t.clock.pending).toBe(1) // the refresh timer alone
    await t.chameleon.close()

    const down = await started('down')
    const rejected = watch(down.chameleon.waitUntilReady({ timeoutMs: 60_000 }))
    const unbounded = watch(down.chameleon.waitUntilReady())
    await down.clock.advance(0)
    await down.chameleon.close()
    await settle()
    for (const outcome of [rejected, unbounded]) {
      expect(outcome.error).toMatchObject({
        code: 'CLOSED',
        message: 'close() was called before the experiments were loaded',
      })
    }
    expect(down.clock.pending).toBe(0)
    await expect(down.chameleon.waitUntilReady()).rejects.toThrow('close() was called')
  })

  it('after close, a loop that tries again lets timers and signals run', async () => {
    const t = await started('down')
    await t.chameleon.close()
    let tries = 0
    let stop = false
    const loop = async (): Promise<void> => {
      while (!stop && tries < 10_000) {
        await t.chameleon.waitUntilReady().catch(() => (tries += 1))
      }
    }
    const looping = loop()
    await settle()
    await settle()
    stop = true
    await looping
    expect(tries).toBeGreaterThan(0)
    expect(tries).toBeLessThan(10_000)
  })

  it('gives the reason of the last pass, not of the first', async () => {
    const t = await started('broken')
    t.adapter.listFault = 'unreachable'
    await t.clock.advance(0)
    const waiting = watch(t.chameleon.waitUntilReady({ timeoutMs: 2 * INTERVAL }))
    t.adapter.listFault = undefined
    await t.clock.advance(2 * INTERVAL)
    expect(waiting.error?.message).toContain("the document of instance 'paywall' is invalid")
    await t.chameleon.close()
  })

  it('an emptied store before ready is not ready, and the reason says so', async () => {
    const h = await backgroundHarness(async (a) => {
      await a.put('alpha', doc())
      await a.put('beta', bytesOf('{not json'))
    })
    h.adapter.remove('alpha')
    h.adapter.remove('beta')
    await h.clock.advance(INTERVAL)
    const waiting = watch(h.chameleon.waitUntilReady({ timeoutMs: 1 }))
    await h.clock.advance(1)
    expect(h.lines('STORE_EMPTY').map((l) => l.level)).toEqual(['error'])
    expect(waiting.error?.message).toBe(
      'not ready after 1 ms: the store lists no instance document although this server holds some. Loading goes on',
    )
    await h.chameleon.close()
  })

  it('takes a timeoutMs from 1 to 2^31 - 1 and rejects any other with a RangeError', async () => {
    const t = await started()
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 31, '5' as never]) {
      await expect(t.chameleon.waitUntilReady({ timeoutMs }), String(timeoutMs)).rejects.toThrow(
        RangeError,
      )
    }
    const waiting = watch(t.chameleon.waitUntilReady({ timeoutMs: 2 ** 31 - 1 }))
    await t.clock.advance(0)
    expect(waiting.state).toBe('resolved')
    await t.chameleon.close()
  })

  it('holds the process while one of two waits is pending, and not after the last settles', async () => {
    const t = await started('down')
    await t.clock.advance(0)
    expect(t.clock.held).toBe(0) // the refresh timer holds nothing
    const timed = watch(t.chameleon.waitUntilReady({ timeoutMs: 1000 }))
    const unbounded = watch(t.chameleon.waitUntilReady())
    expect(t.clock.held).toBe(1)
    await t.clock.advance(1000)
    expect([timed.state, unbounded.state]).toEqual(['rejected', 'pending'])
    expect(t.clock.held).toBe(1)
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    expect(unbounded.state).toBe('resolved')
    expect(t.clock.held).toBe(0)
    await t.chameleon.waitUntilReady()
    expect(t.clock.held).toBe(0)
    await t.chameleon.close()
  })

  it('a ready listener that waits holds the process, until it is told, removed or closed', async () => {
    const t = await started('down')
    await t.clock.advance(0)
    const listener = vi.fn()
    t.chameleon.on('ready', listener)
    expect(t.clock.held).toBe(1)
    t.chameleon.off('ready', listener)
    expect(t.clock.held).toBe(0)
    t.chameleon.on('ready', listener).on('error', vi.fn())
    expect(t.clock.held).toBe(1)
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(t.clock.held).toBe(0)
    await t.chameleon.close()
    const down = await started('down')
    down.chameleon.on('ready', listener)
    await down.chameleon.close()
    expect(down.clock.held).toBe(0)
  })

  it('create holds the process while it loads, and not after', async () => {
    const adapter = controlledAdapter()
    let answer = (): void => undefined
    const list = adapter.list.bind(adapter)
    adapter.list = async (prefix) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return list(prefix)
    }
    const clock = new FakeClock()
    const starting = Runtime.start(
      { storage: adapter, logger: quiet },
      { clock, random: () => 0.5 },
    )
    await settle()
    expect(clock.held).toBe(1)
    answer()
    const chameleon = await starting
    expect(clock.held).toBe(0)
    await chameleon.close()
  })

  it('resolves for one who waits when a ready listener closes the object', async () => {
    const t = await started('down')
    await t.clock.advance(0)
    t.chameleon.on('refresh', () => undefined).on('ready', () => void t.chameleon.close())
    const waiting = watch(t.chameleon.waitUntilReady())
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    expect(waiting.state).toBe('resolved')
  })

  it('closed by the listener told that onExposure is missing: nothing is loaded after that', async () => {
    const adapter = controlledAdapter()
    await adapter.put('paywall', doc({ state: 'live' }))
    const chameleon = Runtime.startInBackground(
      { storage: adapter, logger: quiet },
      { clock: new FakeClock(), random: () => 0.5 },
    )
    chameleon.on('error', () => void chameleon.close())
    const waiting = watch(chameleon.waitUntilReady())
    await settle()
    expect(waiting.state).toBe('rejected')
    expect(chameleon.status()).toEqual({ ready: false, lastGoodRefreshAt: null, instances: [] })
  })

  it('closed by a listener in the pass that made it ready: resolves, or rejects if not ready yet', async () => {
    const closing = async (code: string, fill: (a: ControlledAdapter) => Promise<void>) => {
      const h = await backgroundHarness(async (a) => {
        await a.put('alpha', doc({ state: 'live' }))
        await a.put('beta', bytesOf('{not json'))
      })
      h.chameleon.on('error', (info) => void (info.code === code && h.chameleon.close()))
      const waiting = watch(h.chameleon.waitUntilReady())
      await fill(h.adapter)
      h.chameleon.getInstance('beta', { default: { other: 1 } })
      await h.clock.advance(INTERVAL)
      return { waiting, ready: h.chameleon.status().ready }
    }
    // The line about a document that is gone comes after ready.
    const removed = await closing('INSTANCE_REMOVED', async (a) => {
      a.remove('alpha')
      await a.put('beta', doc())
    })
    expect([removed.waiting.state, removed.ready]).toEqual(['resolved', true])
    // The line about a payload the code refuses comes before it.
    const refused = await closing('INVALID_PAYLOAD', (a) => a.put('beta', doc({ state: 'live' })))
    expect([refused.waiting.state, refused.ready]).toEqual(['rejected', false])
    expect(refused.waiting.error?.code).toBe('CLOSED')
  })

  it('closed by an error listener while it loads: not ready, and the wait rejects', async () => {
    const t = await started('down')
    await t.clock.advance(0)
    t.chameleon.on('error', () => void t.chameleon.close())
    const waiting = watch(t.chameleon.waitUntilReady())
    t.adapter.listFault = undefined
    await t.adapter.put('broken', bytesOf('nonsense'))
    await t.clock.advance(INTERVAL)
    expect(waiting.state).toBe('rejected')
    expect(t.chameleon.status().ready).toBe(false)
  })

  it('holds nothing once close has rejected the waits', async () => {
    const t = await started('down')
    const waits = [t.chameleon.waitUntilReady({ timeoutMs: 1000 }), t.chameleon.waitUntilReady()]
    const outcomes = waits.map(watch)
    await t.chameleon.close()
    await settle()
    expect(outcomes.map((o) => o.state)).toEqual(['rejected', 'rejected'])
    expect(t.clock.held).toBe(0)
  })

  it('without timeoutMs keeps holding past the longest timer', async () => {
    const adapter = controlledAdapter()
    adapter.listFault = 'unreachable'
    const clock = new FakeClock()
    const chameleon = Runtime.startInBackground(
      { storage: adapter, logger: quiet, refreshIntervalMs: MAX_REFRESH_INTERVAL_MS },
      { clock, random: () => 0.5 },
    )
    const waiting = watch(chameleon.waitUntilReady())
    await clock.advance(MAX_WAIT_MS + 1)
    expect(waiting.state).toBe('pending')
    expect(clock.held).toBe(1)
    await chameleon.close()
  })
})

describe('on and off', () => {
  it('calls several listeners in the order added, and one added twice once', async () => {
    const h = await startHarness((a) => a.put('paywall', doc()))
    const calls: string[] = []
    const first = (): void => void calls.push('first')
    const second = (): void => void calls.push('second')
    expect(h.chameleon.on('refresh', first).on('refresh', second).on('refresh', first)).toBe(
      h.chameleon,
    )
    await h.clock.advance(INTERVAL)
    expect(calls).toEqual(['first', 'second'])
    expect(h.chameleon.off('refresh', first)).toBe(h.chameleon)
    await h.clock.advance(INTERVAL)
    expect(calls).toEqual(['first', 'second', 'second'])
    await h.chameleon.close()
  })

  it('calls no listener that an earlier one removed, nor any after one that closes', async () => {
    const h = await startHarness((a) => a.put('paywall', doc()))
    const removed = vi.fn()
    const after = vi.fn()
    h.chameleon
      .on('change', () => void h.chameleon.off('change', removed))
      .on('change', removed)
      .on('refresh', () => void h.chameleon.close())
      .on('refresh', after)
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    expect(h.changes).toHaveLength(1)
    expect(h.refreshes).toHaveLength(1)
    expect(removed).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
  })

  it('refuses an unknown event and a listener that is not a function with a TypeError', async () => {
    const h = await startHarness()
    for (const method of ['on', 'off'] as const) {
      for (const event of ['start', 'toString', '__proto__', undefined]) {
        const add = () => h.chameleon[method](event as never, () => undefined)
        expect(add).toThrow(TypeError)
        expect(add).toThrow("the event must be 'ready', 'change', 'refresh' or 'error'")
      }
      expect(() => h.chameleon[method]('ready', 'f' as never)).toThrow(TypeError)
    }
    await h.chameleon.close()
  })

  it('an error nobody listens to throws nowhere', async () => {
    const t = await started('down')
    const waiting = watch(t.chameleon.waitUntilReady())
    await t.clock.advance(0)
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    expect(waiting.state).toBe('resolved')
    expect(t.logs.map((l) => l.code)).toContain('REFRESH_FAILED')
    await t.chameleon.close()
  })

  it('an async listener is not waited for, and one that rejects stops no other', async () => {
    const h = await startHarness((a) => a.put('paywall', doc()))
    const calls: string[] = []
    h.chameleon
      .on('refresh', () => new Promise(() => undefined))
      .on('refresh', () => Promise.reject(new Error('down')))
      .on('refresh', () => {
        throw new Error('down')
      })
      .on('refresh', () => calls.push('last'))
    await h.clock.advance(INTERVAL)
    await h.clock.advance(INTERVAL)
    expect(calls).toEqual(['last', 'last'])
    expect(h.lines('LISTENER_FAILED').length).toBeGreaterThan(0)
    await h.chameleon.close()
  })
})

describe('ready', () => {
  it('fires once with the loaded instances, when status().ready turns true', async () => {
    const h = await backgroundHarness(async (a) => {
      await a.put('paywall', doc({ state: 'live' }))
      a.listFault = 'unreachable'
    })
    expect(h.ready).toEqual([])
    h.adapter.listFault = undefined
    await h.clock.advance(5 * INTERVAL)
    expect(h.ready).toEqual([{ instances: h.chameleon.status().instances }])
    await h.chameleon.close()
  })

  it('tells a late listener once, and never inside on', async () => {
    const h = await startHarness((a) => a.put('paywall', doc()))
    const calls: unknown[] = []
    const listener = (info: unknown): void => void calls.push(info)
    h.chameleon.on('ready', listener)
    expect(calls).toEqual([])
    h.chameleon.on('ready', listener)
    await h.clock.advance(3 * INTERVAL)
    h.chameleon.on('ready', listener)
    await settle()
    expect(calls).toEqual([h.ready[0]])
    expect(Object.isFrozen(h.ready[0])).toBe(true)
    expect(Object.isFrozen(h.ready[0]?.instances)).toBe(true)
    await h.chameleon.close()
  })

  it('tells a listener that was added inside a ready listener once', async () => {
    const t = await started('down')
    await t.clock.advance(0)
    const inner = vi.fn()
    t.chameleon.on('ready', () => void t.chameleon.on('ready', inner))
    t.adapter.listFault = undefined
    await t.clock.advance(INTERVAL)
    await settle()
    expect(inner).toHaveBeenCalledTimes(1)
    await t.chameleon.close()
  })

  it('tells no late listener that was removed, even if added again, or after close', async () => {
    const h = await startHarness()
    let calls = 0
    const listener = (): void => void (calls += 1)
    h.chameleon.on('ready', listener).off('ready', listener)
    await settle()
    expect(calls).toBe(0)
    h.chameleon.on('ready', listener).off('ready', listener).on('ready', listener)
    await settle()
    expect(calls).toBe(1)
    h.chameleon.on('ready', () => void (calls += 1))
    await h.chameleon.close()
    await settle()
    expect(calls).toBe(1)
  })
})

describe('change and refresh', () => {
  async function watched(h: Awaited<ReturnType<typeof startHarness>>) {
    const order: [string, RefreshInfo][] = []
    h.chameleon
      .on('refresh', (info) => order.push(['refresh', info]))
      .on('change', (info) => order.push(['change', info]))
    return order
  }

  it('change fires, before refresh, only for a refresh that changed what is served', async () => {
    const h = await startHarness((a) => a.put('paywall', doc()))
    const order = await watched(h)
    await h.clock.advance(INTERVAL)
    expect(order).toEqual([['refresh', { changed: [], removed: [] }]])
    order.length = 0
    await h.adapter.put('search', doc())
    h.adapter.remove('paywall')
    await h.clock.advance(INTERVAL)
    const info = { changed: ['search'], removed: ['paywall'] }
    expect(order).toEqual([
      ['change', info],
      ['refresh', info],
    ])
    await h.chameleon.close()
  })

  it('hands out lists that no listener can change for another', async () => {
    const h = await startHarness((a) => a.put('paywall', doc()))
    h.chameleon.on('change', (info) => {
      ;(info.changed as string[]).length = 0
    })
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    expect(h.refreshes).toEqual([{ changed: ['paywall'], removed: [] }])
    await h.chameleon.close()
  })

  it('says nothing about a partial load; the load that made it ready is ready, not change', async () => {
    const h = await backgroundHarness(async (a) => {
      await a.put('paywall', doc({ state: 'live' }))
      await a.put('search', doc())
      a.readFaultFor = { name: 'search', fault: 'unreachable' }
    })
    expect(h.chameleon.status().ready).toBe(false)
    h.adapter.readFaultFor = undefined
    await h.clock.advance(INTERVAL)
    expect(h.ready.map((info) => info.instances.map((i) => i.name))).toEqual([
      ['paywall', 'search'],
    ])
    expect(h.changes).toEqual([])
    await h.adapter.put('search', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    expect(h.changes).toEqual([{ changed: ['search'], removed: [] }])
    await h.chameleon.close()
  })

  it('a pass with a failed read fires change for what it applied, and no refresh', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
      await a.put('search', doc())
    })
    const order = await watched(h)
    await h.adapter.put('paywall', doc({ name: 'next' }))
    await h.adapter.put('search', doc({ name: 'next' }))
    h.adapter.readFaultFor = { name: 'search', fault: 'unreachable' }
    await h.clock.advance(INTERVAL)
    expect(order).toEqual([['change', { changed: ['paywall'], removed: [] }]])
    await h.chameleon.close()
  })

  it('the first listing that answers is no refresh; the pass that makes it ready later is', async () => {
    const h = await backgroundHarness((a) => a.put('paywall', bytesOf('{not json')))
    expect([h.ready.length, h.refreshes.length, h.changes.length]).toEqual([0, 0, 0])
    await h.adapter.put('paywall', doc())
    await h.clock.advance(INTERVAL)
    expect([h.ready.length, h.refreshes.length, h.changes.length]).toEqual([1, 1, 0])
    await h.chameleon.close()
  })
})

describe('the error events of create', () => {
  it('keeps what was logged while loading for a listener added on the line after await', async () => {
    const chameleon = await OpenChameleon.create({ storage: controlledAdapter(), logger: quiet })
    const codes: string[] = []
    chameleon.on('error', (info) => codes.push(info.code))
    expect(codes).toEqual([])
    await settle()
    expect(codes).toEqual(['EXPOSURES_NOT_RECORDED', 'STORE_EMPTY'])
    await chameleon.close()
  })

  it('writes the log lines of the load at once, not held', async () => {
    const codes: string[] = []
    const record = (_m: string, f: LogFields): void => void codes.push(f.code)
    const chameleon = await OpenChameleon.create({
      storage: controlledAdapter(),
      logger: { info: record, warn: record, error: record },
    })
    expect(codes).toEqual(['EXPOSURES_NOT_RECORDED', 'STORE_EMPTY'])
    await chameleon.close()
  })

  it('delivers nothing held after close', async () => {
    const chameleon = await OpenChameleon.create({ storage: controlledAdapter(), logger: quiet })
    const codes: string[] = []
    chameleon.on('error', (info) => codes.push(info.code))
    await chameleon.close()
    await settle()
    expect(codes).toEqual([])
  })
})

describe('the types of on', () => {
  it('gives each listener the payload of its event', async () => {
    const h = await startHarness()
    h.chameleon
      .on('ready', (info) => info.instances.map((i) => i.configVersion))
      .on('change', (info) => info.changed.concat(info.removed))
      .on('error', (info) => info.message)
    // @ts-expect-error there is no such event
    expect(() => h.chameleon.on('start', () => undefined)).toThrow(TypeError)
    // @ts-expect-error `ready` carries no `changed`
    h.chameleon.on('ready', (info) => info.changed)
    await h.chameleon.close()
  })
})
