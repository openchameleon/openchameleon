import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { serializeDocument } from '@/core/document.js'
import { control, slideshow } from '../helpers/management-kit.js'
import { arm, bytesOf, doc, FakeClock, startHarness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const SERVE_DEFAULTS = { startup: 'serve-defaults' } as const
/** The fake clock's starting time, so every time asserted here comes from it. */
const START = new FakeClock().now()
const at = (ms: number): string => new Date(START + ms).toISOString()

const version = (document: ReturnType<typeof doc>): string =>
  createHash('sha256').update(serializeDocument(document)).digest('hex')

const first = doc({ state: 'live' })
const second = doc({ state: 'draft' })
const other = doc({ name: 'steps' })

/** Two documents, `paywall` and `onboarding`, good from the start. */
const two = () =>
  startHarness(async (a) => {
    await a.put('paywall', first)
    await a.put('onboarding', other)
  })

const held = (name: string, document = first) => ({ name, configVersion: version(document) })
const both = [held('onboarding', other), held('paywall')]

describe('status before the first listing answers', () => {
  it('is not ready, has no refresh time and lists nothing, though this process has written', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', first)
      a.listFault = 'unreachable'
    }, SERVE_DEFAULTS)
    const nothing = { ready: false, lastRefreshAt: null, instances: [] }
    expect(h.chameleon.status()).toEqual(nothing)
    await h.chameleon
      .manage('checkout')
      .createExperiment({ name: 'c' }, control, [slideshow], [50, 50])
    expect(h.chameleon.status()).toEqual(nothing)
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL)
    const status = h.chameleon.status()
    expect(status).toMatchObject({ ready: true, lastRefreshAt: at(INTERVAL) })
    expect(status.instances.map((i) => i.name)).toEqual(['checkout', 'paywall'])
  })
})

describe('status after a good start and good refreshes', () => {
  it('lists every document alphabetically with the hash of its bytes, timed by the start of the pass', async () => {
    const h = await two()
    expect(h.chameleon.status()).toEqual({ ready: true, lastRefreshAt: at(0), instances: both })
    expect(h.starts[0]?.instances).toEqual(both)
    await h.clock.advance(2 * INTERVAL)
    expect(h.chameleon.status().lastRefreshAt).toBe(at(2 * INTERVAL))
  })

  it('says when the pass started, not when it ended: a slow listing makes nothing look newer', async () => {
    const h = await two()
    const list = h.adapter.list.bind(h.adapter)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    h.adapter.list = async (prefix) => {
      await gate
      return list(prefix)
    }
    await h.clock.advance(INTERVAL)
    await h.clock.advance(20_000)
    release()
    await h.clock.advance(0)
    expect(h.chameleon.status().lastRefreshAt).toBe(at(INTERVAL))
  })

  it('a new store with no document is ready and lists nothing', async () => {
    const h = await startHarness()
    expect(h.chameleon.status()).toEqual({ ready: true, lastRefreshAt: at(0), instances: [] })
  })
})

describe('status never makes the data look fresher than it is', () => {
  it('a start that could not read a document is ready, has no refresh time and leaves it out', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', first)
      await a.put('onboarding', other)
      a.readFaultFor = { name: 'onboarding', fault: 'unreachable' }
    }, SERVE_DEFAULTS)
    expect(h.chameleon.status()).toEqual({
      ready: true,
      lastRefreshAt: null,
      instances: [held('paywall')],
    })
  })

  it('a start that refused a document is ready, has no refresh time and leaves it out', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', first)
      await a.put('onboarding', bytesOf('nonsense'))
    }, SERVE_DEFAULTS)
    expect(h.chameleon.status()).toEqual({
      ready: true,
      lastRefreshAt: null,
      instances: [held('paywall')],
    })
  })

  it('a refresh that cannot list keeps the time and the versions', async () => {
    const h = await two()
    h.adapter.listFault = 'unreachable'
    await h.clock.advance(12 * INTERVAL)
    expect(h.lines('CONFIG_STALE')).toHaveLength(1)
    expect(h.chameleon.status()).toEqual({ ready: true, lastRefreshAt: at(0), instances: both })
  })

  it('a refresh that read only some documents keeps the time and shows each version as served', async () => {
    const h = await two()
    await h.adapter.put('paywall', second)
    await h.adapter.put('onboarding', doc({ name: 'steps-2' }))
    h.adapter.readFaultFor = { name: 'onboarding', fault: 'unreachable' }
    await h.clock.advance(INTERVAL)
    expect(h.chameleon.status()).toEqual({
      ready: true,
      lastRefreshAt: at(0),
      instances: [held('onboarding', other), held('paywall', second)],
    })
  })

  it('a refused document keeps its last good version and the time stays', async () => {
    const h = await two()
    await h.adapter.put('paywall', bytesOf('nonsense'))
    await h.clock.advance(INTERVAL)
    expect(h.lines('DOCUMENT_REFUSED')).toHaveLength(1)
    expect(h.chameleon.status()).toEqual({ ready: true, lastRefreshAt: at(0), instances: both })
  })

  it('a store that lists nothing while documents are held keeps the time and the versions', async () => {
    const h = await two()
    h.adapter.remove('paywall')
    h.adapter.remove('onboarding')
    await h.clock.advance(INTERVAL)
    expect(h.lines('STORE_EMPTY')).toHaveLength(1)
    expect(h.chameleon.status()).toEqual({ ready: true, lastRefreshAt: at(0), instances: both })
  })

  it('a removed document drops out, and that pass counts as good', async () => {
    const h = await two()
    h.adapter.remove('onboarding')
    await h.clock.advance(INTERVAL)
    expect(h.lines('INSTANCE_REMOVED')).toHaveLength(1)
    expect(h.chameleon.status()).toEqual({
      ready: true,
      lastRefreshAt: at(INTERVAL),
      instances: [held('paywall')],
    })
  })
})

describe('status after a write by this process and after close', () => {
  it('shows the written version at once and keeps the refresh time', async () => {
    const h = await two()
    await h.clock.advance(10_000)
    await h.chameleon.manage('paywall').deactivateExperiment({ name: 'paywall-2026' })
    const status = h.chameleon.status()
    expect(status.lastRefreshAt).toBe(at(0))
    expect(status.instances[1]?.configVersion).not.toBe(version(first))
    expect(status.instances[0]).toEqual(held('onboarding', other))
  })

  it('answers after close with what is held, and still shows a write', async () => {
    const h = await two()
    await h.chameleon.close()
    await h.clock.advance(100 * INTERVAL)
    expect(h.chameleon.status()).toEqual({ ready: true, lastRefreshAt: at(0), instances: both })
    await h.chameleon
      .manage('checkout')
      .createExperiment({ name: 'c' }, arm('control', 1), [arm('b', 2)], [50, 50])
    expect(h.chameleon.status().instances.map((i) => i.name)).toEqual([
      'checkout',
      'onboarding',
      'paywall',
    ])
  })

  it('reads memory only: no call reaches the store', async () => {
    const h = await two()
    const { list, reads } = h.adapter.calls
    const read = reads.length
    h.chameleon.status()
    expect([h.adapter.calls.list, h.adapter.calls.reads.length]).toEqual([list, read])
  })
})
