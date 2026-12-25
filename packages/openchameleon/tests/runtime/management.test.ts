import { describe, expect, it } from 'vitest'
import { doc, startHarness } from '../helpers/runtime-kit.js'
import {
  control,
  DEFAULT,
  emptyHarness,
  HANDLE_KINDS,
  slideshow,
  stored,
} from '../helpers/management-kit.js'

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

describe.each(HANDLE_KINDS)('the management calls on $label', ({ make }) => {
  it('createExperiment resolves to a draft at revision 1 and creates the document', async () => {
    const h = await emptyHarness()
    const handle = await make(h)
    const created = await handle.createExperiment(
      { name: 'paywall-2026', label: 'Paywall test, 2026' },
      control,
      [slideshow],
      [50, 50],
      { operator: 'sk' },
    )
    expect(created).toMatchObject({
      name: 'paywall-2026',
      label: 'Paywall test, 2026',
      unit: 'user',
      state: 'draft',
      revision: 1,
      splits: [50, 50],
      activatedAt: null,
      deactivatedAt: null,
      archivedAt: null,
    })
    expect(created.createdAt).toMatch(ISO)
    expect(created.createdAt).toBe('2001-02-03T04:05:06.000Z')
    expect(created.updatedAt).toBe(created.createdAt)
    expect(created.control).toEqual({ name: 'control', data: DEFAULT, locales: {} })
    expect(created.history).toEqual([
      { change: 'create', at: created.createdAt, revision: 1, operator: 'sk' },
    ])
    const document = await stored(h.adapter)
    expect(document?.experiments.map((e) => e.name)).toEqual(['paywall-2026'])
    const seed = document?.experiments[0]?.seed
    expect(Number.isInteger(seed) && seed! >= 0 && seed! <= 4294967295).toBe(true)
    expect(handle.getAllExperiments().map((e) => e.name)).toEqual(['paywall-2026'])
  })

  it('createExperiment takes the earlier experiment seed with continueFrom', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc({ name: 'old' })))
    const handle = await make(h)
    await handle.createExperiment({ name: 'new' }, control, [slideshow], undefined, {
      continueFrom: 'old',
    })
    const seeds = (await stored(h.adapter))?.experiments.map((e) => e.seed)
    expect(seeds?.[1]).toBe(seeds?.[0])
  })

  it('continueFrom carries counts finer than whole percentages, shown exactly', async () => {
    const before = doc({ name: 'old' })
    const h = await startHarness(async (adapter) =>
      adapter.put('paywall', {
        ...before,
        experiments: [{ ...before.experiments[0]!, splits: [5001, 4999] }],
      }),
    )
    const handle = await make(h)
    const made = await handle.createExperiment({ name: 'new' }, control, [slideshow], undefined, {
      continueFrom: 'old',
    })
    expect(made.splits).toEqual([50.01, 49.99])
    expect((await stored(h.adapter))?.experiments[1]?.splits).toEqual([5001, 4999])
  })

  it.each([
    [
      [5001, 4999],
      [50.01, 49.99],
    ],
    [
      [3334, 3333, 3333],
      [33.34, 33.33, 33.33],
    ],
  ])(
    'updateExperiment takes back the splits a result shows for counts %j as unchanged',
    async (counts, shown) => {
      const variations = [slideshow, { name: 'third', data: slideshow.data }].slice(
        0,
        counts.length - 1,
      )
      const before = doc({ name: 'old' })
      const h = await startHarness(async (adapter) =>
        adapter.put('paywall', {
          ...before,
          experiments: [{ ...before.experiments[0]!, variations, splits: counts }],
        }),
      )
      const handle = await make(h)
      const ref = { name: 'old' }
      const same = await handle.updateExperiment(ref, { splits: shown })
      expect(same).toMatchObject({ splits: shown, revision: 1 })

      const data = { layout: 'grid', trialDays: 7 }
      const fixed = await handle.updateExperiment(ref, {
        variations: [{ name: 'slideshow', data }, ...variations.slice(1)],
        splits: shown,
      })
      expect(fixed).toMatchObject({ splits: shown, revision: 2 })
      expect(fixed.variations[0]?.data).toEqual(data)
      expect((await stored(h.adapter))?.experiments[0]?.splits).toEqual(counts)
    },
  )

  it('createExperiment stores locale overlays and returns them unmerged', async () => {
    const h = await emptyHarness()
    const handle = await make(h)
    const created = await handle.createExperiment(
      { name: 'a' },
      { name: 'control', data: DEFAULT, locales: { es: { trialDays: 9 } } },
      [{ ...slideshow, locales: { es: { trialDays: 9 } } }],
      [50, 50],
    )
    expect(created.control.locales).toEqual({ es: { trialDays: 9 } })
    expect(created.variations[0]?.locales).toEqual({ es: { trialDays: 9 } })
  })

  it('updateExperiment fixes a payload as a new revision', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc({ state: 'live' })))
    const handle = await make(h)
    await h.clock.advance(1000)
    const updated = await handle.updateExperiment(
      { name: 'paywall-2026' },
      { variations: [{ name: 'slideshow', data: { layout: 'slideshow', trialDays: 14 } }] },
      { operator: 'sk' },
    )
    expect(updated.revision).toBe(2)
    expect(updated.state).toBe('live')
    expect(updated.variations[0]?.data).toEqual({ layout: 'slideshow', trialDays: 14 })
    expect(updated.history.at(-1)).toMatchObject({
      change: 'update',
      revision: 2,
      operator: 'sk',
      at: updated.updatedAt,
    })
    expect(updated.updatedAt).toBe('2001-02-03T04:05:07.000Z')
  })

  it('updateExperiment changes a label alone in any state, with no new revision', async () => {
    const h = await startHarness(async (adapter) =>
      adapter.put('paywall', doc({ state: 'archived' })),
    )
    const handle = await make(h)
    const relabelled = await handle.updateExperiment(
      { name: 'paywall-2026' },
      { label: 'Paywall, second run' },
      { operator: 'sk' },
    )
    expect(relabelled.label).toBe('Paywall, second run')
    expect(relabelled.state).toBe('archived')
    expect(relabelled.revision).toBe(1)
    expect(relabelled.history.at(-1)).toMatchObject({ change: 'label', revision: 1 })
  })

  it('updateExperiment that changes nothing resolves to the current state and writes nothing', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    const before = await h.adapter.read('paywall.json', { maxBytes: 1_000_000 })
    const same = await handle.updateExperiment({ name: 'paywall-2026' }, { control })
    expect(same.revision).toBe(1)
    const after = await h.adapter.read('paywall.json', { maxBytes: 1_000_000 })
    expect(after.ok && after.status === 'found' && after.version).toBe(
      before.ok && before.status === 'found' && before.version,
    )
  })

  it('activateExperiment and deactivateExperiment give the times from the history', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    await h.clock.advance(1000)
    const live = await handle.activateExperiment({ name: 'paywall-2026' }, { operator: 'sk' })
    expect(live.state).toBe('live')
    expect(live.activatedAt).toBe(live.updatedAt)
    expect(live.deactivatedAt).toBeNull()
    expect(handle.getActiveExperiment()?.name).toBe('paywall-2026')
    await h.clock.advance(1000)
    const stopped = await handle.deactivateExperiment({ name: 'paywall-2026' })
    expect(stopped.state).toBe('stopped')
    expect(stopped.deactivatedAt).toBe(stopped.updatedAt)
    expect(stopped.activatedAt).toBe(live.activatedAt)
    expect(handle.getActiveExperiment()).toBeNull()
  })

  it('swapExperiment stops one and starts the other in one write', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc({ state: 'live' })))
    const handle = await make(h)
    await handle.createExperiment({ name: 'next' }, control, [slideshow], [50, 50])
    const writes = { count: 0 }
    const write = h.adapter.write.bind(h.adapter)
    h.adapter.write = (...args) => {
      writes.count += 1
      return write(...args)
    }
    const swapped = await handle.swapExperiment(
      { name: 'paywall-2026' },
      { name: 'next' },
      { operator: 'sk' },
    )
    expect(writes.count).toBe(1)
    expect(swapped.from.state).toBe('stopped')
    expect(swapped.to.state).toBe('live')
    expect(swapped.from.deactivatedAt).toBe(swapped.to.activatedAt)
    expect(swapped.from.history.at(-1)).toMatchObject({ change: 'swap', with: 'next' })
    expect(swapped.to.history.at(-1)).toMatchObject({ change: 'swap', with: 'paywall-2026' })
    expect(handle.getActiveExperiment()?.name).toBe('next')
  })

  it('archiveExperiment and unarchiveExperiment move an experiment out of and back into the listings', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    const archived = await handle.archiveExperiment({ name: 'paywall-2026' }, { operator: 'sk' })
    expect(archived.state).toBe('archived')
    expect(archived.archivedAt).toBe(archived.updatedAt)
    expect(handle.getAllExperiments()).toEqual([])
    const back = await handle.unarchiveExperiment({ name: 'paywall-2026' })
    expect(back.state).toBe('stopped')
    expect(back.archivedAt).toBeNull()
    expect(handle.getAllExperiments().map((e) => e.name)).toEqual(['paywall-2026'])
  })

  it('deleteExperiment removes an archived experiment and resolves to it as it was', async () => {
    const h = await startHarness(async (adapter) =>
      adapter.put('paywall', doc({ state: 'archived' })),
    )
    const handle = await make(h)
    const removed = await handle.deleteExperiment({ name: 'paywall-2026' }, { operator: 'sk' })
    expect(removed.name).toBe('paywall-2026')
    expect(removed.state).toBe('archived')
    expect((await stored(h.adapter))?.experiments).toEqual([])
    expect(await handle.getAllArchivedExperiments()).toEqual([])
  })

  it('getAllArchivedExperiments reads the archived experiments from the store', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    expect(await handle.getAllArchivedExperiments()).toEqual([])
    await h.adapter.put('paywall', doc({ name: 'elsewhere', state: 'archived' }))
    const archived = await handle.getAllArchivedExperiments()
    expect(archived.map((e) => [e.name, e.state])).toEqual([['elsewhere', 'archived']])
    expect(handle.getAllExperiments().every((e) => e.state !== 'archived')).toBe(true)
  })

  it('getAllArchivedExperiments is empty for an instance with no document', async () => {
    const h = await emptyHarness()
    expect(await (await make(h)).getAllArchivedExperiments()).toEqual([])
  })

  it('each write reads the current document from the store, not a stale copy', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc({ name: 'first' })))
    const handle = await make(h)
    await h.adapter.put('paywall', doc({ name: 'second' }))
    const live = await handle.activateExperiment({ name: 'second' })
    expect(live.state).toBe('live')
  })

  it('a write sets the operator in the history of every kind of call', async () => {
    const h = await emptyHarness()
    const handle = await make(h)
    const options = { operator: 'sk' }
    await handle.createExperiment({ name: 'a' }, control, [slideshow], [50, 50], options)
    await handle.createExperiment({ name: 'b' }, control, [slideshow], [50, 50], options)
    await handle.activateExperiment({ name: 'a' }, options)
    await handle.updateExperiment(
      { name: 'a' },
      { control: { name: 'control', data: { layout: 'x', trialDays: 1 } } },
      options,
    )
    await handle.updateExperiment({ name: 'a' }, { label: 'A' }, options)
    await handle.swapExperiment({ name: 'a' }, { name: 'b' }, options)
    await handle.deactivateExperiment({ name: 'b' }, options)
    await handle.archiveExperiment({ name: 'a' }, options)
    await handle.unarchiveExperiment({ name: 'a' }, options)
    await handle.archiveExperiment({ name: 'a' }, options)
    const document = await stored(h.adapter)
    const entries = document?.experiments.flatMap((e) => e.history) ?? []
    expect(entries.length).toBeGreaterThan(10)
    expect(entries.every((e) => e.operator === 'sk')).toBe(true)
    await handle.deleteExperiment({ name: 'a' }, options)
    expect((await stored(h.adapter))?.experiments.map((e) => e.name)).toEqual(['b'])
  })

  it('results are never null or a string', async () => {
    const h = await emptyHarness()
    const handle = await make(h)
    const results = [
      await handle.createExperiment({ name: 'a' }, control, [slideshow], [50, 50]),
      await handle.activateExperiment({ name: 'a' }),
      await handle.deactivateExperiment({ name: 'a' }),
      await handle.archiveExperiment({ name: 'a' }),
      await handle.deleteExperiment({ name: 'a' }),
    ]
    for (const result of results) expect(typeof result).toBe('object')
    for (const result of results) expect(result).not.toBeNull()
  })
})

describe('what a handle owned by the runtime does with a landed write', () => {
  it('serves the written experiment at once, before any refresh', async () => {
    const h = await startHarness()
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    expect(paywall.getVariation('u1').variation).toBeNull()
    await paywall.createExperiment({ name: 'a' }, control, [slideshow], [0, 100])
    await paywall.activateExperiment({ name: 'a' })
    expect(paywall.getVariation('u1').variation).toBe('slideshow')
    expect(h.runtime.getAllInstances()).toEqual(['paywall'])
    expect(h.runtime.getActiveInstances()).toEqual(['paywall'])
  })

  it('manage(name) writes reach the same instance the serving code reads', async () => {
    const h = await startHarness()
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    const admin = h.runtime.manage('paywall')
    await admin.createExperiment({ name: 'a' }, control, [slideshow], [0, 100])
    await admin.activateExperiment({ name: 'a' })
    expect(paywall.getVariation('u1').variation).toBe('slideshow')
    expect(paywall.getActiveExperiment()?.name).toBe('a')
  })

  it('a refused write leaves what is served untouched', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc({ state: 'live' })))
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    await paywall.activateExperiment({ name: 'paywall-2026' }).then(
      () => undefined,
      () => undefined,
    )
    expect(paywall.getActiveExperiment()?.name).toBe('paywall-2026')
    expect(paywall.getVariation('u1').experiment).toBe('paywall-2026')
  })
})
