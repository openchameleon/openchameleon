import { describe, expect, it } from 'vitest'
import { serializeDocument } from '@/core/document.js'
import { ConflictError, NotFoundError, StorageError, ValidationError } from '@/core/errors.js'
import type { ErrorCode, ChameleonError } from '@/core/errors.js'
import { openManagement } from '@/runtime/management.js'
import type { ManagementHandle } from '@/runtime/types.js'
import { storageFailure } from '@/storage/adapter-kit.js'
import {
  arm,
  bytesOf,
  doc,
  startHarness,
  translatedBytes,
  OLD_FORMAT_ADVICE,
} from '../helpers/runtime-kit.js'
import type { Harness } from '../helpers/runtime-kit.js'
import { control, DEFAULT, slideshow, storedText } from '../helpers/management-kit.js'

type Handle = ManagementHandle<typeof DEFAULT>

/** Run a call that must be refused; check the error, its class and that the store is as it was. */
async function refused(
  h: Harness,
  call: () => Promise<unknown>,
  code: ErrorCode,
  kind: abstract new (...args: never[]) => ChameleonError,
): Promise<ChameleonError> {
  const faults = { read: h.adapter.readFault }
  h.adapter.readFault = undefined
  const before = await storedText(h.adapter)
  h.adapter.readFault = faults.read
  let error: unknown
  try {
    await call()
  } catch (caught) {
    error = caught
  }
  h.adapter.readFault = undefined
  expect(error, `a call that must be refused with ${code} resolved`).toBeInstanceOf(kind)
  expect((error as ChameleonError).code).toBe(code)
  expect(await storedText(h.adapter)).toBe(before)
  return error as ChameleonError
}

const withDoc = (spec: Parameters<typeof doc>[0] = {}, options = {}): Promise<Harness> =>
  startHarness(async (adapter) => adapter.put('paywall', doc(spec)), options)

const admin = (h: Harness): Handle => h.runtime.manage('paywall') as Handle
const paywall = (h: Harness): Handle =>
  h.runtime.getInstance('paywall', { default: DEFAULT }) as Handle

describe('every error a management call can raise, one test each', () => {
  it('INVALID_NAME: a name that breaks the grammar', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).createExperiment({ name: 'Not A Name' }, control, [slideshow], [50, 50]),
      'INVALID_NAME',
      ValidationError,
    )
  })

  it.each([
    ['a path-climbing name', '../x'],
    ['a name with a slash', 'a/b'],
    ['a name with a NUL', 'a\u0000b'],
    ['a name of 65 characters', 'a'.repeat(65)],
  ])(
    'INVALID_NAME: %s on chameleon.manage and getInstance, before any read',
    async (_what, hostile) => {
      const h = await withDoc()
      const before = { reads: h.adapter.calls.reads.length, list: h.adapter.calls.list }
      for (const open of [
        () => h.runtime.manage(hostile),
        () => h.runtime.getInstance(hostile, { default: DEFAULT }),
      ]) {
        expect(open).toThrow(ValidationError)
        expect(open).toThrow(expect.objectContaining({ code: 'INVALID_NAME' }))
      }
      expect(h.adapter.calls.reads.length).toBe(before.reads)
      expect(h.adapter.calls.list).toBe(before.list)
    },
  )

  it('INVALID_NAME: a label with control characters', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).updateExperiment({ name: 'paywall-2026' }, { label: 'bad\u0000label' }),
      'INVALID_NAME',
      ValidationError,
    )
  })

  it('INVALID_NAME: an empty operator', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }, { operator: '' }),
      'INVALID_NAME',
      ValidationError,
    )
  })

  it('INVALID_NAME: a malformed locale tag', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        admin(h).createExperiment(
          { name: 'a' },
          { name: 'control', data: DEFAULT, locales: { 'not a tag': { trialDays: 1 } } },
          [{ ...slideshow, locales: { 'not a tag': { trialDays: 1 } } }],
          [50, 50],
        ),
      'INVALID_NAME',
      ValidationError,
    )
  })

  it('INVALID_PAYLOAD: a payload that does not match the default on an instance', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        paywall(h).createExperiment(
          { name: 'a' },
          control,
          [{ name: 'slideshow', data: { layout: 'slideshow' } as never }],
          [50, 50],
        ),
      'INVALID_PAYLOAD',
      ValidationError,
    )
  })

  it('INVALID_PAYLOAD: only a variation payload is wrong in an update, the control is not sent', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        paywall(h).updateExperiment(
          { name: 'paywall-2026' },
          { variations: [{ name: 'slideshow', data: { layout: 'slideshow' } as never }] },
        ),
      'INVALID_PAYLOAD',
      ValidationError,
    )
  })

  it('INVALID_PAYLOAD: a changed payload on an instance that fails its validate', async () => {
    const h = await withDoc()
    const checked = h.runtime.getInstance('paywall', {
      default: DEFAULT,
      validate: (p): p is typeof DEFAULT =>
        typeof p === 'object' && p !== null && (p as { trialDays?: number }).trialDays === 7,
    })
    await refused(
      h,
      () =>
        checked.updateExperiment(
          { name: 'paywall-2026' },
          { control: { name: 'control', data: { layout: 'x', trialDays: 8 } } },
        ),
      'INVALID_PAYLOAD',
      ValidationError,
    )
  })

  it('INVALID_PAYLOAD: a locale overlay that merged over its base fails the check', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        paywall(h).updateExperiment(
          { name: 'paywall-2026' },
          {
            control: { name: 'control', data: DEFAULT, locales: { es: { trialDays: 'seven' } } },
            variations: [{ ...slideshow, locales: { es: { trialDays: 'seven' } } }],
          },
        ),
      'INVALID_PAYLOAD',
      ValidationError,
    )
  })

  it('INVALID_PAYLOAD: a forbidden key in a payload, even with no default to check against', async () => {
    const h = await withDoc()
    const hostile = JSON.parse('{"__proto__":{"x":1},"layout":"a","trialDays":1}')
    await refused(
      h,
      () =>
        admin(h).updateExperiment(
          { name: 'paywall-2026' },
          { control: { name: 'control', data: hostile } },
        ),
      'INVALID_PAYLOAD',
      ValidationError,
    )
  })

  it('INVALID_PAYLOAD: a payload that is not plain JSON data', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        admin(h).createExperiment(
          { name: 'a' },
          { name: 'control', data: { when: new Date() } as never },
          [slideshow],
          [50, 50],
        ),
      'INVALID_PAYLOAD',
      ValidationError,
    )
  })

  it('INVALID_NAME: a written locale tag may have at most 35 characters', async () => {
    const h = await withDoc()
    const locales = { 'abc-Latn-x-aaaaaaaa-bbbbbbbb-ccccccc': {} }
    await refused(
      h,
      () =>
        admin(h).createExperiment(
          { name: 'a' },
          { ...control, locales },
          [{ ...slideshow, locales }],
          [50, 50],
        ),
      'INVALID_NAME',
      ValidationError,
    )
  })

  it('DOCUMENT_TOO_LARGE: a change that would make the document bigger than maxDocumentBytes', async () => {
    const h = await withDoc({}, { maxDocumentBytes: serializeDocument(doc()).byteLength + 100 })
    const error = await refused(
      h,
      () => admin(h).createExperiment({ name: 'second' }, control, [slideshow], [50, 50]),
      'DOCUMENT_TOO_LARGE',
      ValidationError,
    )
    expect(error.message).toContain('delete archived experiments')
  })

  it('DOCUMENT_TOO_LARGE: when not even archiving fits, the message gives the way out, which works', async () => {
    const full = serializeDocument(doc({ state: 'draft' })).byteLength
    const h = await withDoc({ state: 'draft' }, { maxDocumentBytes: full })
    const ref = { name: 'paywall-2026' }
    const error = await refused(
      h,
      () => admin(h).archiveExperiment(ref),
      'DOCUMENT_TOO_LARGE',
      ValidationError,
    )
    expect(error.message).toContain('management handle in code with a larger maxDocumentBytes')
    expect(error.message).toContain('openchameleon command is capped at 1 MiB')
    const wide = await openManagement('paywall', {
      storage: h.adapter,
      maxDocumentBytes: 2 * full,
    })
    await wide.archiveExperiment(ref)
    await wide.deleteExperiment(ref)
    await expect(admin(h).readExperiments()).resolves.toMatchObject({ experiments: [] })
  })

  it('DOCUMENT_TOO_LARGE: a stored document already over the limit refuses every call, and the message offers only a higher limit', async () => {
    const h = await startHarness(undefined, { maxDocumentBytes: 3000 })
    await h.adapter.put(
      'paywall',
      doc({ state: 'archived', control: arm('control', { text: 'x'.repeat(4000) }) }),
    )
    for (const call of [
      () => admin(h).deleteExperiment({ name: 'paywall-2026' }),
      () => admin(h).unarchiveExperiment({ name: 'paywall-2026' }),
      () => admin(h).getAllArchivedExperiments(),
    ]) {
      const error = await refused(h, call, 'DOCUMENT_TOO_LARGE', ValidationError)
      expect(error.message).toContain('raise maxDocumentBytes')
      expect(error.message).toContain('openchameleon command is capped at 1 MiB')
      expect(error.message).not.toContain('delete')
    }
  })

  it('DOCUMENT_TOO_LARGE: the same when the adapter lets the oversize bytes through and the parser refuses them', async () => {
    const h = await startHarness(undefined, { maxDocumentBytes: 3000 }, { ignoreMaxBytes: true })
    await h.adapter.put(
      'paywall',
      doc({ state: 'archived', control: arm('control', { text: 'x'.repeat(4000) }) }),
    )
    const error = await refused(
      h,
      () => admin(h).deleteExperiment({ name: 'paywall-2026' }),
      'DOCUMENT_TOO_LARGE',
      ValidationError,
    )
    expect(error.message).toContain('raise maxDocumentBytes')
    expect(error.message).not.toContain('delete')
  })

  it('DOCUMENT_TOO_LARGE: the store answers tooLarge to the read', async () => {
    const h = await withDoc()
    h.adapter.readFault = 'tooLarge'
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'DOCUMENT_TOO_LARGE',
      ValidationError,
    )
  })

  it('DOCUMENT_TOO_LARGE: the store answers tooLarge to the write, and the message points at the store, not at raising the limit', async () => {
    const h = await withDoc()
    h.adapter.write = () => Promise.resolve(storageFailure('tooLarge'))
    const error = await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'DOCUMENT_TOO_LARGE',
      ValidationError,
    )
    // The library never sends more than maxDocumentBytes, so raising it cannot help here.
    expect(error.message).toContain("the store's own limit is lower")
    expect(error.message).not.toContain('raise maxDocumentBytes')
  })

  it('INVALID_SPLIT_TABLE: percentages that do not sum to 100', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).createExperiment({ name: 'a' }, control, [slideshow], [60, 50]),
      'INVALID_SPLIT_TABLE',
      ValidationError,
    )
  })

  it('EXPERIMENT_EXISTS: a name already used, archived experiments included', async () => {
    const h = await withDoc({ state: 'archived' })
    await refused(
      h,
      () => admin(h).createExperiment({ name: 'paywall-2026' }, control, [slideshow], [50, 50]),
      'EXPERIMENT_EXISTS',
      ValidationError,
    )
  })

  it('ANOTHER_EXPERIMENT_LIVE: an activation while another is live', async () => {
    const h = await withDoc({ state: 'live' })
    await admin(h).createExperiment({ name: 'next' }, control, [slideshow], [50, 50])
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'next' }),
      'ANOTHER_EXPERIMENT_LIVE',
      ValidationError,
    )
  })

  it('INVALID_STATE: a deactivation of an experiment that is not live', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).deactivateExperiment({ name: 'paywall-2026' }),
      'INVALID_STATE',
      ValidationError,
    )
  })

  it('INVALID_STATE: a swap whose first experiment is not live', async () => {
    const h = await withDoc()
    await admin(h).createExperiment({ name: 'next' }, control, [slideshow], [50, 50])
    await refused(
      h,
      () => admin(h).swapExperiment({ name: 'paywall-2026' }, { name: 'next' }),
      'INVALID_STATE',
      ValidationError,
    )
  })

  it('LIVE_CHANGE_REFUSED: a split change on a live experiment', async () => {
    const h = await withDoc({ state: 'live' })
    await refused(
      h,
      () => admin(h).updateExperiment({ name: 'paywall-2026' }, { splits: [10, 90] }),
      'LIVE_CHANGE_REFUSED',
      ValidationError,
    )
  })

  it('EXPERIMENT_IS_LIVE: archiving a live experiment', async () => {
    const h = await withDoc({ state: 'live' })
    await refused(
      h,
      () => admin(h).archiveExperiment({ name: 'paywall-2026' }),
      'EXPERIMENT_IS_LIVE',
      ValidationError,
    )
  })

  it('NOT_ARCHIVED: deleting an experiment that is not archived', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).deleteExperiment({ name: 'paywall-2026' }),
      'NOT_ARCHIVED',
      ValidationError,
    )
  })

  it('CONTINUE_FROM_MISMATCH: continueFrom with arms that differ from the earlier experiment', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        admin(h).createExperiment(
          { name: 'next' },
          control,
          [{ name: 'other-arm', data: DEFAULT }],
          undefined,
          { continueFrom: 'paywall-2026' },
        ),
      'CONTINUE_FROM_MISMATCH',
      ValidationError,
    )
  })

  it('CONTINUE_FROM_MISMATCH: splits given with continueFrom', async () => {
    const h = await withDoc()
    const error = await refused(
      h,
      () =>
        admin(h).createExperiment({ name: 'next' }, control, [slideshow], [50, 50], {
          continueFrom: 'paywall-2026',
        }),
      'CONTINUE_FROM_MISMATCH',
      ValidationError,
    )
    expect(error.message).toContain('leave the splits out')
  })

  it('CONTINUE_FROM_MISMATCH: continueFrom_refuses_a_unit_mismatch through the management handle', async () => {
    const h = await withDoc()
    const error = await refused(
      h,
      () =>
        admin(h).createExperiment(
          { name: 'next', unit: 'session' },
          control,
          [slideshow],
          undefined,
          {
            continueFrom: 'paywall-2026',
          },
        ),
      'CONTINUE_FROM_MISMATCH',
      ValidationError,
    )
    expect(error.message).toContain('"session"')
    expect(error.message).toContain('"user"')
  })

  it('LOCALES_INCOMPLETE: arms that do not cover the same locales', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        admin(h).createExperiment(
          { name: 'a' },
          { name: 'control', data: DEFAULT, locales: { es: { trialDays: 1 } } },
          [slideshow],
          [50, 50],
        ),
      'LOCALES_INCOMPLETE',
      ValidationError,
    )
  })

  it('CONFLICT: another write lands between the read and the write', async () => {
    const h = await withDoc()
    const write = h.adapter.write.bind(h.adapter)
    h.adapter.write = async (key, bytes, ifMatch) => {
      await h.adapter.put('paywall', doc({ name: 'someone-else' }))
      return write(key, bytes, ifMatch)
    }
    const before = await storedText(h.adapter)
    const error = await admin(h)
      .activateExperiment({ name: 'paywall-2026' })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      )
    expect(error).toBeInstanceOf(ConflictError)
    expect((error as ConflictError).code).toBe('CONFLICT')
    expect(await storedText(h.adapter)).not.toBe(before)
    expect(await storedText(h.adapter)).not.toContain('paywall-2026')
  })

  it('NOT_FOUND: an experiment that is not on the instance', async () => {
    const h = await withDoc()
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'nothing-here' }),
      'NOT_FOUND',
      NotFoundError,
    )
  })

  it('NOT_FOUND: a change on an instance that has no document yet', async () => {
    const h = await startHarness()
    await refused(
      h,
      () => admin(h).archiveExperiment({ name: 'paywall-2026' }),
      'NOT_FOUND',
      NotFoundError,
    )
  })

  it('NOT_FOUND: continueFrom names an experiment that is not there', async () => {
    const h = await withDoc()
    await refused(
      h,
      () =>
        admin(h).createExperiment({ name: 'next' }, control, [slideshow], undefined, {
          continueFrom: 'nothing-here',
        }),
      'NOT_FOUND',
      NotFoundError,
    )
  })

  it('STORAGE_FAILED: the store cannot be reached when the document is read', async () => {
    const h = await withDoc()
    h.adapter.readFault = 'unreachable'
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
  })

  it('STORAGE_FAILED: the store refuses access when the document is read', async () => {
    const h = await withDoc()
    h.adapter.readFault = 'accessDenied'
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
  })

  it('STORAGE_FAILED: the adapter throws on the read, and the cause is kept', async () => {
    const h = await withDoc()
    h.adapter.readFault = 'throw'
    const error = await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
    expect(error.cause).toBeInstanceOf(Error)
  })

  it('STORAGE_FAILED: the store fails the write', async () => {
    const h = await withDoc()
    h.adapter.write = () => Promise.resolve(storageFailure('unreachable'))
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
  })

  it('STORAGE_FAILED: the adapter throws on the write', async () => {
    const h = await withDoc()
    h.adapter.write = () => Promise.reject(new Error('boom'))
    await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
  })

  it('STORAGE_FAILED: the stored document is invalid, so it is never written over', async () => {
    const h = await withDoc()
    await h.adapter.put('paywall', bytesOf('{"formatVersion":2,"experiments":"nope"}'))
    const error = await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
    expect(error.message).toContain('invalid')
  })

  it('STORAGE_FAILED: the stored document has a format version newer than this library reads', async () => {
    const h = await withDoc()
    await h.adapter.put('paywall', bytesOf('{"formatVersion":3,"experiments":[]}'))
    const error = await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
    expect(error.message).toContain('upgrade openchameleon')
  })

  it('STORAGE_FAILED: a write over a document from an earlier release says to keep it', async () => {
    const h = await withDoc()
    await h.adapter.put('paywall', bytesOf('{"formatVersion":1,"experiments":[]}'))
    const error = await refused(
      h,
      () => admin(h).activateExperiment({ name: 'paywall-2026' }),
      'STORAGE_FAILED',
      StorageError,
    )
    expect(error.message).toBe(`the stored document has a format version that ${OLD_FORMAT_ADVICE}`)
  })

  it('CONDITIONAL_WRITES_UNSUPPORTED: every write is refused when the adapter cannot compare-and-set', async () => {
    const h = await startHarness(
      async (adapter) => adapter.put('paywall', doc()),
      {},
      { declareNoConditionalWrites: true },
    )
    const handle = admin(h)
    const ref = { name: 'paywall-2026' }
    const writes: (() => Promise<unknown>)[] = [
      () => handle.createExperiment({ name: 'a' }, control, [slideshow], [50, 50]),
      () => handle.updateExperiment(ref, { label: 'x' }),
      () => handle.activateExperiment(ref),
      () => handle.deactivateExperiment(ref),
      () => handle.swapExperiment(ref, { name: 'a' }),
      () => handle.archiveExperiment(ref),
      () => handle.unarchiveExperiment(ref),
      () => handle.deleteExperiment(ref),
    ]
    for (const write of writes) {
      await refused(h, write, 'CONDITIONAL_WRITES_UNSUPPORTED', StorageError)
    }
    expect(await handle.getAllArchivedExperiments()).toEqual([])
  })
})

describe('a name given on its own where { name } is expected', () => {
  it('is a TypeError that says so, before the store is read', async () => {
    const h = await startHarness()
    const handle = admin(h) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const calls: [string, unknown[]][] = [
      ['createExperiment', ['a', control, [slideshow], [50, 50]]],
      ['updateExperiment', ['a', { label: 'x' }]],
      ['activateExperiment', ['a']],
      ['deactivateExperiment', ['a']],
      ['swapExperiment', ['a', { name: 'b' }]],
      ['swapExperiment', [{ name: 'a' }, 'b']],
      ['archiveExperiment', ['a']],
      ['unarchiveExperiment', ['a']],
      ['deleteExperiment', ['a']],
      ['activateExperiment', [null]],
    ]
    for (const [method, args] of calls) {
      await expect(handle[method]!.apply(handle, args), method).rejects.toThrow(
        new TypeError("pass { name: '...' }, not a name on its own"),
      )
    }
    expect(h.adapter.calls.reads).toEqual([])
  })
})

describe('maxLocaleValues holds for every management write', () => {
  const ref = { name: 'paywall-2026' }

  it('a raised limit lets every call change a document over 500,000 values', async () => {
    const h = await startHarness(async (a) => a.put('paywall', translatedBytes(1000, 251)), {
      maxLocaleValues: 502_000,
    })
    const second = { name: 'second' }
    const calls = admin(h)
    await calls.createExperiment(second, control, [slideshow], [50, 50])
    await calls.updateExperiment(ref, { label: 'translated' })
    await calls.activateExperiment(second)
    await calls.swapExperiment(second, ref)
    await calls.deactivateExperiment(ref)
    await calls.archiveExperiment(second)
    await calls.unarchiveExperiment(second)
    await calls.archiveExperiment(second)
    await calls.deleteExperiment(second)
    await expect(calls.readExperiments()).resolves.toMatchObject({
      experiments: [{ name: 'paywall-2026', label: 'translated' }],
    })
  })

  it('refuses a write over the set limit before anything is written', async () => {
    const h = await startHarness(undefined, { maxLocaleValues: 1 })
    const locales = { es: { layout: 'clásico' } }
    const error = await refused(
      h,
      () =>
        admin(h).createExperiment(
          ref,
          { ...control, locales },
          [{ ...slideshow, locales }],
          [50, 50],
        ),
      'DOCUMENT_TOO_LARGE',
      ValidationError,
    )
    expect(error.message).toContain('over the limit of 1:')
    expect(error.message).toContain('archive old experiments, or raise maxLocaleValues')
  })

  it('a stored document already over the limit refuses every call, and the message offers only a higher limit', async () => {
    const h = await startHarness(undefined, { maxLocaleValues: 59 })
    await h.adapter.put('paywall', translatedBytes(10, 3))
    for (const call of [
      () => admin(h).archiveExperiment(ref),
      () => admin(h).updateExperiment(ref, { label: 'x' }),
      () => admin(h).readExperiments(),
    ]) {
      const error = await refused(h, call, 'STORAGE_FAILED', StorageError)
      expect(error.message).toContain('already over the limit, so no call can read it')
      expect(error.message).toContain('raise maxLocaleValues in code on every server and tool')
      expect(error.message).not.toMatch(/archive|fewer locales/)
    }
  })
})
