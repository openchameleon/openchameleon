import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runtime } from '@/runtime/runtime.js'
import { systemClock } from '@/runtime/clock.js'
import { controlledAdapter, doc, startHarness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000

afterEach(() => {
  vi.useRealTimers()
})

describe('close stops the refresh loop and leaves no timer', () => {
  it('clears the pending timer, so time passing reads nothing', async () => {
    const h = await startHarness()
    expect(h.clock.pending).toBe(1)
    const listed = h.adapter.calls.list
    await h.chameleon.close()
    expect(h.clock.pending).toBe(0)
    await h.clock.advance(100 * INTERVAL)
    expect(h.adapter.calls.list).toBe(listed)
  })

  it('discards a refresh that finishes after close: no new timer, no snapshot change, no event', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    const instance = h.runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    const before = instance.view()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const original = h.adapter.list.bind(h.adapter)
    h.adapter.list = async (prefix) => {
      await gate
      return original(prefix)
    }
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    await h.chameleon.close()
    release()
    await h.clock.advance(0)
    expect(h.clock.pending).toBe(0)
    expect(instance.view()).toBe(before)
    expect(h.refreshes).toEqual([])
    await h.clock.advance(10 * INTERVAL)
    expect(h.clock.pending).toBe(0)
  })

  it('is safe to call twice, and later calls keep working on the last configuration', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    await h.chameleon.close()
    await expect(h.chameleon.close()).resolves.toBeUndefined()
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
    const instance = h.runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    expect(instance.view().active).not.toBeNull()
    expect(h.clock.pending).toBe(0)
  })

  it('leaves no timer after a failing refresh either', async () => {
    const h = await startHarness()
    h.adapter.listFault = 'unreachable'
    await h.clock.advance(3 * INTERVAL)
    expect(h.clock.pending).toBe(1)
    await h.chameleon.close()
    expect(h.clock.pending).toBe(0)
  })
})

describe('the real clock', () => {
  it('holds no timer after close and never holds the process open', async () => {
    vi.useFakeTimers()
    const runtime = await Runtime.start({
      storage: controlledAdapter(),
      onExposure: () => undefined,
    })
    expect(vi.getTimerCount()).toBe(1)
    await runtime.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('unrefs its timers', () => {
    const timer = systemClock.setTimeout(() => undefined, 60_000) as NodeJS.Timeout
    expect(timer.hasRef()).toBe(false)
    systemClock.clearTimeout(timer)
  })
})
