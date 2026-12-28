import { afterEach, describe, expect, it, vi } from 'vitest'
import { StartupError } from '@/core/errors.js'
import type { StartupErrorCode } from '@/core/errors.js'
import { OpenChameleon } from '@/api/open-chameleon.js'
import { serializeDocument } from '@/core/document.js'
import {
  arm,
  bytesOf,
  controlledAdapter,
  doc,
  OLD_FORMAT_ADVICE,
  translatedBytes,
} from '../helpers/runtime-kit.js'
import type { ControlledAdapter } from '../helpers/runtime-kit.js'
import { control, slideshow } from '../helpers/management-kit.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const store = async (setup: (adapter: ControlledAdapter) => Promise<void>) => {
  const adapter = controlledAdapter()
  await setup(adapter)
  return adapter
}

const startupCode = async (promise: Promise<unknown>): Promise<StartupErrorCode | undefined> => {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return (error as StartupError).code
  }
  return undefined
}

describe('OpenChameleon.manage(name, { storage })', () => {
  it('reads only that instance document and lists nothing, through open and every call', async () => {
    const adapter = await store(async (a) => {
      await a.put('paywall', doc({ name: 'first' }))
      await a.put('onboarding', doc({ name: 'welcome' }))
      await a.put('broken', bytesOf('not json'))
    })
    const before = { reads: adapter.calls.reads.length, list: adapter.calls.list }
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    await admin.createExperiment({ name: 'second' }, control, [slideshow], [50, 50])
    await admin.activateExperiment({ name: 'second' })
    await admin.getAllArchivedExperiments()
    admin.getAllExperiments()
    admin.getActiveExperiment()
    const keys = adapter.calls.reads.slice(before.reads)
    expect(keys.length).toBeGreaterThan(0)
    expect(new Set(keys)).toEqual(new Set(['paywall.json']))
    expect(adapter.calls.list).toBe(before.list)
  })

  it('starts no timer, at open or on any call', async () => {
    vi.useFakeTimers()
    const adapter = await store(async (a) => a.put('paywall', doc()))
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    expect(vi.getTimerCount()).toBe(0)
    await admin.activateExperiment({ name: 'paywall-2026' })
    await admin.deactivateExperiment({ name: 'paywall-2026' })
    await admin.getAllArchivedExperiments()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives no exposure warning and writes nothing to the console', async () => {
    const spies = (['info', 'warn', 'error', 'log'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    )
    const adapter = await store(async (a) => a.put('paywall', doc()))
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    await admin.activateExperiment({ name: 'paywall-2026' })
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('is not stopped by another instance whose document is refused', async () => {
    const adapter = await store(async (a) => {
      await a.put('paywall', doc())
      await a.put('broken', bytesOf('{"formatVersion":9,"experiments":[]}'))
    })
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    expect(admin.getAllExperiments().map((e) => e.name)).toEqual(['paywall-2026'])
  })

  it('gives an empty handle for an instance with no document, and its first create makes it', async () => {
    const adapter = await store(async () => undefined)
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    expect(admin.getAllExperiments()).toEqual([])
    expect(admin.getActiveExperiment()).toBeNull()
    await admin.createExperiment({ name: 'first' }, control, [slideshow], [50, 50])
    expect(admin.getAllExperiments().map((e) => e.name)).toEqual(['first'])
  })

  it('shows the document as last read or written through the handle', async () => {
    const adapter = await store(async (a) => a.put('paywall', doc({ name: 'first' })))
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    await adapter.put('paywall', doc({ name: 'elsewhere' }))
    expect(admin.getAllExperiments().map((e) => e.name)).toEqual(['first'])
    await admin.getAllArchivedExperiments()
    expect(admin.getAllExperiments().map((e) => e.name)).toEqual(['elsewhere'])
  })

  it('rejects with STORE_UNREACHABLE when the store cannot be reached', async () => {
    const adapter = await store(async (a) => a.put('paywall', doc()))
    adapter.readFault = 'unreachable'
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: adapter }))).toBe(
      'STORE_UNREACHABLE',
    )
  })

  it('rejects with STORE_ACCESS_DENIED when the store refuses access', async () => {
    const adapter = await store(async (a) => a.put('paywall', doc()))
    adapter.readFault = 'accessDenied'
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: adapter }))).toBe(
      'STORE_ACCESS_DENIED',
    )
  })

  it('rejects with UNKNOWN_FORMAT_VERSION for a document of a newer format', async () => {
    const adapter = await store(async (a) =>
      a.put('paywall', bytesOf('{"formatVersion":3,"experiments":[]}')),
    )
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: adapter }))).toBe(
      'UNKNOWN_FORMAT_VERSION',
    )
  })

  it('says what to do with a document from an earlier release', async () => {
    const adapter = await store(async (a) =>
      a.put('paywall', bytesOf('{"formatVersion":1,"experiments":[]}')),
    )
    await expect(OpenChameleon.manage('paywall', { storage: adapter })).rejects.toMatchObject({
      code: 'UNKNOWN_FORMAT_VERSION',
      message: `the document of instance 'paywall' has a format version that ${OLD_FORMAT_ADVICE}`,
    })
  })

  it('rejects with INVALID_DOCUMENT for a document that fails a check', async () => {
    const adapter = await store(async (a) => a.put('paywall', bytesOf('not json')))
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: adapter }))).toBe(
      'INVALID_DOCUMENT',
    )
  })

  it('rejects an instance name that breaks the grammar before it reads anything', async () => {
    const adapter = await store(async () => undefined)
    const before = adapter.calls.reads.length
    await expect(OpenChameleon.manage('../x', { storage: adapter })).rejects.toMatchObject({
      code: 'INVALID_NAME',
    })
    expect(adapter.calls.reads.length).toBe(before)
  })

  it('rejects with STORE_UNREACHABLE when the adapter answers unchanged to a read that held no version', async () => {
    const adapter = await store(async (a) => a.put('paywall', doc()))
    adapter.read = () => Promise.resolve({ ok: true, status: 'unchanged', version: '1' })
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: adapter }))).toBe(
      'STORE_UNREACHABLE',
    )
  })

  it('rejects with INVALID_DOCUMENT for a stored document over the limit, with the bytes really on the store', async () => {
    const adapter = await store(async (a) =>
      a.put('paywall', doc({ control: arm('control', { text: 'x'.repeat(4000) }) })),
    )
    expect(
      await startupCode(
        OpenChameleon.manage('paywall', { storage: adapter, maxDocumentBytes: 3000 }),
      ),
    ).toBe('INVALID_DOCUMENT')
  })

  it('a call on an open handle rejects with STORAGE_FAILED when the adapter answers unchanged to a read that held no version', async () => {
    const adapter = await store(async (a) => a.put('paywall', doc()))
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    adapter.read = () => Promise.resolve({ ok: true, status: 'unchanged', version: '1' })
    await expect(admin.getAllArchivedExperiments()).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
    })
  })

  it('honours a custom maxDocumentBytes: a document over it is refused at open, one under it is accepted, and a write is held to it', async () => {
    const small = serializeDocument(doc()).byteLength
    const cap = small + 100
    const accepted = await store(async (a) => a.put('paywall', doc()))
    const admin = await OpenChameleon.manage('paywall', {
      storage: accepted,
      maxDocumentBytes: cap,
    })
    expect(admin.getAllExperiments().map((e) => e.name)).toEqual(['paywall-2026'])
    await expect(
      admin.createExperiment({ name: 'second' }, control, [slideshow], [50, 50]),
    ).rejects.toMatchObject({ code: 'DOCUMENT_TOO_LARGE' })
    const between = await store(async (a) =>
      a.put('paywall', doc({ control: arm('control', { text: 'x'.repeat(2000) }) })),
    )
    expect(
      serializeDocument(doc({ control: arm('control', { text: 'x'.repeat(2000) }) })).byteLength,
    ).toBeGreaterThan(cap)
    expect(
      await startupCode(
        OpenChameleon.manage('paywall', { storage: between, maxDocumentBytes: cap }),
      ),
    ).toBe('INVALID_DOCUMENT')
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: between }))).toBeUndefined()
  })

  it('honours a custom maxLocaleValues: at open and on a write', async () => {
    const big = await store(async (a) => a.put('paywall', translatedBytes(1000, 251)))
    expect(await startupCode(OpenChameleon.manage('paywall', { storage: big }))).toBe(
      'INVALID_DOCUMENT',
    )
    const admin = await OpenChameleon.manage('paywall', {
      storage: big,
      maxLocaleValues: 502_000,
    })
    await admin.createExperiment({ name: 'second' }, control, [slideshow], [50, 50])
    expect(admin.getAllExperiments().map((e) => e.name)).toEqual(['paywall-2026', 'second'])
    const small = await store(async (a) => a.put('paywall', translatedBytes(10, 3)))
    await expect(
      OpenChameleon.manage('paywall', { storage: small, maxLocaleValues: 59 }),
    ).rejects.toThrow('over the limit of 59:')
  })

  it('rejects a missing storage adapter', async () => {
    await expect(OpenChameleon.manage('paywall', {} as never)).rejects.toThrow(TypeError)
  })

  it('rejects a maxDocumentBytes that is not a positive integer', async () => {
    const adapter = await store(async () => undefined)
    await expect(
      OpenChameleon.manage('paywall', { storage: adapter, maxDocumentBytes: 0 }),
    ).rejects.toThrow(RangeError)
  })
})

describe('OpenChameleon.manage: two writes whose results come back out of order', () => {
  it('the older landed document does not replace the newer one in the handle listings', async () => {
    const adapter = await store(async (a) => a.put('paywall', doc()))
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    let letFirstReturn: () => void = () => undefined
    const firstReturns = new Promise<void>((resolve) => {
      letFirstReturn = resolve
    })
    let firstLanded: () => void = () => undefined
    const landed = new Promise<void>((resolve) => {
      firstLanded = resolve
    })
    const realWrite = adapter.write.bind(adapter)
    let delayed = false
    adapter.write = async (key, bytes, ifMatch) => {
      const result = await realWrite(key, bytes, ifMatch)
      if (!delayed) {
        delayed = true
        firstLanded()
        await firstReturns
      }
      return result
    }
    const older = admin.updateExperiment({ name: 'paywall-2026' }, { label: 'older' })
    await landed
    await admin.updateExperiment({ name: 'paywall-2026' }, { label: 'newer' })
    expect(admin.getAllExperiments()[0]?.label).toBe('newer')
    letFirstReturn()
    expect((await older).label).toBe('older')
    expect(admin.getAllExperiments()[0]?.label).toBe('newer')
  })
})
