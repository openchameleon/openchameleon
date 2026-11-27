import { describe, expect, expectTypeOf, it } from 'vitest'
import type {
  IStorageAdapter,
  ListResult,
  ReadResult,
  StorageFailureKind,
  WriteResult,
} from '@/storage/adapter-kit.js'
import { STORAGE_FAILURE_KINDS, storageFailure } from '@/storage/adapter-kit.js'
import { memoryAdapter } from '../helpers/memory-adapter.js'

describe('IStorageAdapter (runtime)', () => {
  it('round-trips read, write and list through a minimal adapter', async () => {
    const adapter = memoryAdapter()
    const bytes = new TextEncoder().encode('{}')
    expect(await adapter.read('x.json', { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'notFound',
    })
    const created = await adapter.write('x.json', bytes)
    expect(created).toEqual({ ok: true, version: '1' })
    expect(await adapter.write('x.json', bytes)).toEqual({ ok: false, kind: 'conflict' })
    expect(await adapter.write('x.json', bytes, 'stale')).toEqual({ ok: false, kind: 'conflict' })
    expect(await adapter.read('x.json', { ifNoneMatch: '1', maxBytes: 10 })).toEqual({
      ok: true,
      status: 'unchanged',
      version: '1',
    })
    expect(await adapter.read('x.json', { maxBytes: 1 })).toEqual({ ok: false, kind: 'tooLarge' })
    expect(await adapter.list('')).toEqual({
      ok: true,
      entries: [{ key: 'x.json', version: '1' }],
    })
  })
})

describe('failure kinds', () => {
  it('lists exactly the six kinds', () => {
    expect([...STORAGE_FAILURE_KINDS].sort()).toEqual(
      ['accessDenied', 'conflict', 'failed', 'notFound', 'tooLarge', 'unreachable'].sort(),
    )
  })

  it('builds a failure of the given kind', () => {
    expect(storageFailure('accessDenied')).toEqual({ ok: false, kind: 'accessDenied' })
  })
})

describe('IStorageAdapter (types)', () => {
  it('has the read, write, list and capabilities shape', () => {
    expectTypeOf<IStorageAdapter['capabilities']>().toEqualTypeOf<{
      readonly conditionalWrites: boolean
    }>()
    expectTypeOf<IStorageAdapter['read']>().returns.toEqualTypeOf<Promise<ReadResult>>()
    expectTypeOf<IStorageAdapter['write']>().returns.toEqualTypeOf<Promise<WriteResult>>()
    expectTypeOf<IStorageAdapter['list']>().returns.toEqualTypeOf<Promise<ListResult>>()
  })

  it('rejects an adapter that is missing a method', () => {
    // @ts-expect-error list is missing
    const missing: IStorageAdapter = {
      capabilities: { conditionalWrites: false },
      read: async () => storageFailure('notFound'),
      write: async () => storageFailure('conflict'),
    }
    expect(missing).toBeDefined()
  })

  it('rejects a result with a kind outside the six', () => {
    const bad: IStorageAdapter = {
      capabilities: { conditionalWrites: false },
      // @ts-expect-error 'missing' is not a failure kind
      read: async () => ({ ok: false, kind: 'missing' }),
      write: async () => storageFailure('conflict'),
      list: async () => ({ ok: true, entries: [] }),
    }
    expect(bad).toBeDefined()
  })

  it('lets a write answer tooLarge when the store refuses the body for its size', () => {
    const adapter: IStorageAdapter = {
      capabilities: { conditionalWrites: true },
      read: async () => storageFailure('notFound'),
      write: async () => storageFailure('tooLarge'),
      list: async () => ({ ok: true, entries: [] }),
    }
    expect(adapter).toBeDefined()
  })

  it('rejects a kind that does not fit the method', () => {
    const bad: IStorageAdapter = {
      capabilities: { conditionalWrites: false },
      read: async () => storageFailure('notFound'),
      // @ts-expect-error a write cannot answer notFound
      write: async () => storageFailure('notFound'),
      list: async () => ({ ok: true, entries: [] }),
    }
    expect(bad).toBeDefined()
  })

  it('rejects a version that is not a string', () => {
    const bad: IStorageAdapter = {
      capabilities: { conditionalWrites: false },
      read: async () => storageFailure('notFound'),
      // @ts-expect-error a version is a string
      write: async () => ({ ok: true, version: 7 }),
      list: async () => ({ ok: true, entries: [] }),
    }
    expect(bad).toBeDefined()
  })

  it('lets a switch over kind be exhaustive', () => {
    function describeKind(kind: StorageFailureKind): string {
      switch (kind) {
        case 'notFound':
        case 'conflict':
        case 'accessDenied':
        case 'unreachable':
        case 'tooLarge':
        case 'failed':
          return kind
        default: {
          const unreachable: never = kind
          return unreachable
        }
      }
    }
    function describeRead(result: ReadResult): string {
      if (!result.ok) return result.kind
      switch (result.status) {
        case 'found':
          return 'found'
        case 'unchanged':
          return 'unchanged'
        default: {
          const unreachable: never = result
          return unreachable
        }
      }
    }
    expect(describeKind('failed')).toBe('failed')
    expect(describeRead({ ok: true, status: 'unchanged', version: 'v' })).toBe('unchanged')
  })
})
