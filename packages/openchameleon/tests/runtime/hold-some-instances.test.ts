import { describe, expect, it } from 'vitest'
import { openManagement } from '@/runtime/management.js'
import { Runtime } from '@/runtime/runtime.js'
import type { ExposureEvent } from '@/runtime/types.js'
import { control, DEFAULT, slideshow } from '../helpers/management-kit.js'
import {
  backgroundHarness,
  bytesOf,
  controlledAdapter,
  doc,
  startHarness,
} from '../helpers/runtime-kit.js'
import type { ControlledAdapter, Harness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const refresh = (h: Harness): Promise<void> => h.clock.advance(INTERVAL + 1000)
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const live = (name = 'try') => doc({ name, state: 'live' })
const three = async (a: ControlledAdapter): Promise<void> => {
  await a.put('checkout', live())
  await a.put('paywall', live())
  await a.put('search', live())
}
/** The requests since the last call: how many listings, and which documents were read. */
const requests = (h: Harness): { list: number; reads: string[] } => {
  const seen = { list: h.adapter.calls.list, reads: [...h.adapter.calls.reads] }
  h.adapter.calls.list = 0
  h.adapter.calls.reads.length = 0
  return seen
}

describe('the instances option', () => {
  it('with 5,000 documents in the store and 3 asked for, a start and a refresh read those 3 and list nothing', async () => {
    const h = await startHarness(
      async (a) => {
        const bytes = live()
        for (let i = 0; i < 5000; i += 1) await a.put(`campaign-${i}`, bytes)
        a.calls.reads.length = 0
      },
      { instances: ['campaign-7', 'campaign-42', 'campaign-4999'] },
    )
    const asked = ['campaign-42.json', 'campaign-4999.json', 'campaign-7.json']
    expect(requests(h)).toEqual({ list: 0, reads: asked })
    await refresh(h)
    expect(requests(h)).toEqual({ list: 0, reads: asked })
    expect(h.chameleon.getAllInstances()).toEqual(['campaign-42', 'campaign-4999', 'campaign-7'])
    expect(h.chameleon.status()).toMatchObject({ ready: true })
    expect(h.logs).toEqual([])
  })

  it('an unchanged document sends no bytes, and a changed one is served from the next refresh', async () => {
    const h = await startHarness(three, { instances: ['paywall'] })
    const answers: string[] = []
    const read = h.adapter.read.bind(h.adapter)
    h.adapter.read = async (key, options) => {
      const answer = await read(key, options)
      answers.push(answer.ok ? answer.status : answer.kind)
      return answer
    }
    await refresh(h)
    await h.adapter.put('paywall', live('next'))
    answers.length = 0
    await refresh(h)
    await refresh(h)
    expect(answers).toEqual(['found', 'unchanged'])
    expect(h.changes).toEqual([{ changed: ['paywall'], removed: [] }])
    expect(h.refreshes).toHaveLength(3)
    expect(h.chameleon.manage('paywall').getActiveExperiment()?.name).toBe('next')
  })

  it('an adapter that sends the bytes of an unchanged document all the same raises no change', async () => {
    const h = await startHarness(three, { instances: ['paywall'] }, { ignoreIfNoneMatch: true })
    await refresh(h)
    expect(h.changes).toEqual([])
    expect(h.refreshes).toEqual([{ changed: [], removed: [] }])
  })

  it('an empty list asks the store for nothing, and the server is ready', async () => {
    const h = await startHarness(three, { instances: [] })
    await refresh(h)
    expect(requests(h).list).toBe(0)
    expect(h.adapter.calls.reads).toEqual([])
    expect(h.chameleon.status()).toMatchObject({ ready: true, instances: [] })
    expect(h.logs).toEqual([])
  })

  it('a name that no document has does not hold up ready, and the log names it', async () => {
    const h = await startHarness(three, { instances: ['paywall', 'chekout'] })
    expect(h.chameleon.status().ready).toBe(true)
    expect(h.lines('INSTANCE_NOT_FOUND').map(({ fields }) => fields.instance)).toEqual(['chekout'])
    expect(h.lines('STORE_EMPTY')).toEqual([])
    await h.adapter.put('chekout', live())
    await refresh(h)
    expect(h.changes).toEqual([{ changed: ['chekout'], removed: [] }])
  })

  it('when the store has none of the names, STORE_EMPTY says so, as for a wrong bucket', async () => {
    const h = await startHarness(three, { instances: ['nothing', 'here'] })
    expect(h.lines('STORE_EMPTY').map(({ level, message }) => [level, message])).toEqual([
      [
        'warn',
        'the store holds none of the instances this server was asked for, so each serves its default: a new store, or the wrong bucket, prefix or folder',
      ],
    ])
  })

  it('a fault in a document that was not asked for stops nothing', async () => {
    const h = await startHarness(
      async (a) => {
        await three(a)
        await a.put('broken', bytesOf('{'))
      },
      { instances: ['paywall'] },
    )
    expect(h.chameleon.status().ready).toBe(true)
    expect(h.logs).toEqual([])
  })

  it.each([
    [
      'is refused',
      async (a: ControlledAdapter) => a.put('paywall', bytesOf('{')),
      'INVALID_DOCUMENT',
    ],
    [
      'cannot be read',
      (a: ControlledAdapter) => {
        a.readFault = 'accessDenied'
        return Promise.resolve()
      },
      'STORE_ACCESS_DENIED',
    ],
  ])('create rejects when a document asked for %s', async (_, spoil, code) => {
    const a = controlledAdapter()
    await three(a)
    await spoil(a)
    await expect(
      Runtime.start({ storage: a, instances: ['checkout', 'paywall'], onExposure() {} }),
    ).rejects.toMatchObject({ code })
  })

  it('a refused document stays refused without being downloaded again, and is served once it is repaired', async () => {
    const h = await startHarness(three, { instances: ['paywall', 'search'] })
    const good = h.chameleon.status().instances
    const found: string[] = []
    const read = h.adapter.read.bind(h.adapter)
    h.adapter.read = async (key, options) => {
      const answer = await read(key, options)
      if (answer.ok && answer.status === 'found') found.push(key)
      return answer
    }
    await h.adapter.put('paywall', bytesOf('{'))
    found.length = 0
    // Three, because the line is written at most once a minute.
    for (let i = 0; i < 3; i += 1) await refresh(h)
    expect(found).toEqual(['paywall.json'])
    expect(h.lines('DOCUMENT_REFUSED')).toHaveLength(2)
    expect(h.chameleon.status().instances).toEqual(good)
    await h.adapter.put('paywall', live('repaired'))
    await refresh(h)
    expect(h.chameleon.manage('paywall').getActiveExperiment()?.name).toBe('repaired')
  })

  it('a good copy that returns after a document too large to read is good again', async () => {
    const h = await startHarness(three, { instances: ['paywall'], maxDocumentBytes: 5000 })
    const read = h.adapter.read.bind(h.adapter)
    // A store that refuses by size gives no version for what it did not send.
    h.adapter.read = () => Promise.resolve({ ok: false, kind: 'tooLarge' })
    await refresh(h)
    expect(h.lines('DOCUMENT_REFUSED')).toHaveLength(1)
    const { lastGoodRefreshAt } = h.chameleon.status()
    h.adapter.read = read
    await refresh(h)
    expect(h.chameleon.status().lastGoodRefreshAt).not.toBe(lastGoodRefreshAt)
  })

  it('every document gone at once keeps what is held, as an empty listing does; one gone is dropped', async () => {
    const h = await startHarness(three, { instances: ['paywall', 'search'] })
    h.adapter.remove('paywall')
    await refresh(h)
    expect(h.changes).toEqual([{ changed: [], removed: ['paywall'] }])
    expect(h.lines('INSTANCE_REMOVED')).toHaveLength(1)
    h.adapter.remove('search')
    await refresh(h)
    expect(h.chameleon.getAllInstances()).toEqual(['search'])
    expect(h.lines('STORE_EMPTY').map(({ level, message }) => [level, message])).toEqual([
      [
        'error',
        'the store has no document for any instance this server holds: the last good copy keeps serving. The files were deleted or moved, or the bucket, prefix or folder is wrong',
      ],
    ])
  })

  it('documents gone while no other one could be read are kept, and the log speaks of the read that failed', async () => {
    const h = await startHarness(three, { instances: ['checkout', 'paywall', 'search'] })
    h.adapter.remove('checkout')
    h.adapter.remove('paywall')
    h.adapter.readFaultFor = { name: 'search', fault: 'unreachable' }
    await refresh(h)
    expect(h.chameleon.getAllInstances()).toEqual(['checkout', 'paywall', 'search'])
    expect(h.lines('STORE_EMPTY')).toEqual([])
    expect(h.lines('REFRESH_FAILED')).toMatchObject([{ fields: { error: 'unreachable' } }])
    // One that is seen to be there: the others were removed.
    h.adapter.readFaultFor = undefined
    await refresh(h)
    expect(h.chameleon.getAllInstances()).toEqual(['search'])
  })

  it('they are kept too when that read never answers and the refresh is given up', async () => {
    const h = await startHarness(three, { instances: ['checkout', 'search'] })
    h.adapter.remove('checkout')
    const read = h.adapter.read.bind(h.adapter)
    h.adapter.read = (key, options) =>
      key === 'search.json' ? new Promise(() => undefined) : read(key, options)
    await refresh(h)
    await h.clock.advance(3 * INTERVAL)
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.chameleon.getAllInstances()).toEqual(['checkout', 'search'])
    expect(h.lines('STORE_EMPTY')).toEqual([])
  })

  it('raises no change for a document that is held again already', async () => {
    const h = await startHarness(three, { instances: ['paywall'] })
    await h.adapter.put('paywall', bytesOf('{'))
    await refresh(h)
    await h.adapter.put('paywall', live('repaired'))
    await h.chameleon.refreshInstance('paywall')
    expect(h.changes).toEqual([{ changed: ['paywall'], removed: [] }])
    await refresh(h)
    expect(h.changes).toHaveLength(1)
    expect(h.refreshes.at(-1)).toEqual({ changed: [], removed: [] })
  })

  it('a mistyped name is logged once, when its document was first looked for, however late', async () => {
    const h = await backgroundHarness(
      async (a) => {
        await three(a)
        a.readFault = 'unreachable'
      },
      { instances: ['paywall', 'chekout'] },
    )
    expect(h.lines('INSTANCE_NOT_FOUND')).toEqual([])
    h.adapter.readFault = undefined
    for (let i = 0; i < 4; i += 1) await refresh(h)
    expect(h.lines('INSTANCE_NOT_FOUND').map(({ fields }) => fields.instance)).toEqual(['chekout'])
  })

  it('a store that fails keeps what is held and says REFRESH_FAILED, about the whole store', async () => {
    const h = await startHarness(three, { instances: ['paywall', 'search'] })
    h.adapter.readFault = 'unreachable'
    await refresh(h)
    expect(h.chameleon.getAllInstances()).toEqual(['paywall', 'search'])
    expect(h.lines('REFRESH_FAILED')).toHaveLength(1)
    expect(h.refreshes).toEqual([])
    h.adapter.readFault = undefined
    await refresh(h)
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
  })

  it('works for createInBackground: ready speaks about the instances asked for', async () => {
    const h = await backgroundHarness(
      async (a) => {
        await three(a)
        a.readFaultFor = { name: 'paywall', fault: 'unreachable' }
      },
      { instances: ['paywall'] },
    )
    const paywall = h.chameleon.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('u1').variation).toBeNull()
    await settle()
    expect(h.lines('NOT_READY')).toHaveLength(1)
    expect(h.lines('INSTANCE_NOT_LOADED')).toEqual([])
    expect(h.chameleon.status().ready).toBe(false)
    h.adapter.readFaultFor = undefined
    await refresh(h)
    expect(h.ready).toHaveLength(1)
    expect(paywall.getVariation('u1').variation).not.toBeNull()
  })

  it.each([
    ['a name on its own', 'paywall', TypeError],
    ['a name that breaks the grammar', ['Not A Name'], Error],
  ])('refuses %s, for both ways to start', async (_, instances, kind) => {
    const options = { storage: controlledAdapter(), instances } as never
    await expect(Runtime.start(options)).rejects.toBeInstanceOf(kind)
    expect(() => Runtime.startInBackground(options)).toThrow(kind)
  })

  it('takes a copy of the list: changing it later changes nothing', async () => {
    const instances = ['paywall']
    const h = await startHarness(three, { instances })
    instances.push('search')
    await refresh(h)
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
  })
})

describe('an instance that this server does not hold', () => {
  it('serves its default, records nothing, and is logged once', async () => {
    const exposures: ExposureEvent[] = []
    const h = await startHarness(three, {
      instances: ['paywall'],
      onExposure: (event: ExposureEvent) => exposures.push(event),
    })
    const search = h.chameleon.getInstance('search', { default: DEFAULT })
    expect(h.logs).toEqual([])
    for (const id of ['u1', 'u2', 'u3']) expect(search.getVariation(id).variation).toBeNull()
    await settle()
    expect(exposures).toEqual([])
    expect(h.logs.map(({ level, fields }) => [level, fields.code, fields.instance])).toEqual([
      ['warn', 'INSTANCE_NOT_LOADED', 'search'],
    ])
    await refresh(h)
    await h.clock.advance(120_000)
    search.getVariation('u4')
    await settle()
    expect(h.lines('INSTANCE_NOT_LOADED')).toHaveLength(1)
  })

  it('without the option nothing is ever logged for it but INSTANCE_NOT_FOUND, as before', async () => {
    const h = await startHarness(three)
    h.chameleon.getInstance('nowhere', { default: DEFAULT }).getVariation('u1')
    await settle()
    expect(h.logs.map(({ fields }) => fields.code)).toEqual(['INSTANCE_NOT_FOUND'])
  })
})

describe('without the option', () => {
  it('a document that goes between the listing and its read is no line at a start, as for one that was never listed', async () => {
    const h = await startHarness(async (a) => {
      await three(a)
      const read = a.read.bind(a)
      a.read = (key, options) =>
        key === 'search.json'
          ? Promise.resolve({ ok: false, kind: 'notFound' })
          : read(key, options)
    })
    h.chameleon.getInstance('search', { default: DEFAULT })
    expect(h.chameleon.getAllInstances()).toEqual(['checkout', 'paywall'])
    expect(h.logs).toEqual([])
  })
})

describe('taking on an instance and letting it go', () => {
  it('refreshInstance takes one on: it is served, listed and refreshed from then on', async () => {
    const h = await startHarness(three, { instances: [] })
    const search = h.chameleon.getInstance('search', { default: DEFAULT })
    await h.chameleon.refreshInstance('search')
    expect(search.getVariation('u1').variation).not.toBeNull()
    expect(h.chameleon.getActiveInstances()).toEqual(['search'])
    await h.adapter.put('search', live('next'))
    requests(h)
    await refresh(h)
    expect(requests(h)).toEqual({ list: 0, reads: ['search.json'] })
    expect(search.getActiveExperiment()?.name).toBe('next')
  })

  it('a name without a document, or one that could not be read, is not taken on', async () => {
    const h = await startHarness(three, { instances: [] })
    expect(await h.chameleon.refreshInstance('nowhere')).toEqual({ configVersion: null })
    h.adapter.readFault = 'unreachable'
    await expect(h.chameleon.refreshInstance('search')).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
    })
    h.adapter.readFault = undefined
    requests(h)
    await refresh(h)
    expect(requests(h).reads).toEqual([])
  })

  it('a write made here takes its instance on, so the server serves what it wrote', async () => {
    const h = await startHarness(three, { instances: [] })
    const campaign = h.chameleon.getInstance('campaign', { default: DEFAULT })
    await campaign.createExperiment({ name: 'a' }, control, [slideshow], [50, 50])
    await campaign.activateExperiment({ name: 'a' })
    expect(campaign.getVariation('u1').variation).not.toBeNull()
    requests(h)
    await refresh(h)
    expect(requests(h).reads).toEqual(['campaign.json'])
  })

  it('releaseInstance lets one go: no more reads, the default, one line, and no event', async () => {
    const h = await startHarness(three, { instances: ['paywall', 'search'] })
    const search = h.chameleon.getInstance('search', { default: DEFAULT })
    expect(search.getVariation('u1').variation).not.toBeNull()
    h.chameleon.releaseInstance('search')
    expect(search.getVariation('u1')).toEqual({ data: DEFAULT, variation: null, experiment: null })
    search.getVariation('u2')
    await settle()
    expect(h.logs.map(({ fields }) => fields.code)).toEqual(['INSTANCE_NOT_LOADED'])
    expect(h.chameleon.getAllInstances()).toEqual(['paywall'])
    requests(h)
    await refresh(h)
    expect(requests(h).reads).toEqual(['paywall.json'])
    expect(h.changes).toEqual([])
    // Not held: nothing to do, but a default served after it is worth a line again.
    h.chameleon.releaseInstance('search')
    await h.clock.advance(61_000)
    search.getVariation('u3')
    await settle()
    expect(h.lines('INSTANCE_NOT_LOADED')).toHaveLength(2)
  })

  it('an instance that comes back needs a new getInstance, which may have another default; the old one keeps serving its own', async () => {
    const h = await startHarness(three, { instances: ['search'] })
    const old = h.chameleon.getInstance('search', { default: DEFAULT })
    h.chameleon.releaseInstance('search')
    await h.adapter.put(
      'search',
      doc({
        state: 'live',
        control: { name: 'control', data: { title: 'A' } },
        variations: [{ name: 'b', data: { title: 'B' } }],
      }),
    )
    await h.chameleon.refreshInstance('search')
    const again = h.chameleon.getInstance('search', { default: { title: 'none' } })
    expect(again).not.toBe(old)
    expect(['A', 'B']).toContain(again.getVariation('u1').data.title)
    expect(old.getVariation('u1').data).toEqual(DEFAULT)
    await settle()
    expect(h.logs.map(({ fields, message }) => [fields.code, message])).toEqual([
      [
        'INSTANCE_NOT_LOADED',
        'getVariation served a default because its instance was let go by releaseInstance: call getInstance again',
      ],
    ])
  })

  it('a refresh that was reading it when it was let go does not bring it back', async () => {
    const h = await startHarness(
      async (a) => {
        await a.put('paywall', live())
      },
      { instances: ['paywall', 'search'] },
    )
    await h.adapter.put('search', live())
    await h.adapter.put('paywall', live('next'))
    const read = h.adapter.read.bind(h.adapter)
    const waiting: (() => void)[] = []
    h.adapter.read = async (key, options) => {
      const answer = await read(key, options)
      await new Promise<void>((resolve) => waiting.push(resolve))
      return answer
    }
    await refresh(h)
    h.chameleon.releaseInstance('search')
    h.chameleon.releaseInstance('paywall')
    for (const answer of waiting) answer()
    await h.clock.advance(0)
    expect(h.chameleon.getAllInstances()).toEqual([])
    expect(h.changes).toEqual([])
    expect(h.refreshes).toHaveLength(1)
  })

  it('a refreshInstance that is running when it is let go wins: what it resolves to is held', async () => {
    const h = await startHarness(three, { instances: ['search'] })
    const running = h.chameleon.refreshInstance('search')
    h.chameleon.releaseInstance('search')
    const { configVersion } = await running
    expect(h.chameleon.status().instances).toEqual([{ name: 'search', configVersion }])
  })

  it('throws without the option, and for a name that breaks the grammar', async () => {
    const h = await startHarness(three)
    expect(() => h.chameleon.releaseInstance('paywall')).toThrow(
      new TypeError(
        'releaseInstance needs the instances option: without it a server holds every instance in the store',
      ),
    )
    expect(h.chameleon.getAllInstances()).toEqual(['checkout', 'paywall', 'search'])
    const some = await startHarness(three, { instances: [] })
    expect(() => some.chameleon.releaseInstance('Not A Name')).toThrow(
      expect.objectContaining({ code: 'INVALID_NAME' }) as Error,
    )
  })

  it('another process that starts a campaign, a server that takes it on, sends and lets it go', async () => {
    const h = await startHarness(three, { instances: [] })
    const admin = await openManagement('campaign-1', { storage: h.adapter })
    await admin.createExperiment({ name: 'subject' }, control, [slideshow], [50, 50])
    const { configVersion } = await admin.activateExperiment({ name: 'subject' })
    await h.chameleon.refreshInstance('campaign-1', { configVersion })
    const campaign = h.chameleon.getInstance('campaign-1', { default: DEFAULT })
    expect(campaign.getVariation('u1').experiment).toBe('subject')
    h.chameleon.releaseInstance('campaign-1')
    expect(h.chameleon.status().instances).toEqual([])
    expect(h.logs).toEqual([])
  })
})
