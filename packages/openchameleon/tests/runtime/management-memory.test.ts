import { describe, expect, it } from 'vitest'
import { instanceKey } from '@/storage/adapter-kit.js'
import { doc, startHarness } from '../helpers/runtime-kit.js'
import type { Harness } from '../helpers/runtime-kit.js'
import { control, DEFAULT, slideshow } from '../helpers/management-kit.js'

const INTERVAL = 30_000

/** Hold every read of one instance's document until the returned `release` is called. */
function holdReads(h: Harness, name: string): { release: () => void } {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const realRead = h.adapter.read.bind(h.adapter)
  h.adapter.read = async (key, options) => {
    if (key === (instanceKey(name) as string)) await gate
    return realRead(key, options)
  }
  return { release }
}

/**
 * Hold the next listing of the store until `release` is called. The listing is answered from what
 * the store holds when it is released, as a real store that took a while to answer would.
 */
function holdNextListing(h: Harness): { release: () => void } {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let armed = true
  const realList = h.adapter.list.bind(h.adapter)
  h.adapter.list = async (prefix) => {
    if (!armed) return realList(prefix)
    armed = false
    const before = await realList(prefix)
    await gate
    return before
  }
  return { release }
}

/** Let every read of one instance's document return, then hold it until `release` is called. */
function holdAfterRead(h: Harness, name: string, gone = false): { release: () => void } {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let armed = true
  const realRead = h.adapter.read.bind(h.adapter)
  h.adapter.read = async (key, options) => {
    const mine = armed && key === (instanceKey(name) as string)
    const result: Awaited<ReturnType<typeof realRead>> =
      mine && gone ? { ok: false, kind: 'notFound' } : await realRead(key, options)
    if (mine) {
      armed = false
      await gate
    }
    return result
  }
  return { release }
}

describe('a write this process made, and a refresh that was already reading the store', () => {
  it('the write survives a refresh that was in flight when it landed', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getActiveExperiment()?.name).toBe('paywall-2026')
    const held = holdReads(h, 'other')
    await h.adapter.put('other', doc())
    await h.clock.advance(INTERVAL + 1000)
    const stopped = await paywall.deactivateExperiment({ name: 'paywall-2026' })
    expect(stopped.state).toBe('stopped')
    expect(paywall.getActiveExperiment()).toBeNull()
    held.release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(h.refreshes.at(-1)?.changed).toEqual(['other'])
    expect(h.chameleon.getAllInstances()).toEqual(['other', 'paywall'])
    expect(paywall.getActiveExperiment()).toBeNull()
    expect(paywall.getAllExperiments().map((e) => e.state)).toEqual(['stopped'])
    await h.clock.advance(INTERVAL + 1000)
    expect(paywall.getActiveExperiment()).toBeNull()
  })

  it('a document a write created for a new instance survives the same refresh, while the refresh holds its document reads', async () => {
    const h = await startHarness()
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    const held = holdReads(h, 'other')
    await h.adapter.put('other', doc())
    await h.clock.advance(INTERVAL + 1000)
    await paywall.createExperiment({ name: 'first' }, control, [slideshow], [50, 50])
    expect(paywall.getAllExperiments().map((e) => e.name)).toEqual(['first'])
    held.release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(h.refreshes.at(-1)).toEqual({ changed: ['other'], removed: [] })
    expect(paywall.getAllExperiments().map((e) => e.name)).toEqual(['first'])
    expect(h.chameleon.getAllInstances()).toEqual(['other', 'paywall'])
    await h.clock.advance(INTERVAL + 1000)
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: [] })
    expect(paywall.getAllExperiments().map((e) => e.name)).toEqual(['first'])
  })

  it('a document a write created for a new instance survives the same refresh, while the refresh holds its listing', async () => {
    const h = await startHarness()
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    const held = holdNextListing(h)
    await h.clock.advance(INTERVAL + 1000)
    await paywall.createExperiment({ name: 'first' }, control, [slideshow], [50, 50])
    await paywall.activateExperiment({ name: 'first' })
    expect(paywall.getActiveExperiment()?.name).toBe('first')
    held.release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: [] })
    expect(paywall.getActiveExperiment()?.name).toBe('first')
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
    await h.clock.advance(INTERVAL + 1000)
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: [] })
    expect(paywall.getActiveExperiment()?.name).toBe('first')
  })

  it('an instance the refresh never read keeps the entry the write installed, while the others still update', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc({ state: 'live' }))
      await a.put('other', doc({ name: 'before' }))
    })
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    const other = h.runtime.getInstance('other', { default: DEFAULT })
    const held = holdReads(h, 'other')
    await h.adapter.put('other', doc({ name: 'after' }))
    await h.clock.advance(INTERVAL + 1000)
    await paywall.deactivateExperiment({ name: 'paywall-2026' })
    held.release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(other.getAllExperiments().map((e) => e.name)).toEqual(['after'])
    expect(paywall.getActiveExperiment()).toBeNull()
  })
})

describe('two writes to one instance whose results arrive out of order', () => {
  it('the older landed document does not replace a newer one already remembered', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    const first = h.runtime.getInstance('paywall', { default: DEFAULT })
    const second = h.runtime.manage('paywall')
    let letFirstReturn: () => void = () => undefined
    const firstReturns = new Promise<void>((resolve) => {
      letFirstReturn = resolve
    })
    let firstLanded: () => void = () => undefined
    const landed = new Promise<void>((resolve) => {
      firstLanded = resolve
    })
    const realWrite = h.adapter.write.bind(h.adapter)
    let delayed = false
    h.adapter.write = async (key, bytes, ifMatch) => {
      const result = await realWrite(key, bytes, ifMatch)
      if (!delayed) {
        delayed = true
        firstLanded()
        await firstReturns
      }
      return result
    }
    const a = first.updateExperiment({ name: 'paywall-2026' }, { label: 'older' })
    await landed
    await second.updateExperiment({ name: 'paywall-2026' }, { label: 'newer' })
    expect(first.getAllExperiments()[0]?.label).toBe('newer')
    letFirstReturn()
    expect((await a).label).toBe('older')
    expect(first.getAllExperiments()[0]?.label).toBe('newer')
    expect(second.getAllExperiments()[0]?.label).toBe('newer')
  })
})

describe('the refresh event does not report an instance this process wrote while the pass held its reading', () => {
  it('changed leaves out an instance another process changed and this process then wrote', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    await h.adapter.put('paywall', doc({ state: 'live', name: 'elsewhere' }))
    const held = holdAfterRead(h, 'paywall')
    await h.clock.advance(INTERVAL + 1000)
    await paywall.updateExperiment({ name: 'elsewhere' }, { label: 'written' })
    held.release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: [] })
    expect(paywall.getAllExperiments()[0]?.label).toBe('written')
  })

  it('removed leaves out an instance another process deleted and this process then wrote', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    // The pass lists a changed document, then finds it gone when it reads it: another process
    // deleted it in between. The pass's own read is the only one that sees it gone.
    await h.adapter.put('paywall', doc({ state: 'live', name: 'elsewhere' }))
    const held = holdAfterRead(h, 'paywall', true)
    await h.clock.advance(INTERVAL + 1000)
    await paywall.updateExperiment({ name: 'elsewhere' }, { label: 'written' })
    held.release()
    await h.clock.advance(0)
    await h.clock.advance(0)
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: [] })
    expect(paywall.getAllExperiments()[0]?.label).toBe('written')
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
  })
})
