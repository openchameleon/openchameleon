import { describe, expect, it } from 'vitest'
import { arm, bytesOf, doc, startHarness } from '../helpers/runtime-kit.js'
import type { ControlledAdapter } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const SECRET = 'SECRET-PAYLOAD-9'

const live = () => doc({ state: 'live' })
const defaults = { layout: 'classic', trialDays: 7 }

describe('failure drill: the store goes down', () => {
  it('logs REFRESH_FAILED once per streak, CONFIG_STALE after 10 intervals then hourly, CONFIG_RECOVERED once', async () => {
    const h = await startHarness(async (a) => a.put('paywall', live()))
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    const served = instance.view()
    h.adapter.listFault = 'unreachable'

    await h.clock.advance(INTERVAL)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.lines('REFRESH_FAILED')[0]).toMatchObject({
      level: 'warn',
      fields: { code: 'REFRESH_FAILED', error: 'unreachable' },
    })
    expect(h.errors).toEqual([expect.objectContaining({ code: 'REFRESH_FAILED', level: 'warn' })])

    await h.clock.advance(8 * INTERVAL)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.lines('CONFIG_STALE')).toHaveLength(0)

    await h.clock.advance(INTERVAL)
    const stale = h.lines('CONFIG_STALE')
    expect(stale).toHaveLength(1)
    expect(stale[0]).toMatchObject({ level: 'error', fields: { ageMs: 10 * INTERVAL } })

    await h.clock.advance(3_600_000 - 2 * INTERVAL)
    expect(h.lines('CONFIG_STALE')).toHaveLength(1)
    await h.clock.advance(INTERVAL)
    await h.clock.advance(INTERVAL)
    expect(h.lines('CONFIG_STALE')).toHaveLength(2)

    // Serving never stopped, and the snapshot is the one from before the failure.
    expect(instance.view()).toBe(served)
    expect(h.refreshes).toEqual([])
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(0)

    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL)
    const recovered = h.lines('CONFIG_RECOVERED')
    expect(recovered).toHaveLength(1)
    expect(recovered[0]?.level).toBe('info')
    expect(recovered[0]?.fields.staleMs).toBeGreaterThan(3_600_000)
    expect(h.refreshes).toHaveLength(1)
    await h.clock.advance(5 * INTERVAL)
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    // Only warn and error lines reach onError: two stale lines, one REFRESH_FAILED.
    expect(h.errors.map((e) => e.code)).toEqual(['REFRESH_FAILED', 'CONFIG_STALE', 'CONFIG_STALE'])
  })

  it('starts a new streak, with a new REFRESH_FAILED, after a recovery', async () => {
    const h = await startHarness(undefined, {}, {})
    h.adapter.listFault = 'failed'
    await h.clock.advance(INTERVAL)
    h.adapter.listFault = undefined
    await h.clock.advance(2 * INTERVAL)
    h.adapter.listFault = 'throw'
    await h.clock.advance(INTERVAL)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(2)
    expect(h.lines('REFRESH_FAILED')[1]?.fields.error).toBe('failed')
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
  })

  it('applies the documents that were read when another read fails: the failing one keeps its last good copy', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
      await a.put('search', doc({ name: 'ranking' }))
    })
    await h.adapter.put('paywall', live())
    await h.adapter.put('search', doc({ name: 'ranking', state: 'live' }))
    h.adapter.readFaultFor = { name: 'search', fault: 'unreachable' }
    await h.clock.advance(INTERVAL)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.chameleon.getAllInstances()).toEqual(['paywall', 'search'])
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
    expect(h.refreshes).toEqual([])
    h.adapter.readFaultFor = undefined
    await h.clock.advance(INTERVAL)
    expect(h.refreshes).toHaveLength(1)
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall', 'search'])
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
  })

  it('counts a thrown adapter as failed', async () => {
    const h = await startHarness()
    h.adapter.readFault = 'throw'
    await h.adapter.put('paywall', doc())
    await h.clock.advance(INTERVAL)
    expect(h.lines('REFRESH_FAILED')[0]?.fields.error).toBe('failed')
  })
})

describe('failure drill: a corrupt document', () => {
  const corrupt = bytesOf(
    `{"formatVersion":2,"experiments":[{"name":"x","__proto__":"${SECRET}"}]}`,
  )

  it('refuses it, keeps serving the last good copy and logs DOCUMENT_REFUSED without the bytes', async () => {
    const h = await startHarness(async (a) => a.put('paywall', live()))
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    const served = instance.view()
    await h.adapter.put('paywall', corrupt)
    await h.clock.advance(INTERVAL)
    expect(instance.view()).toBe(served)
    const lines = h.lines('DOCUMENT_REFUSED')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: 'error',
      fields: { code: 'DOCUMENT_REFUSED', instance: 'paywall', check: 'forbiddenKey' },
    })
    expect(lines[0]?.fields).not.toHaveProperty('sizeBytes')
    expect(h.errors).toEqual([
      expect.objectContaining({ code: 'DOCUMENT_REFUSED', level: 'error', instance: 'paywall' }),
    ])
    expect(JSON.stringify([h.logs, h.errors])).not.toContain(SECRET)
    // The refresh itself read the store: onRefresh is called, nothing changed.
    expect(h.refreshes).toEqual([{ changed: [], removed: [] }])
  })

  it('counts a refused document as an interval without a successful refresh: CONFIG_STALE after 10', async () => {
    const h = await startHarness(async (a) => a.put('paywall', live()))
    await h.adapter.put('paywall', corrupt)
    await h.clock.advance(9 * INTERVAL)
    expect(h.lines('CONFIG_STALE')).toHaveLength(0)
    await h.clock.advance(INTERVAL)
    expect(h.lines('CONFIG_STALE')).toHaveLength(1)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(0)
    // A repaired document ends the streak without a CONFIG_RECOVERED (the store never failed).
    await h.adapter.put('paywall', doc({ state: 'archived' }))
    await h.clock.advance(INTERVAL)
    await h.clock.advance(INTERVAL)
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(0)
    expect(h.lines('CONFIG_STALE')).toHaveLength(1)
  })

  it('applies the valid documents of the same refresh', async () => {
    const h = await startHarness(async (a) => a.put('paywall', live()))
    await h.adapter.put('paywall', corrupt)
    await h.adapter.put('search', doc({ name: 'ranking' }))
    await h.clock.advance(INTERVAL)
    expect(h.chameleon.getAllInstances()).toEqual(['paywall', 'search'])
    expect(h.refreshes).toEqual([{ changed: ['search'], removed: [] }])
  })

  it('refuses a document that is new and invalid, and never serves it', async () => {
    const h = await startHarness()
    await h.adapter.put('paywall', corrupt)
    await h.clock.advance(INTERVAL)
    expect(h.chameleon.getAllInstances()).toEqual([])
    expect(h.lines('DOCUMENT_REFUSED')).toHaveLength(1)
  })
})

describe('failure drill: an oversize document', () => {
  it('is refused by the adapter at the ceiling, with the ceiling in the line', async () => {
    const h = await startHarness(async (a) => a.put('paywall', live()), {
      maxDocumentBytes: 3000,
    })
    const big = doc({ state: 'live', control: arm('control', { text: 'x'.repeat(4000) }) })
    const served = h.runtime.getInstance('paywall', { default: defaults }).view()
    await h.adapter.put('paywall', big)
    await h.clock.advance(INTERVAL)
    const [line] = h.lines('DOCUMENT_REFUSED')
    expect(line?.fields).toMatchObject({
      instance: 'paywall',
      check: 'size',
      maxDocumentBytes: 3000,
    })
    expect(h.runtime.getInstance('paywall', { default: defaults }).view()).toBe(served)
    expect(h.errors.map((e) => e.code)).toEqual(['DOCUMENT_REFUSED'])
  })

  it('carries the size too when the adapter let the bytes through', async () => {
    const h = await startHarness(
      async (a) => a.put('paywall', live()),
      { maxDocumentBytes: 3000 },
      { ignoreMaxBytes: true },
    )
    const big = doc({ state: 'live', control: arm('control', { text: 'x'.repeat(4000) }) })
    await h.adapter.put('paywall', big)
    await h.clock.advance(INTERVAL)
    const [line] = h.lines('DOCUMENT_REFUSED')
    expect(line?.fields.check).toBe('size')
    expect(line?.fields.sizeBytes).toBeGreaterThan(4000)
    expect(line?.fields.maxDocumentBytes).toBe(3000)
  })
})

describe('hooks cannot hurt the library', () => {
  it('catches a throwing or rejecting onRefresh and onError and logs HOOK_FAILED without calling onError', async () => {
    const calls: string[] = []
    const stored = async (a: ControlledAdapter): Promise<void> => a.put('paywall', doc())
    const h = await startHarness(stored, {
      onRefresh: () => {
        throw new Error('nope')
      },
      onError: (info) => {
        calls.push(info.code)
        return Promise.reject(new Error('nope'))
      },
    })
    h.adapter.listFault = 'unreachable'
    await h.clock.advance(INTERVAL)
    h.adapter.listFault = undefined
    // HOOK_FAILED is rate limited too: one per minute, so the second hook's line waits for its turn.
    await h.clock.advance(3 * INTERVAL)
    const failed = h.lines('HOOK_FAILED')
    expect(failed.map((l) => l.fields.hook).sort()).toEqual(['onError', 'onRefresh'])
    expect(failed.find((l) => l.fields.hook === 'onError')?.fields.forCode).toBe('REFRESH_FAILED')
    expect(calls).toEqual(['REFRESH_FAILED'])
    expect(h.lines('HOOK_FAILED').every((l) => l.level === 'error')).toBe(true)
  })

  it('survives a logger that throws', async () => {
    const h = await startHarness(undefined, {
      logger: {
        info: () => {
          throw new Error('logger down')
        },
        warn: () => {
          throw new Error('logger down')
        },
        error: () => {
          throw new Error('logger down')
        },
      },
    })
    h.adapter.listFault = 'unreachable'
    await h.clock.advance(INTERVAL)
    expect(h.errors.map((e) => e.code)).toContain('REFRESH_FAILED')
  })
})
