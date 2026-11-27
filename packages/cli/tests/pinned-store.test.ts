import { describe, expect, it } from 'vitest'
import { storageFailure, type IStorageAdapter, type ReadResult } from 'openchameleon/adapter-kit'
import { pin } from '@/pinned-store.js'
import { scratchStore } from '@/scratch-store.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const text = (data: Uint8Array): string => new TextDecoder().decode(data)

async function foundText(store: IStorageAdapter, key: string, maxBytes = 1000): Promise<string> {
  const result = await store.read(key, { maxBytes })
  if (!result.ok || result.status !== 'found') throw new Error('not found')
  return text(result.bytes)
}

describe('pin', () => {
  it('replays the document it read, even after the store changed', async () => {
    const store = scratchStore({ key: 'a.json', bytes: bytes('one') })
    const pinned = await pin(store, 'a.json')
    expect(pinned.version).toBe('0')
    expect(text(pinned.bytes as Uint8Array)).toBe('one')
    await store.write('a.json', bytes('two'), '0')
    expect(await foundText(pinned.adapter, 'a.json')).toBe('one')
    expect(await foundText(store, 'a.json')).toBe('two')
  })

  it('writes with the pinned version, so a write after a rival loses and one without a rival wins', async () => {
    const store = scratchStore({ key: 'a.json', bytes: bytes('one') })
    const pinned = await pin(store, 'a.json')
    await store.write('a.json', bytes('rival'), '0')
    const lost = await pinned.adapter.write('a.json', bytes('mine'), pinned.version)
    expect(lost).toEqual({ ok: false, kind: 'conflict' })
    const fresh = await pin(store, 'a.json')
    expect(await fresh.adapter.write('a.json', bytes('mine'), fresh.version)).toMatchObject({
      ok: true,
    })
  })

  it('answers unchanged for its own version and refuses what is over the limit', async () => {
    const pinned = await pin(scratchStore({ key: 'a.json', bytes: bytes('one') }), 'a.json')
    expect(await pinned.adapter.read('a.json', { maxBytes: 1000, ifNoneMatch: '0' })).toEqual({
      ok: true,
      status: 'unchanged',
      version: '0',
    })
    expect(await pinned.adapter.read('a.json', { maxBytes: 2 })).toEqual({
      ok: false,
      kind: 'tooLarge',
    })
  })

  it('passes other keys, writes and listings through to the store', async () => {
    const store = scratchStore({ key: 'a.json', bytes: bytes('one') })
    const pinned = await pin(store, 'a.json')
    await pinned.adapter.write('b.json', bytes('new'))
    expect(await foundText(pinned.adapter, 'b.json')).toBe('new')
    const listed = await pinned.adapter.list('')
    expect(listed.ok && listed.entries.map((entry) => entry.key).sort()).toEqual([
      'a.json',
      'b.json',
    ])
  })

  it('passes list its options through whole', async () => {
    const seen: unknown[] = []
    const inner: IStorageAdapter = {
      ...scratchStore(),
      list: (prefix, options) => {
        seen.push(options)
        return Promise.resolve({ ok: true, entries: [] })
      },
    }
    const pinned = await pin(inner, 'a.json')
    await pinned.adapter.list('', { maxBytes: 7 })
    expect(seen).toEqual([{ maxBytes: 7 }])
  })

  it('replays a missing document and a failure as they were', async () => {
    const missing = await pin(scratchStore(), 'a.json')
    expect(missing.version).toBeUndefined()
    expect(await missing.adapter.read('a.json', { maxBytes: 10 })).toEqual(
      storageFailure('notFound'),
    )
    const broken: IStorageAdapter = {
      ...scratchStore(),
      read: () => Promise.resolve(storageFailure('accessDenied')),
    }
    const denied = await pin(broken, 'a.json')
    expect(await denied.adapter.read('a.json', { maxBytes: 10 })).toEqual(
      storageFailure('accessDenied'),
    )
    const throwing: IStorageAdapter = {
      ...scratchStore(),
      read: () => Promise.reject(new Error('boom')),
    }
    const thrown = await pin(throwing, 'a.json')
    expect(await thrown.adapter.read('a.json', { maxBytes: 10 })).toEqual(storageFailure('failed'))
  })
})

describe('Pinned.unchanged', () => {
  it('is true until the document is written, and for a missing document until it appears', async () => {
    const store = scratchStore({ key: 'a.json', bytes: bytes('one') })
    const pinned = await pin(store, 'a.json')
    expect(await pinned.unchanged()).toBe(true)
    await store.write('a.json', bytes('two'), '0')
    expect(await pinned.unchanged()).toBe(false)

    const empty = scratchStore()
    const none = await pin(empty, 'a.json')
    expect(await none.unchanged()).toBe(true)
    await empty.write('a.json', bytes('now'))
    expect(await none.unchanged()).toBe(false)
  })

  it('is false when the store cannot be read to check', async () => {
    const store = scratchStore({ key: 'a.json', bytes: bytes('one') })
    const pinned = await pin(store, 'a.json')
    const down: ReadResult = storageFailure('unreachable')
    store.read = () => Promise.resolve(down)
    expect(await pinned.unchanged()).toBe(false)
  })

  it('is false when the document was deleted', async () => {
    const real = scratchStore({ key: 'a.json', bytes: bytes('one') })
    const pinned = await pin(real, 'a.json')
    real.read = () => Promise.resolve(storageFailure('notFound'))
    expect(await pinned.unchanged()).toBe(false)
  })
})
