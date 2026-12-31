/** A map that is added to, when the second of its two files cannot be replaced. */
import { mkdtemp, readFile, rm, type rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CsvNotWritten, reserveMap, writeMap } from '@/import/map.js'

const full = vi.hoisted(() => ({ csv: false }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<{ rename: typeof rename }>()
  return {
    ...real,
    rename: (from: string, to: string) =>
      full.csv && to.endsWith('.csv')
        ? Promise.reject(new Error('no room'))
        : real.rename(from, to),
  }
})

const stores = {
  source: { kind: 'folder', path: 'old' },
  target: { bucket: 'new', prefix: '' },
} as const

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'oc-map-'))
})
afterEach(async () => {
  full.csv = false
  await rm(dir, { recursive: true, force: true })
})

describe('import: a map added to, half written', () => {
  it('says the JSON file was written and the CSV was not, and removes neither', async () => {
    await writeMap(await reserveMap(dir, 'map'), stores, [])
    const paths = await reserveMap(dir, 'map', stores)
    full.csv = true
    await expect(writeMap(paths, stores, [])).rejects.toBeInstanceOf(CsvNotWritten)
    expect(await readFile(paths.json, 'utf8')).toContain('"target"')
    expect(await readFile(paths.csv, 'utf8')).toContain('old_instance')
  })
})
