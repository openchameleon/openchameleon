/** What hostile or damaged old data comes to: one instance refused by name, never a run that stops. */
import { mkdtemp, rm, symlink, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Scratch from '@/scratch-store.js'
import { buildDocument } from '@/import/build.js'
import { convertInstance } from '@/import/convert.js'
import { localeOf } from '@/import/locale-tag.js'
import { reserveMap, writeMap } from '@/import/map.js'
import { readOldInstance } from '@/import/old-format.js'
import { readOldJson } from '@/import/old-json.js'
import { reportText, type Report } from '@/import/report.js'
import { sourceOfDirectory } from '@/import/source.js'
import { oldFiles, type OldExperimentSpec } from '../helpers/old-bucket.js'

/** The most bytes any throwaway store was asked to write. */
const written = vi.hoisted(() => ({ most: 0 }))
vi.mock('@/scratch-store.js', async (original) => {
  const real = await original<typeof Scratch>()
  return {
    scratchStore: (...seed: Parameters<typeof real.scratchStore>) => {
      const store = real.scratchStore(...seed)
      return {
        ...store,
        write: (...args: Parameters<typeof store.write>) => {
          written.most = Math.max(written.most, args[1].length)
          return store.write(...args)
        },
      }
    },
  }
})

const NOW = '2026-12-01T12:00:00.000Z'

/** An experiment whose arms have these payloads, translated in `locales` languages per arm. */
function experiment(
  name: string,
  payloads: readonly unknown[],
  locales: readonly number[] = [],
  paths: Record<string, unknown> = {},
): OldExperimentSpec {
  const arms = payloads.map((data, i) => ({ name: `a${i}`, id: i + 1, data }))
  const translations = Object.fromEntries(
    arms.map((arm, i) => [
      `${arm.name}-${arm.id}`,
      Object.fromEntries(
        Array.from({ length: locales[i] ?? 0 }, (_, n) => [`en-x-${i}l${n}`, paths]),
      ),
    ]),
  )
  const [control, ...variations] = arms as [(typeof arms)[0], ...typeof arms]
  return { name, id: 1, control, variations, translations }
}

const instanceOf = (
  experiments: OldExperimentSpec[],
  archived?: OldExperimentSpec[],
  active?: string,
) => {
  const files = oldFiles('p', {
    experiments,
    ...(archived === undefined ? {} : { archived }),
    ...(active === undefined ? {} : { active }),
  })
  const archive = files['p/archive.json']
  return readOldInstance(
    'p',
    JSON.parse(files['p/index.json'] as string),
    archive === undefined ? undefined : JSON.parse(archive),
  )
}

const list = Array.from({ length: 1000 }, () => 1)

/** The experiments refused for their size, by name. */
const refused = (converted: ReturnType<typeof convertInstance>) =>
  converted.experiments
    .filter((one) => one.refused?.code === 'DOCUMENT_TOO_LARGE')
    .map((one) => one.newName)

describe('a locale tag', () => {
  it('over 35 characters is not read, and never reaches Intl', () => {
    const longest = 'en-x-aaaaaaaa-bbbbbbbb-cccccccc-ddd'
    expect(longest).toHaveLength(35)
    expect(localeOf(longest)).toBeDefined()
    const read = vi.spyOn(Intl, 'getCanonicalLocales')
    expect(localeOf(`${longest}d`)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    read.mockRestore()
  })
})

describe('translations that would multiply past what a document holds', () => {
  it('counts the payload values of the overlays, before filling them in', () => {
    // The second arm has no translation, so the whole list is its overlay for every locale.
    const old = instanceOf([experiment('e', [['a'], list], [600])])
    const converted = convertInstance(old, NOW)
    expect(converted.experiments[0]?.refused?.message).toContain('500,000')
    expect(converted.experiments[0]?.variations[0]?.locales).toBeUndefined()
  })

  it('counts the bytes of the empty overlays an arm is filled with', () => {
    const arms = Array.from({ length: 400 }, () => ({ title: 'a' }))
    const old = instanceOf([
      experiment(
        'e',
        arms,
        arms.map(() => 1),
        { title: 'z' },
      ),
    ])
    expect(refused(convertInstance(old, NOW))).toEqual(['e'])
  })

  it('counts the bytes of a payload repeated as an overlay', () => {
    const old = instanceOf([experiment('e', ['a', 'x'.repeat(100_000)], [20])])
    expect(refused(convertInstance(old, NOW))).toEqual(['e'])
  })

  it('adds up the experiments of the instance, but no values of an archived one', () => {
    // 1,000 values in each arm, 150 overlays an arm: 300,000 payload values an experiment.
    const half = (name: string) => {
      const data = { title: 'a', list }
      return experiment(name, [data, data], [150, 150], { title: 'z' })
    }
    expect(refused(convertInstance(instanceOf([half('e')]), NOW))).toEqual([])
    expect(refused(convertInstance(instanceOf([half('e'), half('f')]), NOW))).toEqual(['f'])
    expect(refused(convertInstance(instanceOf([half('e')], [half('f')]), NOW))).toEqual([])
  })

  it('counts the live experiment first, wherever its name stands', () => {
    const half = (name: string) => {
      const data = { title: 'a', list }
      return experiment(name, [data, data], [150, 150], { title: 'z' })
    }
    const old = instanceOf([half('e'), half('f')], undefined, 'f-1')
    expect(refused(convertInstance(old, NOW))).toEqual(['e'])
  })

  it('takes back what a refused experiment counted', () => {
    // 'a' alone is over, so it must leave no count behind for 'e' and 'f'.
    const half = (name: string, locales: number) => {
      const data = { title: 'a', list }
      return experiment(name, [data, data], [locales, locales], { title: 'z' })
    }
    const old = instanceOf([half('a', 300), half('e', 150), half('f', 90)])
    const converted = convertInstance(old, NOW)
    expect(refused(converted)).toEqual(['a'])
    expect(converted.experiments[0]?.variations[0]?.locales).toBeUndefined()
    expect(converted.experiments[1]?.variations[0]?.locales).toBeDefined()
  })

  it('counts nothing for what --skip leaves out', () => {
    const old = instanceOf([experiment('e', [['a'], list], [600])])
    expect(refused(convertInstance(old, NOW, () => true))).toEqual([])
  })
})

describe('many experiments of one instance', () => {
  it('are each built alone, so none is written again for every later one', async () => {
    const old = instanceOf(
      Array.from({ length: 20 }, (_, i) =>
        experiment(`e${i}`, [{ title: 'x'.repeat(1000) }, { title: 'b' }]),
      ),
    )
    written.most = 0
    const built = await buildDocument({
      instance: 'p',
      defaultValue: { title: '' },
      ownValidate: false,
      experiments: convertInstance(old, NOW).experiments,
      existing: undefined,
    })
    expect(built.bytes?.length).toBeGreaterThan(20_000)
    expect(written.most).toBeLessThan(3000)
  })
})

describe('deep and wide old data', () => {
  const read = (text: string) =>
    readOldJson(
      { list: () => Promise.resolve([]), read: () => Promise.resolve(Buffer.from(text)) },
      'p/index.json',
    )
  const nested = (levels: number) => `${'['.repeat(levels)}${']'.repeat(levels)}`

  it('refuses a file nested more than 100 levels deep', async () => {
    expect(await read(nested(100))).toHaveProperty('value')
    expect(await read(nested(101))).toEqual({
      reason: 'p/index.json is nested more than 100 levels deep',
    })
  })

  it('reads a template with very many fields', () => {
    const template = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, '']))
    expect(readOldInstance('p', { experiments: {}, template }, undefined).templateIsBlank).toBe(
      true,
    )
  })
})

describe('a very long report', () => {
  it('is still printed', () => {
    const entry = { instance: 'p', experiment: 'e', code: 'X', do: 'y' }
    const report = {
      mode: 'dry-run',
      source: { kind: 'folder', path: 'old' },
      instances: [],
      blockers: [],
      proof: { live: 0, proven: 0, leftOut: 0 },
      customValidate: [],
      notes: [],
      totals: { instances: {}, experiments: {} },
      summary: {
        written: 0,
        instances: 0,
        alreadyImported: 0,
        blocked: [],
        leftOut: Array.from({ length: 100_000 }, () => entry),
        liveLeftOut: [],
        renamed: [],
        unread: [],
        customValidate: [],
        exitCode: 1,
      },
    } satisfies Report
    expect(reportText(report)).toContain('exit: 1')
  })
})

describe('files on the local disk', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openchameleon-limits-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('reads no key that has a .. part or is an absolute path', async () => {
    await mkdir(join(dir, 'old'))
    await writeFile(join(dir, 'outside.json'), '1')
    await writeFile(join(dir, 'old', 'inside.json'), '1')
    const source = sourceOfDirectory(join(dir, 'old'))
    expect(await source.read('inside.json')).toBeDefined()
    expect(await source.read('../outside.json')).toBeUndefined()
    expect(await source.read('a/../inside.json')).toBeUndefined()
    expect(await source.read('/inside.json')).toBeUndefined()
  })

  it('never writes through a link at the name of the probe or of a temporary file', async () => {
    const victim = join(dir, 'victim')
    await writeFile(victim, 'kept')
    await symlink(victim, join(dir, `map.${process.pid}.probe`))
    await expect(reserveMap(dir, 'map')).rejects.toThrow('cannot create the map file')
    const temporary = join(dir, `other.json.${process.pid}.tmp`)
    await symlink(victim, temporary)
    const paths = await reserveMap(dir, 'other')
    const source = { kind: 'folder', path: 'old' } as const
    const stores = { source, target: { bucket: 'new', prefix: '' } }
    await expect(writeMap(paths, stores, [])).rejects.toThrow('EEXIST')
    expect(await readFile(victim, 'utf8')).toBe('kept')
    // The link was not this run's to remove.
    expect(await readFile(temporary, 'utf8')).toBe('kept')
  })
})
