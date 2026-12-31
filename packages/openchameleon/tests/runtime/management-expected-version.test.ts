import { describe, expect, it } from 'vitest'
import { serializeDocument } from '@/core/document.js'
import { ConflictError } from '@/core/errors.js'
import type { ManagementHandle, WriteOptions } from '@/runtime/types.js'
import { doc, startHarness } from '../helpers/runtime-kit.js'
import type { DocSpec, Harness } from '../helpers/runtime-kit.js'
import type { DEFAULT } from '../helpers/management-kit.js'
import { control, HANDLE_KINDS, slideshow, stored, storedText } from '../helpers/management-kit.js'

type Handle = ManagementHandle<typeof DEFAULT>

/** One management call that writes: the document it starts from and how it is made. */
interface Case {
  readonly label: string
  readonly spec?: DocSpec
  /** Anything the call needs beside the stored document, written without an expected version. */
  readonly prepare?: (handle: Handle) => Promise<unknown>
  readonly call: (handle: Handle, options: WriteOptions) => Promise<unknown>
}

const ref = { name: 'paywall-2026' }

const CASES: readonly Case[] = [
  {
    label: 'createExperiment',
    call: (h, o) => h.createExperiment({ name: 'second' }, control, [slideshow], [50, 50], o),
  },
  {
    label: 'updateExperiment',
    call: (h, o) => h.updateExperiment(ref, { label: 'A label' }, o),
  },
  { label: 'activateExperiment', call: (h, o) => h.activateExperiment(ref, o) },
  {
    label: 'deactivateExperiment',
    spec: { state: 'live' },
    call: (h, o) => h.deactivateExperiment(ref, o),
  },
  {
    label: 'swapExperiment',
    spec: { state: 'live' },
    prepare: (h) => h.createExperiment({ name: 'next' }, control, [slideshow], [50, 50]),
    call: (h, o) => h.swapExperiment(ref, { name: 'next' }, o),
  },
  { label: 'archiveExperiment', call: (h, o) => h.archiveExperiment(ref, o) },
  {
    label: 'unarchiveExperiment',
    spec: { state: 'archived' },
    call: (h, o) => h.unarchiveExperiment(ref, o),
  },
  {
    label: 'deleteExperiment',
    spec: { state: 'archived' },
    call: (h, o) => h.deleteExperiment(ref, o),
  },
]

/** A write by someone else, made through a second handle on the same store. */
const rivalWrite = (h: Harness): Promise<unknown> =>
  h.runtime.manage('paywall').createExperiment({ name: 'rival' }, control, [slideshow], [50, 50])

describe.each(HANDLE_KINDS)('expectedVersion on $label', ({ make }) => {
  describe.each(CASES)('$label', (c) => {
    const start = async (): Promise<{ h: Harness; handle: Handle }> => {
      const h = await startHarness(async (adapter) => adapter.put('paywall', doc(c.spec)))
      const handle = await make(h)
      await c.prepare?.(handle)
      return { h, handle }
    }

    it('succeeds with the version that was read, and the document moves on', async () => {
      const { h, handle } = await start()
      const { version } = await handle.readExperiments()
      await c.call(handle, { expectedVersion: version })
      expect(await storedText(h.adapter)).not.toBe('<none>')
      const after = await handle.readExperiments()
      expect(after.version).not.toBe(version)
    })

    it('is refused as CONFLICT and writes nothing when the document moved on after the read', async () => {
      const { h, handle } = await start()
      const { version } = await handle.readExperiments()
      await rivalWrite(h)
      const before = await storedText(h.adapter)
      const error = await c.call(handle, { expectedVersion: version }).then(
        () => undefined,
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(ConflictError)
      expect((error as ConflictError).code).toBe('CONFLICT')
      expect(await storedText(h.adapter)).toBe(before)
    })

    it('without the option applies to whatever the store holds, as before', async () => {
      const { h, handle } = await start()
      await rivalWrite(h)
      await c.call(handle, {})
      expect((await stored(h.adapter))?.experiments.some((e) => e.name === 'rival')).toBe(true)
    })
  })

  it('reports a change that would be refused on the newer document as CONFLICT, not as its own refusal', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    const { version } = await handle.readExperiments()
    await h.adapter.put('paywall', doc({ name: 'elsewhere' }))
    await expect(
      handle.activateExperiment(ref, { expectedVersion: version }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  })

  it('refuses a stale version even for a change that would leave the document as it is', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    const { version } = await handle.readExperiments()
    await rivalWrite(h)
    await expect(
      handle.updateExperiment(ref, { splits: [50, 50] }, { expectedVersion: version }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('a null version means the instance had no document: it creates one, and is refused once one exists', async () => {
    const h = await startHarness()
    const handle = await make(h)
    const none = await handle.readExperiments()
    expect(none).toEqual({ version: null, configVersion: null, experiments: [] })
    await rivalWrite(h)
    await expect(
      handle.createExperiment({ name: 'mine' }, control, [slideshow], [50, 50], {
        expectedVersion: none.version,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const empty = await startHarness()
    const fresh = await make(empty)
    await fresh.createExperiment({ name: 'mine' }, control, [slideshow], [50, 50], {
      expectedVersion: null,
    })
    expect((await stored(empty.adapter))?.experiments.map((e) => e.name)).toEqual(['mine'])
  })

  it('a version string for an instance whose document is gone is refused as CONFLICT', async () => {
    const h = await startHarness()
    const handle = await make(h)
    await expect(
      handle.createExperiment({ name: 'mine' }, control, [slideshow], [50, 50], {
        expectedVersion: 'was-there',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await storedText(h.adapter)).toBe('<none>')
  })
})

describe.each(HANDLE_KINDS)('readExperiments on $label', ({ make }) => {
  it('lists every experiment in every state from one read, with the version of that read', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()))
    const handle = await make(h)
    await handle.createExperiment({ name: 'old' }, control, [slideshow], [50, 50])
    await handle.archiveExperiment({ name: 'old' })
    const before = h.adapter.calls.reads.length
    const read = await handle.readExperiments()
    expect(h.adapter.calls.reads.length).toBe(before + 1)
    expect(read.experiments.map((e) => [e.name, e.state])).toEqual([
      ['paywall-2026', 'draft'],
      ['old', 'archived'],
    ])
    expect(typeof read.version).toBe('string')
    expect((await handle.readExperiments()).version).toBe(read.version)
  })

  it('answers with a version for an instance that has no document: null', async () => {
    const h = await startHarness()
    expect(await (await make(h)).readExperiments()).toEqual({
      version: null,
      configVersion: null,
      experiments: [],
    })
  })
})

describe('a stale version and a document that would be too large', () => {
  const limit = serializeDocument(doc()).byteLength + 600
  const big = { name: 'control', data: { layout: 'x'.repeat(2000), trialDays: 7 } }

  it('is refused as CONFLICT, not as DOCUMENT_TOO_LARGE', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()), {
      maxDocumentBytes: limit,
    })
    const handle = h.runtime.manage('paywall')
    const { version } = await handle.readExperiments()
    await handle.createExperiment({ name: 'rival' }, control, [slideshow], [50, 50])
    await expect(
      handle.createExperiment({ name: 'big' }, big, [slideshow], [50, 50], {
        expectedVersion: version,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('with the current version the same change is still DOCUMENT_TOO_LARGE', async () => {
    const h = await startHarness(async (adapter) => adapter.put('paywall', doc()), {
      maxDocumentBytes: limit,
    })
    const handle = h.runtime.manage('paywall')
    const { version } = await handle.readExperiments()
    await expect(
      handle.createExperiment({ name: 'big' }, big, [slideshow], [50, 50], {
        expectedVersion: version,
      }),
    ).rejects.toMatchObject({ code: 'DOCUMENT_TOO_LARGE' })
  })
})
