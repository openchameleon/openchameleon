import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import type * as ScratchStoreModule from '@/scratch-store.js'
import { experimentFile, harness, type Harness } from '../helpers/harness.js'

/** Every throwaway store `validate` made, so a test can read what the dry run wrote. */
const stores: IStorageAdapter[] = []
vi.mock('@/scratch-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof ScratchStoreModule>()
  return {
    scratchStore: () => {
      const store = original.scratchStore()
      stores.push(store)
      return store
    },
  }
})

interface Stored {
  experiments: {
    name: string
    salt: string
    continueFrom?: string
    control: { name: string }
    variations: { name: string }[]
    splits: number[]
  }[]
}

async function dryRunDocument(): Promise<Stored> {
  const result = await stores[0]?.read('validate.json', { maxBytes: 1_000_000 })
  if (result === undefined || !result.ok || result.status !== 'found') {
    throw new Error('the dry run left no document')
  }
  return JSON.parse(new TextDecoder().decode(result.bytes)) as Stored
}

let h: Harness
beforeEach(async () => {
  stores.length = 0
  h = await harness()
})
afterEach(() => h.cleanup())

describe('validate runs the library on a throwaway store', () => {
  it('writes the file as one experiment, and nothing else', async () => {
    await h.write('e.json', experimentFile())
    expect((await h.run('validate', 'e.json')).code).toBe(0)
    expect(stores).toHaveLength(1)
    const { experiments } = await dryRunDocument()
    expect(experiments.map((e) => e.name)).toEqual(['paywall-2026'])
    expect(experiments[0]?.continueFrom).toBeUndefined()
  })

  it('with continueFrom, first makes the earlier experiment with the same arm names and splits, then continues it', async () => {
    await h.write(
      'e.json',
      experimentFile({
        continueFrom: 'paywall-2025',
        control: { name: 'control', data: { a: 1 }, locales: { es: { a: 1 } } },
        variations: [
          { name: 'second', data: { a: 2 }, locales: { es: { a: 2 } } },
          { name: 'third', data: { a: 3 }, locales: { es: { a: 3 } } },
        ],
        splits: [50, 30, 20],
      }),
    )
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(0)
    const { experiments } = await dryRunDocument()
    expect(experiments.map((e) => e.name)).toEqual(['paywall-2025', 'paywall-2026'])
    const [earlier, later] = experiments
    // The arm names and the splits of the earlier experiment are the file's, so the library's
    // CONTINUE_FROM_MISMATCH check passes for the real reason, and the later one carries on its salt.
    for (const experiment of [earlier, later]) {
      expect([
        experiment?.control.name,
        ...(experiment?.variations ?? []).map((v) => v.name),
      ]).toEqual(['control', 'second', 'third'])
      expect(experiment?.splits).toEqual([5000, 3000, 2000])
    }
    expect(later?.continueFrom).toBe('paywall-2025')
    expect(later?.salt).toBe(earlier?.salt)
  })
})
