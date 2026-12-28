import { describe, expect, it } from 'vitest'
import { StartupError } from '@/core/errors.js'
import { Runtime } from '@/runtime/runtime.js'
import {
  bytesOf,
  controlledAdapter,
  doc,
  FakeClock,
  startHarness,
  OLD_FORMAT_ADVICE,
} from '../helpers/runtime-kit.js'

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(StartupError)
  return (error as StartupError).code
}

describe('create() rejects with a StartupError when the store cannot be used', () => {
  it('STORE_UNREACHABLE when the listing says unreachable, failed, or throws', async () => {
    for (const fault of ['unreachable', 'failed', 'throw'] as const) {
      expect(await codeOf(startHarness(async (a) => void (a.listFault = fault))), fault).toBe(
        'STORE_UNREACHABLE',
      )
    }
  })

  it('STORE_UNREACHABLE says a folder may be missing, without naming any location', async () => {
    const start = startHarness(async (a) => void (a.listFault = 'unreachable'))
    await expect(start).rejects.toThrow(
      'the store could not be reached or read: check the bucket name and region, or that the folder exists (the file adapter never creates its folder)',
    )
  })

  it('STORE_UNREACHABLE when reading a document is unreachable or fails', async () => {
    for (const fault of ['unreachable', 'failed', 'throw'] as const) {
      const start = startHarness(async (a) => {
        await a.put('paywall', doc())
        a.readFault = fault
      })
      expect(await codeOf(start), fault).toBe('STORE_UNREACHABLE')
    }
  })

  it('STORE_ACCESS_DENIED when the listing or a read is refused', async () => {
    expect(await codeOf(startHarness(async (a) => void (a.listFault = 'accessDenied')))).toBe(
      'STORE_ACCESS_DENIED',
    )
    const start = startHarness(async (a) => {
      await a.put('paywall', doc())
      a.readFault = 'accessDenied'
    })
    expect(await codeOf(start)).toBe('STORE_ACCESS_DENIED')
  })

  it('UNKNOWN_FORMAT_VERSION for a document with a newer major format', async () => {
    const start = startHarness(async (a) => {
      await a.put('paywall', bytesOf('{"formatVersion":3,"experiments":[]}'))
    })
    expect(await codeOf(start)).toBe('UNKNOWN_FORMAT_VERSION')
  })

  it('tells the owner of a document from an earlier release to keep it, never to delete it', async () => {
    const start = startHarness(async (a) => {
      await a.put('paywall', bytesOf('{"formatVersion":1,"experiments":[]}'))
    })
    await expect(start).rejects.toMatchObject({
      code: 'UNKNOWN_FORMAT_VERSION',
      message: `the document of instance 'paywall' has a format version that ${OLD_FORMAT_ADVICE}`,
    })
  })

  it('INVALID_DOCUMENT for bytes that are not JSON, a broken rule, or an oversize document', async () => {
    const broken = [
      bytesOf('{not json'),
      bytesOf('{"formatVersion":2,"experiments":[{"name":"Bad Name"}]}'),
      bytesOf('{"formatVersion":2,"experiments":[{"__proto__":{}}]}'),
    ]
    for (const bytes of broken) {
      expect(await codeOf(startHarness(async (a) => a.put('paywall', bytes)))).toBe(
        'INVALID_DOCUMENT',
      )
    }
    // The adapter stops reading past the ceiling.
    const big = startHarness(async (a) => a.put('paywall', doc()), { maxDocumentBytes: 100 })
    expect(await codeOf(big)).toBe('INVALID_DOCUMENT')
    // An adapter that ignores the ceiling is caught by the parse.
    const ignoring = startHarness(
      async (a) => a.put('paywall', doc()),
      { maxDocumentBytes: 100 },
      { ignoreMaxBytes: true },
    )
    expect(await codeOf(ignoring)).toBe('INVALID_DOCUMENT')
  })

  it('names the instance but never the document in the message', async () => {
    const error = await startHarness(async (a) =>
      a.put('paywall', bytesOf('{"formatVersion":2,"experiments":[{"__proto__":"SECRET-VALUE"}]}')),
    ).catch((e: unknown) => e as Error)
    expect((error as Error).message).toContain("'paywall'")
    expect((error as Error).message).not.toContain('SECRET-VALUE')
  })

  it('leaves no timer behind when it rejects, and reads nothing after', async () => {
    const adapter = controlledAdapter()
    adapter.listFault = 'unreachable'
    const clock = new FakeClock()
    await expect(Runtime.start({ storage: adapter }, { clock })).rejects.toBeInstanceOf(
      StartupError,
    )
    expect(clock.pending).toBe(0)
    await clock.advance(10 * 60_000)
    expect(adapter.calls.list).toBe(1)
  })

  it('refuses options that make no sense', async () => {
    const adapter = controlledAdapter()
    await expect(Runtime.start({ storage: undefined as never })).rejects.toThrow(TypeError)
    await expect(Runtime.start({ storage: adapter, refreshIntervalMs: 0 })).rejects.toThrow(
      RangeError,
    )
    await expect(Runtime.start({ storage: adapter, maxDocumentBytes: 1.5 })).rejects.toThrow(
      RangeError,
    )
  })
})

describe('the longest refresh interval', () => {
  const CEILING = Math.floor((2 ** 31 - 1) / 3)

  it('is accepted at the ceiling, and the deadline and refresh timers it sets are ones Node can hold', async () => {
    // While the startup listing is held, the only pending timer is the pass deadline.
    const adapter = controlledAdapter()
    const realList = adapter.list.bind(adapter)
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    adapter.list = async (prefix) => {
      await held
      return realList(prefix)
    }
    const clock = new FakeClock()
    const starting = Runtime.start(
      { storage: adapter, refreshIntervalMs: CEILING, onExposure: () => undefined },
      { clock, random: () => 0.5 },
    )
    await clock.advance(0)
    expect(clock.pending).toBe(1)
    expect(clock.nextDelay).toBe(3 * CEILING)
    expect(clock.nextDelay).toBeLessThanOrEqual(2 ** 31 - 1)
    release()
    const runtime = await starting
    expect(clock.pending).toBe(1)
    expect(clock.nextDelay).toBeLessThanOrEqual(2 ** 31 - 1)
    await runtime.close()
  })

  it('is refused one above the ceiling, with a RangeError that names it', async () => {
    const adapter = controlledAdapter()
    const refused = Runtime.start({ storage: adapter, refreshIntervalMs: CEILING + 1 })
    await expect(refused).rejects.toThrow(RangeError)
    await expect(refused).rejects.toThrow(String(CEILING))
    expect(adapter.calls.list).toBe(0)
  })
})

describe('create() resolves once the configuration is in memory', () => {
  it('loads every instance, drops nothing it should keep, and calls onStart once with names and configVersion', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc({ state: 'live' }))
      await a.put('onboarding', doc({ name: 'welcome' }))
    })
    expect(h.chameleon.getAllInstances()).toEqual(['onboarding', 'paywall'])
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
    expect(h.starts).toHaveLength(1)
    const names = h.starts[0]?.instances.map((i) => i.name)
    expect(names).toEqual(['onboarding', 'paywall'])
    for (const { configVersion } of h.starts[0]?.instances ?? []) {
      expect(configVersion).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(h.clock.pending).toBe(1)
  })

  it('starts with no experiments when the store is empty', async () => {
    const h = await startHarness()
    expect(h.chameleon.getAllInstances()).toEqual([])
    expect(h.starts).toEqual([{ instances: [] }])
  })

  it('ignores listed files that are not instance documents', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
    })
    expect(h.adapter.calls.reads).toEqual(['paywall.json'])
  })

  it('logs EXPOSURES_NOT_RECORDED once, and calls onError, when onExposure is missing', async () => {
    const h = await startHarness(undefined, { onExposure: undefined })
    expect(h.lines('EXPOSURES_NOT_RECORDED')).toHaveLength(1)
    expect(h.logs[0]?.level).toBe('warn')
    expect(h.errors.map((e) => e.code)).toEqual(['EXPOSURES_NOT_RECORDED', 'STORE_EMPTY'])
    const quiet = await startHarness((a) => a.put('paywall', doc()))
    expect(quiet.logs).toEqual([])
  })

  it('calls onStart after the first load and before create resolves, and survives an onStart that throws', async () => {
    const order: string[] = []
    const h = await startHarness(undefined, {
      onStart: () => {
        order.push('onStart')
        throw new Error('boom')
      },
    })
    order.push('resolved')
    expect(order).toEqual(['onStart', 'resolved'])
    const failed = h.lines('HOOK_FAILED')
    expect(failed).toHaveLength(1)
    expect(failed[0]?.fields).toMatchObject({ hook: 'onStart', errorName: 'Error' })
    expect(h.errors.map((e) => e.code)).not.toContain('HOOK_FAILED')
  })

  it('writes the first lines to the console when no logger is given', async () => {
    const seen: unknown[][] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => void seen.push(args)
    try {
      const adapter = controlledAdapter()
      const runtime = await Runtime.start({ storage: adapter }, { clock: new FakeClock() })
      await runtime.close()
    } finally {
      console.warn = original
    }
    expect(seen.map((line) => line[1])).toMatchObject([
      { code: 'EXPOSURES_NOT_RECORDED' },
      { code: 'STORE_EMPTY' },
    ])
  })
})
