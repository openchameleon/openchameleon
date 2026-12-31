import { afterEach, describe, expect, it, vi } from 'vitest'
import { openManagement } from '@/runtime/management.js'
import type { ExposureEvent } from '@/runtime/types.js'
import { control, DEFAULT, HANDLE_KINDS, slideshow } from '../helpers/management-kit.js'
import { backgroundHarness, bytesOf, doc, startHarness } from '../helpers/runtime-kit.js'
import type { Harness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const NAME = 'campaign-123'

/** Another process: it creates and starts a test on the instance, and says what the store then holds. */
async function startTest(h: Harness, name = NAME): Promise<string> {
  const admin = await openManagement(name, { storage: h.adapter })
  await admin.createExperiment({ name: 'subject' }, control, [slideshow], [50, 50])
  return (await admin.activateExperiment({ name: 'subject' })).configVersion
}

/** Holds back the answers of the store's reads, each with what the store held when it was asked. */
function slowReads(h: Harness) {
  const read = h.adapter.read.bind(h.adapter)
  const waiting: (() => void)[] = []
  let slow = true
  h.adapter.read = async (key, options) => {
    const answer = await read(key, options)
    if (slow) await new Promise<void>((resolve) => waiting.push(resolve))
    return answer
  }
  return {
    answer: () => waiting.shift()?.(),
    answerAtOnce: () => {
      slow = false
    },
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const held = (h: Harness, name = NAME): string | undefined =>
  h.chameleon.status().instances.find((one) => one.name === name)?.configVersion

afterEach(() => vi.restoreAllMocks())

describe('refreshInstance', () => {
  it('a server that has not refreshed serves the default and records nothing; after refreshInstance it serves the test', async () => {
    const exposures: ExposureEvent[] = []
    const h = await startHarness(async (a) => a.put('paywall', doc()), {
      onExposure: (event: ExposureEvent) => exposures.push(event),
    })
    const campaign = h.chameleon.getInstance(NAME, { default: DEFAULT })
    const live = await startTest(h)

    await h.clock.advance(INTERVAL / 2)
    expect(campaign.getVariation('u1').variation).toBeNull()
    expect(exposures).toEqual([])

    h.adapter.calls.list = 0
    h.adapter.calls.reads.length = 0
    expect(await h.chameleon.refreshInstance(NAME)).toEqual({ configVersion: live })
    expect(h.adapter.calls).toEqual({ list: 0, reads: [`${NAME}.json`] })
    expect(campaign.getVariation('u1').variation).not.toBeNull()
    expect(exposures).toHaveLength(1)
    expect(exposures[0]?.configVersion).toBe(live)
  })

  it('makes no request when the version asked for is held, and one read when it is not', async () => {
    const h = await startHarness()
    const live = await startTest(h)
    await h.chameleon.refreshInstance(NAME, { configVersion: live })
    h.adapter.calls.reads.length = 0
    expect(await h.chameleon.refreshInstance(NAME, { configVersion: live })).toEqual({
      configVersion: live,
    })
    expect(h.adapter.calls.reads).toEqual([])
    // A version this store does not hold: the caller sees what is held, and compares.
    expect(await h.chameleon.refreshInstance(NAME, { configVersion: 'f'.repeat(64) })).toEqual({
      configVersion: live,
    })
    expect(h.adapter.calls.reads).toEqual([`${NAME}.json`])
  })

  it('a call that waits is not answered from a read that began before the change it asks for', async () => {
    const h = await startHarness(async (a) => a.put(NAME, doc()))
    const before = held(h)
    const reads = slowReads(h)
    const early = h.chameleon.refreshInstance(NAME)
    await settle()
    // The read has its answer, the old document, and is on its way back when the change lands.
    await h.adapter.put(NAME, doc({ name: 'subject', state: 'live' }))
    const after = (async () => {
      const admin = await openManagement(NAME, { storage: h.adapter })
      return (await admin.readExperiments()).configVersion as string
    })()
    reads.answerAtOnce()
    const wanted = await after
    h.adapter.calls.reads.length = 0
    const late = [1, 2, 3].map(() => h.chameleon.refreshInstance(NAME, { configVersion: wanted }))
    reads.answer()
    expect(await early).toEqual({ configVersion: before })
    expect(await Promise.all(late)).toEqual([1, 2, 3].map(() => ({ configVersion: wanted })))
    expect(h.adapter.calls.reads).toEqual([`${NAME}.json`])
    expect(held(h)).toBe(wanted)
  })

  it('a slower scheduled refresh does not put the older document back', async () => {
    const h = await startHarness(async (a) => {
      await a.put('paywall', doc())
      await a.put(NAME, doc())
    })
    await h.adapter.put(NAME, doc({ name: 'older' }))
    const reads = slowReads(h)
    await h.clock.advance(INTERVAL + 1000)
    await settle()
    await h.adapter.put(NAME, doc({ name: 'newer', state: 'live' }))
    reads.answerAtOnce()
    const { configVersion } = await h.chameleon.refreshInstance(NAME)
    reads.answer()
    await h.clock.advance(0)
    expect(h.refreshes).toHaveLength(1)
    expect(held(h)).toBe(configVersion)
    expect(
      h.chameleon
        .manage(NAME)
        .getAllExperiments()
        .map(({ name }) => name),
    ).toEqual(['newer'])
  })

  it('reads again when a write of this process lands during the read, and keeps the written document', async () => {
    const h = await startHarness(async (a) => a.put(NAME, doc()))
    const handle = h.chameleon.manage(NAME)
    const reads = slowReads(h)
    const refreshing = h.chameleon.refreshInstance(NAME)
    await settle()
    reads.answerAtOnce()
    const { configVersion } = await handle.activateExperiment({ name: 'paywall-2026' })
    reads.answer()
    expect(await refreshing).toEqual({ configVersion })
    expect(held(h)).toBe(configVersion)
    expect(handle.getActiveExperiment()?.name).toBe('paywall-2026')
  })

  describe('while a scheduled refresh is under way', () => {
    /** A refresh that has asked for its documents and waits for one of them. */
    async function refreshing(h: Harness): Promise<{ finish: () => Promise<void> }> {
      const read = h.adapter.read.bind(h.adapter)
      let answer: () => void = () => undefined
      h.adapter.read = async (key, options) => {
        const result = await read(key, options)
        if (key === 'slow.json') await new Promise<void>((resolve) => (answer = resolve))
        return result
      }
      await h.adapter.put('slow', doc({ name: 'changed' }))
      await h.clock.advance(INTERVAL + 1000)
      return {
        finish: async () => {
          answer()
          await h.clock.advance(0)
        },
      }
    }
    const setup = async (a: Harness['adapter']): Promise<void> => {
      await a.put('slow', doc())
      await a.put(NAME, doc({ state: 'live' }))
    }

    it('an answer that only confirmed what is held stands, though the refresh had found the document gone', async () => {
      const h = await startHarness(setup)
      const { configVersion } = h.chameleon.status().instances[0] as { configVersion: string }
      const list = h.adapter.list.bind(h.adapter)
      // The listing is made in the moment between the removal of the file and its return.
      h.adapter.list = async (prefix) => {
        const listed = await list(prefix)
        if (!listed.ok) return listed
        return { ok: true, entries: listed.entries.filter(({ key }) => key !== `${NAME}.json`) }
      }
      const pass = await refreshing(h)
      h.adapter.list = list
      expect(await h.chameleon.refreshInstance(NAME)).toEqual({ configVersion })
      await pass.finish()
      expect(held(h)).toBe(configVersion)
      expect(h.lines('INSTANCE_REMOVED')).toEqual([])
    })

    it('an answer that there is no document stands, though the refresh had read one', async () => {
      const h = await startHarness(async (a) => a.put('slow', doc()))
      await h.adapter.put(NAME, doc({ state: 'live' }))
      const pass = await refreshing(h)
      h.adapter.remove(NAME)
      expect(await h.chameleon.refreshInstance(NAME)).toEqual({ configVersion: null })
      await pass.finish()
      expect(held(h)).toBeUndefined()
    })

    it('what the refresh asked for after a write of this process is taken from it', async () => {
      const h = await startHarness(setup)
      const list = h.adapter.list.bind(h.adapter)
      let listed: () => void = () => undefined
      h.adapter.list = async (prefix) => {
        const answer = await list(prefix)
        await new Promise<void>((resolve) => (listed = resolve))
        // As the store is once the write below, and another one after it, have landed.
        return answer.ok ? list(prefix) : answer
      }
      await h.clock.advance(INTERVAL + 1000)
      await h.chameleon.manage(NAME).updateExperiment({ name: 'paywall-2026' }, { label: 'mine' })
      const other = await openManagement(NAME, { storage: h.adapter })
      const { configVersion } = await other.updateExperiment(
        { name: 'paywall-2026' },
        { label: 'theirs' },
      )
      listed()
      await h.clock.advance(0)
      expect(held(h)).toBe(configVersion)
    })

    it('a document that came and went during the read of refreshInstance is not brought back by it', async () => {
      const h = await startHarness(async (a) => a.put('slow', doc()), { refreshIntervalMs: 5000 })
      await h.adapter.put(NAME, doc({ state: 'live' }))
      const read = h.adapter.read.bind(h.adapter)
      let answer: () => void = () => undefined
      h.adapter.read = async (key, options) => {
        h.adapter.read = read
        const result = await read(key, options)
        await new Promise<void>((resolve) => (answer = resolve))
        return result
      }
      const running = h.chameleon.refreshInstance(NAME)
      await settle()
      await h.clock.advance(6000)
      h.adapter.remove(NAME)
      await h.clock.advance(6000)
      expect(h.changes).toEqual([
        { changed: [NAME], removed: [] },
        { changed: [], removed: [NAME] },
      ])
      answer()
      expect(await running).toEqual({ configVersion: null })
      expect(held(h)).toBeUndefined()
    })
  })

  describe('a write of this process whose answer comes late', () => {
    /** The write lands at once; what the store says about it is held back until `answer()`. */
    function slowWrite(h: Harness) {
      const write = h.adapter.write.bind(h.adapter)
      let answer: () => void = () => undefined
      h.adapter.write = async (key, bytes, ifMatch) => {
        h.adapter.write = write
        const result = await write(key, bytes, ifMatch)
        await new Promise<void>((resolve) => (answer = resolve))
        return result
      }
      return { answer: () => answer() }
    }
    const names = (h: Harness): string[] =>
      h.chameleon
        .manage(NAME)
        .getAllExperiments()
        .map(({ name }) => name)

    const refreshes: [string, (h: Harness) => Promise<unknown>][] = [
      ['refreshInstance', (h) => h.chameleon.refreshInstance(NAME)],
      ['the scheduled refresh', (h) => h.clock.advance(INTERVAL + 1000)],
    ]
    it.each(refreshes)(
      'does not replace the newer document that %s has read',
      async (_, refresh) => {
        const h = await startHarness(async (a) => a.put(NAME, doc()))
        const late = slowWrite(h)
        const writing = h.chameleon
          .manage(NAME)
          .createExperiment({ name: 'mine' }, control, [slideshow], [50, 50])
        await settle()
        const other = await openManagement(NAME, { storage: h.adapter })
        const { configVersion } = await other.createExperiment(
          { name: 'theirs' },
          control,
          [slideshow],
          [50, 50],
        )
        await refresh(h)
        expect(names(h)).toEqual(['paywall-2026', 'mine', 'theirs'])
        late.answer()
        expect((await writing).name).toBe('mine')
        expect(names(h)).toEqual(['paywall-2026', 'mine', 'theirs'])
        expect(held(h)).toBe(configVersion)
      },
    )

    it('does not replace what a refresh read after it, though that refresh began before it', async () => {
      const h = await startHarness(async (a) => a.put(NAME, doc()))
      const list = h.adapter.list.bind(h.adapter)
      let listNow: () => void = () => undefined
      h.adapter.list = async (prefix) => {
        await new Promise<void>((resolve) => (listNow = resolve))
        return list(prefix)
      }
      await h.clock.advance(INTERVAL + 1000)
      const late = slowWrite(h)
      const writing = h.chameleon
        .manage(NAME)
        .createExperiment({ name: 'mine' }, control, [slideshow], [50, 50])
      await settle()
      const other = await openManagement(NAME, { storage: h.adapter })
      await other.createExperiment({ name: 'theirs' }, control, [slideshow], [50, 50])
      listNow()
      await h.clock.advance(0)
      expect(names(h)).toEqual(['paywall-2026', 'mine', 'theirs'])
      late.answer()
      await writing
      expect(names(h)).toEqual(['paywall-2026', 'mine', 'theirs'])
    })

    it.each(refreshes)(
      'does not bring back a document that %s found removed',
      async (_, refresh) => {
        const h = await startHarness(async (a) => {
          await a.put('paywall', doc())
          await a.put(NAME, doc())
        })
        const late = slowWrite(h)
        const writing = h.chameleon.manage(NAME).activateExperiment({ name: 'paywall-2026' })
        await settle()
        h.adapter.remove(NAME)
        await refresh(h)
        late.answer()
        await writing
        expect(held(h)).toBeUndefined()
      },
    )

    it.each(refreshes)(
      'does not bring back a document it created and %s found removed',
      async (_, refresh) => {
        const h = await startHarness(async (a) => a.put('paywall', doc()))
        const late = slowWrite(h)
        const writing = h.chameleon
          .manage(NAME)
          .createExperiment({ name: 'mine' }, control, [slideshow], [50, 50])
        await settle()
        await h.chameleon.refreshInstance(NAME)
        h.adapter.remove(NAME)
        await refresh(h)
        late.answer()
        await writing
        expect(held(h)).toBeUndefined()
      },
    )

    it.each(refreshes)(
      'is served when %s read the store before the write landed',
      async (_, refresh) => {
        const h = await startHarness(async (a) => a.put(NAME, doc()))
        await h.adapter.put(NAME, doc({ name: 'base' }))
        const write = h.adapter.write.bind(h.adapter)
        let land: () => void = () => undefined
        h.adapter.write = async (key, bytes, ifMatch) => {
          await new Promise<void>((resolve) => (land = resolve))
          return write(key, bytes, ifMatch)
        }
        const writing = h.chameleon.manage(NAME).activateExperiment({ name: 'base' })
        await settle()
        await refresh(h)
        expect(names(h)).toEqual(['base'])
        const reads = h.adapter.calls.reads.length
        const changes = h.changes.length
        land()
        const { configVersion } = await writing
        expect(held(h)).toBe(configVersion)
        // What was held is what the write replaced, so the write is newer: nothing to ask, nor to tell.
        expect(h.adapter.calls.reads).toHaveLength(reads)
        expect(h.changes).toHaveLength(changes)
      },
    )
  })

  describe('a refresh that reads what this process wrote during it', () => {
    it.each([
      ['a write', (h: Harness) => h.chameleon.manage(NAME).activateExperiment({ name: 'base' }), 0],
      [
        'refreshInstance after a change elsewhere',
        async (h: Harness) => {
          await h.adapter.put(NAME, doc({ name: 'base', state: 'live' }))
          await h.chameleon.refreshInstance(NAME)
        },
        1,
      ],
    ])(
      'raises no change of its own after %s, and names nothing in refresh',
      async (_, act, told) => {
        const h = await startHarness(async (a) => a.put(NAME, doc({ name: 'base' })))
        const refreshes: unknown[] = []
        h.chameleon.on('refresh', (info) => refreshes.push(info))
        const list = h.adapter.list.bind(h.adapter)
        let listNow: () => void = () => undefined
        h.adapter.list = async (prefix) => {
          await new Promise<void>((resolve) => (listNow = resolve))
          return list(prefix)
        }
        await h.clock.advance(INTERVAL + 1000)
        await act(h)
        const version = held(h)
        listNow()
        await h.clock.advance(0)
        expect(h.changes).toHaveLength(told)
        expect(refreshes).toEqual([{ changed: [], removed: [] }])
        expect(held(h)).toBe(version)
      },
    )
  })

  it.each(['unreachable', 'accessDenied', 'failed', 'throw'] as const)(
    'a store that answers %s rejects with STORAGE_FAILED, and the last good copy keeps serving',
    async (fault) => {
      const h = await startHarness(async (a) => a.put(NAME, doc({ state: 'live' })))
      const campaign = h.chameleon.getInstance(NAME, { default: DEFAULT })
      const before = held(h)
      h.adapter.readFault = fault
      await expect(h.chameleon.refreshInstance(NAME)).rejects.toMatchObject({
        name: 'StorageError',
        code: 'STORAGE_FAILED',
        message: expect.stringContaining(`instance '${NAME}' was not refreshed`) as string,
      })
      expect(held(h)).toBe(before)
      expect(campaign.getVariation('u1').variation).not.toBeNull()
      expect(h.changes).toEqual([])
      h.adapter.readFault = undefined
      expect(await h.chameleon.refreshInstance(NAME)).toEqual({ configVersion: before })
    },
  )

  it.each([
    ['is not JSON', bytesOf('{broken'), 'not valid JSON'],
    ['has a newer format', bytesOf('{"formatVersion":99,"experiments":[]}'), 'is newer than'],
  ])('a document that %s rejects, and the last good copy keeps serving', async (_, bytes, why) => {
    const h = await startHarness(async (a) => a.put(NAME, doc({ state: 'live' })))
    const before = held(h)
    await h.adapter.put(NAME, bytes)
    await expect(h.chameleon.refreshInstance(NAME)).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
      message: expect.stringContaining(why) as string,
    })
    expect(held(h)).toBe(before)
  })

  it('an adapter that answers unchanged to a first read rejects, and nothing is served from it', async () => {
    const h = await startHarness()
    h.adapter.read = () => Promise.resolve({ ok: true, status: 'unchanged', version: '1' })
    await expect(h.chameleon.refreshInstance(NAME)).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
      message: expect.stringContaining('answered unchanged') as string,
    })
    expect(held(h)).toBeUndefined()
  })

  it('answers null when the store has no document, and an instance that lost its own serves the default', async () => {
    const h = await startHarness(async (a) => a.put(NAME, doc({ state: 'live' })))
    const campaign = h.chameleon.getInstance(NAME, { default: DEFAULT })
    expect(await h.chameleon.refreshInstance('nothing-here')).toEqual({ configVersion: null })
    expect(h.lines('INSTANCE_REMOVED')).toEqual([])
    h.adapter.remove(NAME)
    expect(await h.chameleon.refreshInstance(NAME)).toEqual({ configVersion: null })
    expect(campaign.getVariation('u1').variation).toBeNull()
    expect(h.lines('INSTANCE_REMOVED').map(({ fields }) => fields.instance)).toEqual([NAME])
    expect(h.changes).toEqual([{ changed: [], removed: [NAME] }])
  })

  it('raises change once for what it brought in, nothing when nothing changed, and never refresh', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    await startTest(h)
    await h.chameleon.refreshInstance(NAME)
    await h.chameleon.refreshInstance(NAME)
    expect(h.changes).toEqual([{ changed: [NAME], removed: [] }])
    expect(Object.isFrozen(h.changes[0]) && Object.isFrozen(h.changes[0]?.changed)).toBe(true)
    await h.clock.advance(INTERVAL + 1000)
    // The scheduled refresh finds that document held already.
    expect(h.changes).toHaveLength(1)
    expect(h.refreshes).toEqual([{ changed: [], removed: [] }])
  })

  it('leaves lastGoodRefreshAt alone: one instance says nothing about the others', async () => {
    const h = await startHarness(async (a) => a.put(NAME, doc()))
    const { lastGoodRefreshAt } = h.chameleon.status()
    await h.clock.advance(10_000)
    await h.chameleon.refreshInstance(NAME)
    expect(h.chameleon.status().lastGoodRefreshAt).toBe(lastGoodRefreshAt)
  })

  it('serves before the store could be listed, while a write that was only made here stays unserved', async () => {
    const h = await backgroundHarness(async (a) => {
      a.listFault = 'unreachable'
      await a.put(NAME, doc({ state: 'live' }))
    })
    const campaign = h.chameleon.getInstance(NAME, { default: DEFAULT })
    expect(campaign.getVariation('u1').variation).toBeNull()
    const { configVersion } = await h.chameleon.refreshInstance(NAME)
    expect(campaign.getVariation('u1').variation).not.toBeNull()
    await h.chameleon
      .manage('other')
      .createExperiment({ name: 'x' }, control, [slideshow], [50, 50])
    expect(h.chameleon.status()).toMatchObject({
      ready: false,
      instances: [{ name: NAME, configVersion }],
    })
    // Nothing served has changed for a server that is not ready yet: its listeners wait for ready.
    expect(h.changes).toEqual([])
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL + 1000)
    expect(h.chameleon.getAllInstances()).toEqual([NAME, 'other'])
    expect(h.ready).toHaveLength(1)
  })

  it('a store that never answers rejects at the deadline, and the next call reads again', async () => {
    // A long interval must not make the caller wait longer.
    const h = await startHarness(async (a) => a.put(NAME, doc()), { refreshIntervalMs: 3_600_000 })
    const read = h.adapter.read.bind(h.adapter)
    h.adapter.read = () => new Promise(() => undefined)
    const refused = expect(h.chameleon.refreshInstance(NAME)).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
      cause: expect.objectContaining({
        message: 'the store did not answer within 30000 ms',
      }) as Error,
    })
    await settle()
    expect(h.clock.held).toBe(1)
    await h.clock.advance(30_000)
    await refused
    expect(h.clock.held).toBe(0)
    h.adapter.read = read
    expect(await h.chameleon.refreshInstance(NAME)).toEqual({ configVersion: held(h) })
    expect(h.clock.held).toBe(0)
  })

  it('close() ends a read that is under way with CLOSED, and later calls too, except for a version that is held', async () => {
    const h = await startHarness(async (a) => a.put(NAME, doc()))
    const configVersion = held(h) as string
    h.adapter.read = () => new Promise(() => undefined)
    const waiting = [h.chameleon.refreshInstance(NAME), h.chameleon.refreshInstance(NAME)]
    const refused = waiting.map((one) => expect(one).rejects.toMatchObject({ code: 'CLOSED' }))
    await settle()
    await h.chameleon.close()
    await Promise.all(refused)
    expect(h.clock.pending).toBe(0)
    await expect(h.chameleon.refreshInstance(NAME)).rejects.toMatchObject({ code: 'CLOSED' })
    expect(await h.chameleon.refreshInstance(NAME, { configVersion })).toEqual({ configVersion })
    expect(h.clock.pending).toBe(0)
  })

  it('rejects for arguments that cannot be right, before any request', async () => {
    const h = await startHarness()
    h.adapter.calls.reads.length = 0
    await expect(h.chameleon.refreshInstance('No Such Name')).rejects.toMatchObject({
      code: 'INVALID_NAME',
    })
    for (const configVersion of [null, 7]) {
      await expect(
        h.chameleon.refreshInstance(NAME, { configVersion } as never),
      ).rejects.toBeInstanceOf(TypeError)
    }
    expect(h.adapter.calls.reads).toEqual([])
  })
})

describe('configVersion on what the management calls return', () => {
  describe.each(HANDLE_KINDS)('$label', ({ make }) => {
    it('after every write, and from readExperiments, it is what status() shows once a server has loaded the document', async () => {
      const h = await startHarness()
      const handle = await make(h)
      const loaded = async (): Promise<string | undefined> => {
        const other = await startHarness(async (a) => {
          const read = await h.adapter.read('paywall.json', { maxBytes: 1_000_000 })
          if (read.ok && read.status === 'found') await a.put('paywall', read.bytes)
        })
        return held(other, 'paywall')
      }
      const seen: string[] = []
      const check = async (configVersion: string): Promise<void> => {
        expect(configVersion).toBe(await loaded())
        const read = await handle.readExperiments()
        expect(read.configVersion).toBe(configVersion)
        expect(read.experiments.every((one) => one.configVersion === configVersion)).toBe(true)
        expect(read.version).not.toBe(configVersion)
        expect(handle.getAllExperiments().every((one) => one.configVersion === configVersion)).toBe(
          true,
        )
        seen.push(configVersion)
      }
      const a = { name: 'a' }
      const b = { name: 'b' }
      await check((await handle.createExperiment(a, control, [slideshow], [50, 50])).configVersion)
      await check((await handle.createExperiment(b, control, [slideshow], [50, 50])).configVersion)
      await check((await handle.updateExperiment(a, { label: 'A' })).configVersion)
      await check((await handle.activateExperiment(a)).configVersion)
      const swapped = await handle.swapExperiment(a, b)
      expect(swapped.from.configVersion).toBe(swapped.to.configVersion)
      await check(swapped.to.configVersion)
      await check((await handle.deactivateExperiment(b)).configVersion)
      await check((await handle.archiveExperiment(a)).configVersion)
      expect((await handle.getAllArchivedExperiments()).map((one) => one.configVersion)).toEqual([
        seen.at(-1),
      ])
      await check((await handle.unarchiveExperiment(a)).configVersion)
      await check((await handle.archiveExperiment(a)).configVersion)
      const removed = await handle.deleteExperiment(a)
      expect(removed.name).toBe('a')
      await check(removed.configVersion)
      expect(new Set(seen).size).toBe(seen.length)
      // A change that leaves everything as it was writes nothing, and says what is there.
      expect((await handle.updateExperiment(b, {})).configVersion).toBe(seen.at(-1))
    })
  })
})
