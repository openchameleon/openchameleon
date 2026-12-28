import { describe, expect, it } from 'vitest'
import { JITTER_FRACTION } from '@/runtime/runtime.js'
import { arm, doc, startHarness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000

describe('refresh is one listing per interval, with jitter', () => {
  it('lists once per refresh and reads nothing when nothing changed', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
    })
    h.adapter.calls.list = 0
    h.adapter.calls.reads.length = 0
    await h.clock.advance(INTERVAL)
    await h.clock.advance(INTERVAL)
    expect(h.adapter.calls.list).toBe(2)
    expect(h.adapter.calls.reads).toEqual([])
    expect(h.refreshes).toEqual([
      { changed: [], removed: [] },
      { changed: [], removed: [] },
    ])
  })

  it('waits the interval plus or minus the jitter fraction, from the injected random source', async () => {
    const low = await startHarness(undefined, {}, {}, () => 0)
    expect(low.clock.nextDelay).toBeCloseTo(INTERVAL * (1 - JITTER_FRACTION), 6)
    const middle = await startHarness(undefined, {}, {}, () => 0.5)
    expect(middle.clock.nextDelay).toBeCloseTo(INTERVAL, 6)
    const high = await startHarness(undefined, {}, {}, () => 0.999999)
    expect(high.clock.nextDelay).toBeLessThan(INTERVAL * (1 + JITTER_FRACTION))
    expect(high.clock.nextDelay).toBeGreaterThan(INTERVAL * (1 + JITTER_FRACTION) - 1)
    expect(JITTER_FRACTION).toBeLessThanOrEqual(0.1)
  })

  it('uses the configured interval and draws fresh jitter for every refresh', async () => {
    const draws = [0, 1 - Number.EPSILON, 0.5]
    let i = 0
    const h = await startHarness(
      undefined,
      { refreshIntervalMs: 1000 },
      {},
      () => draws[i++ % 3] as number,
    )
    expect(h.clock.nextDelay).toBeCloseTo(900, 6)
    await h.clock.advance(900)
    expect(h.adapter.calls.list).toBe(2)
    expect(h.clock.nextDelay).toBeGreaterThan(1099)
  })

  it('reads only new or changed documents and drops the ones that are gone', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
      await a.put('onboarding', doc({ name: 'welcome' }))
      await a.put('search', doc({ name: 'ranking' }))
    })
    h.adapter.calls.reads.length = 0
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.adapter.put('checkout', doc({ name: 'flow' }))
    h.adapter.remove('search')
    await h.clock.advance(INTERVAL)
    expect(h.adapter.calls.reads.sort()).toEqual(['checkout.json', 'paywall.json'])
    expect(h.refreshes).toEqual([{ changed: ['checkout', 'paywall'], removed: ['search'] }])
    expect(h.chameleon.getAllInstances()).toEqual(['checkout', 'onboarding', 'paywall'])
    expect(h.chameleon.getActiveInstances()).toEqual(['paywall'])
  })

  it('picks up an instance created after start at the next refresh, and serves its default until then', async () => {
    const h = await startHarness()
    const instance = h.runtime.getInstance('onboarding', { default: { steps: 3 } })
    expect(instance.default).toEqual({ steps: 3 })
    expect(instance.view()).toMatchObject({ configVersion: null, experiments: [], active: null })
    expect(h.chameleon.getAllInstances()).toEqual([])
    await h.adapter.put(
      'onboarding',
      doc({
        name: 'welcome',
        state: 'live',
        control: arm('control', { steps: 3 }),
        variations: [arm('short', { steps: 1 })],
      }),
    )
    await h.clock.advance(INTERVAL)
    const view = instance.view()
    expect(view.configVersion).toMatch(/^[0-9a-f]{64}$/)
    expect(view.active?.experiment.name).toBe('welcome')
    expect(view.active?.servable).toBe(true)
    expect(h.chameleon.getAllInstances()).toEqual(['onboarding'])
  })

  it('serves its default again when the document goes away', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc({ state: 'live' }))
      await a.put('onboarding', doc()) // so the store is not emptied
    })
    const instance = h.runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    expect(instance.view().active).not.toBeNull()
    h.adapter.remove('paywall')
    await h.clock.advance(INTERVAL)
    expect(instance.view()).toMatchObject({ configVersion: null, active: null, experiments: [] })
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: ['paywall'] })
  })

  it('replaces a snapshot whole: a view taken earlier never changes', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
    })
    const instance = h.runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    const before = instance.view()
    const beforeCount = before.experiments.length
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    const after = instance.view()
    expect(after).not.toBe(before)
    expect(before.active).toBeNull()
    expect(before.experiments).toHaveLength(beforeCount)
    expect(after.active).not.toBeNull()
  })

  it('drops archived experiments as soon as it reads the document', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc({ state: 'archived' }))
    })
    const instance = h.runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    expect(instance.view().experiments).toEqual([])
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
    expect(h.chameleon.getActiveInstances()).toEqual([])
    expect(h.starts[0]?.instances).toHaveLength(1)
  })

  it('never lets two refreshes overlap: the next timer starts after the last one ends', async () => {
    const h = await startHarness()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const original = h.adapter.list.bind(h.adapter)
    let started = 0
    h.adapter.list = async (prefix) => {
      started += 1
      await gate
      return original(prefix)
    }
    await h.clock.advance(INTERVAL)
    // Only the pass's own deadline is pending: no next refresh is timed until this one ends.
    expect(h.clock.pending).toBe(1)
    await h.clock.advance(2 * INTERVAL)
    expect(started).toBe(1)
    release()
    await h.clock.advance(0)
    expect(h.clock.pending).toBe(1)
  })
})
