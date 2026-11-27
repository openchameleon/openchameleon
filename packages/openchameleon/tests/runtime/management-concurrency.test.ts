import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OpenChameleon } from '@/api/open-chameleon.js'
import { parseDocument, serializeDocument } from '@/core/document.js'
import type { StoredDocument } from '@/core/document.js'
import type { IStorageAdapter } from '@/storage/adapter-kit.js'
import { file } from '@/storage/file-adapter.js'
import { doc } from '../helpers/runtime-kit.js'
import { control, slideshow } from '../helpers/management-kit.js'

const folders: string[] = []
afterEach(async () => {
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true })
})

const newFolder = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'openchameleon-writers-'))
  folders.push(dir)
  return dir
}

/**
 * A file adapter whose writes wait until `parties` reads have happened since it was armed, so that
 * every writer has read the same version before any of them writes: the race is then certain.
 */
function gate(dir: string, parties: number): { adapter: IStorageAdapter; arm: () => void } {
  const inner = file({ dir })
  let armed = false
  let reads = 0
  let release: () => void = () => undefined
  const open = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    arm: () => {
      armed = true
    },
    adapter: {
      capabilities: inner.capabilities,
      list: (prefix) => inner.list(prefix),
      async read(key, options) {
        const result = await inner.read(key, options)
        if (armed) {
          reads += 1
          if (reads >= parties) release()
        }
        return result
      },
      async write(key, bytes, ifMatch) {
        if (armed) await open
        return inner.write(key, bytes, ifMatch)
      },
    },
  }
}

const readStored = async (dir: string): Promise<StoredDocument> => {
  const parsed = parseDocument(new Uint8Array(await readFile(join(dir, 'paywall.json'))))
  if (!parsed.ok) throw new Error('the stored document does not parse')
  return parsed.document
}

const settled = async (
  promises: readonly Promise<unknown>[],
): Promise<{ landed: number; conflicts: number; other: unknown[] }> => {
  const outcomes = await Promise.allSettled(promises)
  const out = { landed: 0, conflicts: 0, other: [] as unknown[] }
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') out.landed += 1
    else if ((outcome.reason as { code?: string }).code === 'CONFLICT') out.conflicts += 1
    else out.other.push(outcome.reason)
  }
  return out
}

describe('two writers on the file adapter, both holding the same version', () => {
  it('exactly one label change lands and the other rejects with CONFLICT, never half of each', async () => {
    for (let round = 0; round < 8; round += 1) {
      const dir = await newFolder()
      await writeFile(join(dir, 'paywall.json'), serializeDocument(doc()))
      const shared = gate(dir, 2)
      const first = await OpenChameleon.manage('paywall', { storage: shared.adapter })
      const second = await OpenChameleon.manage('paywall', { storage: shared.adapter })
      shared.arm()
      const outcome = await settled([
        first.updateExperiment(
          { name: 'paywall-2026' },
          { label: 'from first' },
          { operator: 'a' },
        ),
        second.updateExperiment(
          { name: 'paywall-2026' },
          { label: 'from second' },
          { operator: 'b' },
        ),
      ])
      expect(outcome).toEqual({ landed: 1, conflicts: 1, other: [] })
      const experiment = (await readStored(dir)).experiments[0]
      const labelEntries = experiment?.history.filter((entry) => entry.change === 'label') ?? []
      expect(labelEntries).toHaveLength(1)
      const winner = labelEntries[0]?.operator
      expect(experiment?.label).toBe(winner === 'a' ? 'from first' : 'from second')
      expect(experiment?.history).toHaveLength(2)
    }
  })

  it('exactly one create lands on a new instance and the other rejects with CONFLICT', async () => {
    for (let round = 0; round < 8; round += 1) {
      const dir = await newFolder()
      const shared = gate(dir, 2)
      const first = await OpenChameleon.manage('paywall', { storage: shared.adapter })
      const second = await OpenChameleon.manage('paywall', { storage: shared.adapter })
      shared.arm()
      const outcome = await settled([
        first.createExperiment({ name: 'from-first' }, control, [slideshow], [50, 50]),
        second.createExperiment({ name: 'from-second' }, control, [slideshow], [50, 50]),
      ])
      expect(outcome).toEqual({ landed: 1, conflicts: 1, other: [] })
      expect((await readStored(dir)).experiments).toHaveLength(1)
    }
  })

  it('a loser can read again and retry, and then both changes are in the document', async () => {
    const dir = await newFolder()
    await writeFile(join(dir, 'paywall.json'), serializeDocument(doc()))
    const shared = gate(dir, 2)
    const first = await OpenChameleon.manage('paywall', { storage: shared.adapter })
    const second = await OpenChameleon.manage('paywall', { storage: shared.adapter })
    shared.arm()
    const outcomes = await Promise.allSettled([
      first.createExperiment({ name: 'from-first' }, control, [slideshow], [50, 50]),
      second.createExperiment({ name: 'from-second' }, control, [slideshow], [50, 50]),
    ])
    const loser = outcomes[0]?.status === 'rejected' ? first : second
    const name = outcomes[0]?.status === 'rejected' ? 'from-first' : 'from-second'
    await loser.createExperiment({ name }, control, [slideshow], [50, 50])
    expect((await readStored(dir)).experiments.map((e) => e.name).sort()).toEqual([
      'from-first',
      'from-second',
      'paywall-2026',
    ])
  })
})
