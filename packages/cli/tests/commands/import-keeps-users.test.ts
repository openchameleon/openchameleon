/**
 * No user may change arm: stores written in the old format are imported, and for thousands of ids the
 * old library's arithmetic and the new library's `getVariation` are compared.
 */
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenChameleon, type JsonValue, type Logger } from 'openchameleon'
import { createStorage } from '@/storage.js'
import { oldArmIndex } from '@/import/old-assign.js'
import { toKey } from '@/import/keys.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld, type OldExperimentSpec, type OldInstanceSpec } from '../helpers/old-bucket.js'
import { arm } from '../helpers/seed.js'

const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
const FROM = ['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/']
const TO = ['--bucket', FAKE_BUCKET, '--prefix', 'new/']

const IDS = [
  ...Array.from({ length: 2000 }, () => randomUUID()),
  ...Array.from({ length: 1000 }, (_, i) => `person${i}@example.com`),
  ...Array.from({ length: 2000 }, (_, i) => String(i)),
  ...Array.from({ length: 1000 }, (_, i) => `ユーザー-é-🦎-${i}`),
  'user-6565',
]

const value = (n: number) => ({ title: `title ${n}` })

function experiment(
  name: string,
  id: number,
  arms: number,
  more: Partial<OldExperimentSpec> = {},
): OldExperimentSpec {
  return {
    name,
    id,
    control: { name: 'Control', id: 1, data: value(0) },
    variations: Array.from({ length: arms - 1 }, (_, i) => ({
      name: `Variant ${i + 1}`,
      id: i + 2,
      data: value(i + 1),
    })),
    ...more,
  }
}

const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }
const closed = { activations: { [String(T.activated)]: T.deactivated } }

/** Every instance has a live experiment; the seeds and tables differ. */
const STORES: Record<string, { seed: number; spec: OldInstanceSpec; splits: unknown[] }> = {
  unseeded: {
    seed: 1,
    splits: [50, 50],
    spec: {
      hashSeed: 'none',
      active: 'Halves-1',
      experiments: [experiment('Halves', 1, 2, { splits: [50, 50], ...running })],
    },
  },
  zero: {
    seed: 0,
    splits: [],
    spec: {
      hashSeed: 0,
      active: 'Equal-1',
      experiments: [experiment('Equal', 1, 3, running)],
    },
  },
  seventeen: {
    seed: 17,
    splits: [0, 100],
    spec: {
      hashSeed: 17,
      active: 'Zero First-1',
      experiments: [
        experiment('Zero First', 1, 2, { splits: [0, 100], ...running }),
        experiment('Draft', 2, 2),
        experiment('Stopped', 3, 2, { splits: [1, 99], ...closed }),
      ],
      archived: [experiment('Archived', 4, 2, { ...closed, archivedAt: T.archived })],
    },
  },
  high: {
    seed: 299,
    splits: [33, 33, 34],
    spec: {
      hashSeed: 299,
      active: 'Three-1',
      experiments: [
        experiment('Three', 1, 3, {
          splits: [33, 33, 34],
          translations: {
            'Control-1': { es: { title: 'hola' }, 'fr-CA': { title: 'salut' } },
            'Variant 2-3': { es: { title: 'adios' } },
          },
          ...running,
        }),
      ],
    },
  },
}

const DEFAULTS = Object.fromEntries(Object.keys(STORES).map((name) => [name, { title: '' }]))

let h: Harness
beforeEach(async () => {
  h = await harness()
  for (const [name, store] of Object.entries(STORES)) seedOld(h, 'old/', name, store.spec)
  await h.write('defaults.json', JSON.stringify(DEFAULTS))
})
afterEach(() => h.cleanup())

const imp = (...extra: string[]) =>
  h.run('import', ...FROM, ...TO, '--defaults', 'defaults.json', ...extra)
const puts = () => h.fake.calls.filter((call) => call.command === 'PutObject')

/** How many ids the new library puts elsewhere than the old arithmetic did with `splits`. */
async function moved(name: string, splits: unknown[]): Promise<number> {
  const store = STORES[name] as (typeof STORES)[string]
  const live = store.spec.experiments[0] as OldExperimentSpec
  const arms = [live.control, ...live.variations].map((one) => toKey(one.name))
  const chameleon = await OpenChameleon.create({
    storage: createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client }),
    logger: SILENT,
  })
  try {
    const instance = chameleon.getInstance<JsonValue>(name, { default: { title: '' } })
    let count = 0
    for (const id of IDS) {
      const was = oldArmIndex(id, arms.length, splits, store.seed)
      const is = instance.getVariation(id).variation
      if (is !== arms[was as number]) count += 1
    }
    return count
  } finally {
    await chameleon.close()
  }
}

describe('import: every user keeps their arm', () => {
  it('moves no id of any live experiment, across seeds, tables and arm counts', async () => {
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(0)
    for (const [name, store] of Object.entries(STORES)) {
      expect(await moved(name, store.splits), name).toBe(0)
    }
  })

  it('would be caught moving users: counts of percentage x 100 do not reproduce the old arms', async () => {
    await imp('--apply')
    expect(await moved('seventeen', [0, 100])).toBe(0)
    const document = JSON.parse(new TextDecoder().decode(h.fake.stored('new/seventeen.json'))) as {
      experiments: { name: string; splits: number[] }[]
    }
    const live = document.experiments.find((one) => one.name === 'zero-first')
    expect(live?.splits).toEqual([5001, 4999])
    // What a plain reading of the stored table would have written.
    ;(live as { splits: number[] }).splits = [0, 10000]
    h.fake.seed('new/seventeen.json', new TextEncoder().encode(JSON.stringify(document)))
    expect(await moved('seventeen', [0, 100])).toBeGreaterThan(2000)
    // The off-by-one alone: position 5,000 was the control's, and 50 x 100 gives it away.
    ;(live as { splits: number[] }).splits = [5000, 5000]
    h.fake.seed('new/seventeen.json', new TextEncoder().encode(JSON.stringify(document)))
    expect(await moved('seventeen', [0, 100])).toBeGreaterThan(0)
  })

  it('copies the stored seed, 1 when none is stored, onto every experiment of the instance', async () => {
    await imp('--apply')
    for (const [name, store] of Object.entries(STORES)) {
      const document = JSON.parse(new TextDecoder().decode(h.fake.stored(`new/${name}.json`))) as {
        experiments: { seed: number }[]
      }
      expect(new Set(document.experiments.map((one) => one.seed)), name).toEqual(
        new Set([store.seed]),
      )
    }
  })

  // MurmurHash3 as the old library ran it: the seed is whatever number was stored, and the first
  // bit operation on it keeps its low 32 bits.
  const word = (value: bigint): bigint => BigInt.asUintN(32, value)
  const spin = (value: bigint, by: bigint): bigint => word((value << by) | (value >> (32n - by)))
  function independentHash(text: string, seed: number): number {
    const data = new TextEncoder().encode(text)
    const mix = (k: bigint) => word(spin(word(k * 0xcc9e2d51n), 15n) * 0x1b873593n)
    let h = word(BigInt(Math.trunc(seed)))
    const whole = data.length - (data.length % 4)
    const block = (from: number, to: number) =>
      data.slice(from, to).reduceRight((sum, byte) => (sum << 8n) | BigInt(byte), 0n)
    for (let i = 0; i < whole; i += 4) {
      h = word(spin(h ^ mix(block(i, i + 4)), 13n) * 5n + 0xe6546b64n)
    }
    if (whole < data.length) h ^= mix(block(whole, data.length))
    h ^= BigInt(data.length)
    h = word((h ^ (h >> 16n)) * 0x85ebca6bn)
    h = word((h ^ (h >> 13n)) * 0xc2b2ae35n)
    return Number(h ^ (h >> 16n))
  }

  it.each([1.5, -7, -1, 5e9, 1_735_000_000_000, 2 ** 32 + 5])(
    'carries the finite seed %d as the 32-bit value the old hash used',
    async (seed) => {
      seedOld(h, 'old/', 'odd', {
        hashSeed: seed,
        active: 'Halves-1',
        experiments: [experiment('Halves', 1, 2, { splits: [50, 50], ...running })],
      })
      await h.write('defaults.json', JSON.stringify({ ...DEFAULTS, odd: { title: '' } }))
      const outcome = await imp('--apply')
      expect(outcome.code, outcome.stdout).toBe(0)
      const handle = await h.manage('odd', 'new/')
      expect(handle.getAllExperiments()).toHaveLength(1)
      const chameleon = await OpenChameleon.create({
        storage: createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client }),
        logger: SILENT,
      })
      try {
        const instance = chameleon.getInstance<JsonValue>('odd', { default: { title: '' } })
        for (const id of IDS.slice(0, 2000)) {
          // The old table [50, 50] gave the control every position up to 5,000.
          const position = Math.floor((independentHash(id, seed) / 2 ** 32) * 10000)
          const wanted = position <= 5000 ? 'control' : 'variant-1'
          expect(instance.getVariation(id).variation, id).toBe(wanted)
        }
      } finally {
        await chameleon.close()
      }
    },
  )

  it('reports the seed, the counts and the shares', async () => {
    const outcome = await imp('--json')
    const report = outcome.json() as {
      instances: { oldName: string; experiments: { seed: number; shares: string }[] }[]
    }
    const unseeded = report.instances.find((one) => one.oldName === 'unseeded')
    expect(unseeded?.experiments[0]).toMatchObject({
      seed: 1,
      counts: [5001, 4999],
      shares: '50.01/49.99',
    })
  })
})

describe('import: nothing by halves', () => {
  const broken: OldInstanceSpec = {
    active: 'Short Table-1',
    experiments: [experiment('Short Table', 1, 2, { splits: [50, 40], ...running })],
  }

  it.each([
    ['a table that left users out', broken, 'SPLITS_NOT_CARRIED', {}],
    [
      'a seed that cannot be carried',
      { ...STORES.unseeded?.spec, hashSeed: '17' } as OldInstanceSpec,
      'SEED_NOT_CARRIED',
      {},
    ],
    [
      'a seed that is null',
      { ...STORES.unseeded?.spec, hashSeed: null as unknown as number } as OldInstanceSpec,
      'SEED_NOT_CARRIED',
      {},
    ],
    [
      'a live record that cannot be read',
      {
        active: 'Half-1',
        experiments: [{ ...experiment('Half', 1, 1), ...running }],
      } as OldInstanceSpec,
      'EXPERIMENT_UNREADABLE',
      {},
    ],
    [
      'a translation under a tag that is not a locale',
      {
        active: 'Tag-1',
        experiments: [
          experiment('Tag', 1, 2, {
            translations: { 'Control-1': { 'x-': { title: 'howdy' } } },
            ...running,
          }),
        ],
      } as OldInstanceSpec,
      'PAYLOAD_DIFFERS',
      {},
    ],
  ])('writes nothing at all for %s', async (_, spec, code) => {
    seedOld(h, 'old/', 'bad', spec)
    await h.write('defaults.json', JSON.stringify({ ...DEFAULTS, bad: { title: '' } }))
    for (const flags of [[], ['--apply']]) {
      const outcome = await imp(...flags)
      expect(outcome.code, outcome.stdout).toBe(1)
      expect(outcome.stdout).toContain('NOTHING CAN BE WRITTEN')
      expect(outcome.stdout).toContain(code)
      expect(outcome.stdout).toContain('--skip')
    }
    expect(puts()).toEqual([])
  })

  it('writes nothing when an index cannot be read, since it may hold a live experiment', async () => {
    h.fake.seed('old/bad/index.json', new TextEncoder().encode('{'))
    const outcome = await imp('--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('INDEX_UNREADABLE')
    expect(puts()).toEqual([])
  })

  it('counts an unreadable live record as blocking, even with a readable one in the archive', async () => {
    seedOld(h, 'old/', 'bad', {
      active: 'Half-1',
      experiments: [experiment('Half', 1, 1, running)],
      archived: [experiment('Half', 1, 2)],
    })
    await h.write('defaults.json', JSON.stringify({ ...DEFAULTS, bad: { title: '' } }))
    const outcome = await imp('--apply')
    expect(outcome.stdout).toContain('NOTHING CAN BE WRITTEN')
    expect(puts()).toEqual([])
  })

  it('writes nothing while the target has another live experiment in an instance', async () => {
    const handle = await h.manage('zero', 'new/')
    await handle.createExperiment(
      { name: 'mine' },
      arm('a', { title: 'a' }),
      [arm('b', { title: 'b' })],
      [50, 50],
    )
    await handle.activateExperiment({ name: 'mine' })
    const before = puts().length
    const outcome = await imp('--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('ANOTHER_EXPERIMENT_LIVE')
    expect(puts()).toHaveLength(before)
  })

  it('leaves an instance out on purpose with --skip, imports the rest and says what it left', async () => {
    seedOld(h, 'old/', 'bad', broken)
    seedOld(h, 'old/', 'worse', broken)
    const outcome = await imp('--apply', '--skip', 'bad', '--skip', 'worse', '--skip', 'typo')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain("left out on purpose (--skip): 'bad'")
    expect(outcome.stdout).toContain("instance 'bad' -> 'bad': leftOut")
    expect(outcome.stdout).toContain("does not have: 'typo'")
    expect(h.fake.stored('new/zero.json')).toBeDefined()
    expect(h.fake.stored('new/bad.json')).toBeUndefined()
  })

  it('reports and leaves out a stopped experiment that cannot be carried, and writes the rest', async () => {
    seedOld(h, 'old/', 'old-table', {
      experiments: [
        experiment('Short Table', 1, 2, { splits: [50, 40], ...closed }),
        experiment('Ok', 2, 2),
      ],
    })
    await h.write('defaults.json', JSON.stringify({ ...DEFAULTS, 'old-table': { title: '' } }))
    const outcome = await imp('--apply')
    expect(outcome.stdout).not.toContain('NOTHING CAN BE WRITTEN')
    expect(outcome.stdout).toContain('SPLITS_NOT_CARRIED')
    expect(puts()).toHaveLength(5)
  })

  it('finishes what an interrupted run began, and is a success when run again', async () => {
    await imp('--apply')
    const stored = h.fake.stored('new/zero.json')
    const again = await imp('--apply')
    expect(again.code, again.stdout).toBe(0)
    expect(again.stdout).toContain('instances: 4 alreadyImported')
    expect(puts()).toHaveLength(4)
    expect(h.fake.stored('new/zero.json')).toEqual(stored)
  })

  it('counts an experiment changed in the target as a conflict, never overwriting it', async () => {
    await imp('--apply')
    const handle = await h.manage('zero', 'new/')
    await handle.deactivateExperiment({ name: 'equal' })
    const before = puts().length
    const again = await imp('--apply')
    expect(again.code).toBe(1)
    expect(again.stdout).toContain('EXPERIMENT_EXISTS')
    expect(puts()).toHaveLength(before)
  })
})

describe('import: --check-ids', () => {
  const ids = (list: readonly string[]) => h.write('ids.txt', `\uFEFF${list.join('\r\n')}\n\n  \n`)

  interface Checked {
    check: {
      ids: number
      differs: boolean
      experiments: {
        instance: string
        compared: number
        movedIds: number
        different: unknown[]
        known: { arm: string; locale: string }[]
      }[]
    }
  }

  it('proves every live experiment before anything is written, and after, without printing an id', async () => {
    await ids(IDS)
    for (const flags of [[], ['--apply']]) {
      const outcome = await imp('--check-ids', 'ids.txt', ...flags, '--json')
      expect(outcome.code, outcome.stderr).toBe(0)
      const { check } = outcome.json() as Checked
      expect(check.ids).toBe(IDS.length)
      expect(check.differs).toBe(false)
      expect(check.experiments.map((one) => [one.instance, one.movedIds])).toEqual([
        ['high', 0],
        ['seventeen', 0],
        ['unseeded', 0],
        ['zero', 0],
      ])
      expect(outcome.stdout).not.toContain(IDS[0])
      expect(outcome.stdout).not.toContain('person1@')
    }
  })

  it('lists the requests that now get a translation apart from the differences', async () => {
    await ids(['a'])
    const outcome = await imp('--check-ids', 'ids.txt', '--json')
    const high = (outcome.json() as Checked).check.experiments[0]
    expect(high?.different).toEqual([])
    expect(high?.known).toContainEqual({ arm: 'control', locale: 'es-<a region>' })
    const text = await imp('--check-ids', 'ids.txt')
    expect(text.stdout).toContain('known and intended, not counted')
    expect(text.stdout).toContain('check: passed')
  })

  it('does not compare a blocked experiment, nor count it as a difference', async () => {
    await imp('--apply')
    const handle = await h.manage('zero', 'new/')
    await handle.deactivateExperiment({ name: 'equal' })
    await ids(IDS.slice(0, 100))
    const outcome = await imp('--check-ids', 'ids.txt', '--json')
    expect(outcome.code).toBe(1)
    const { check } = outcome.json() as Checked
    expect(check.experiments.map((e) => e.instance)).toEqual(['high', 'seventeen', 'unseeded'])
    expect(check.differs).toBe(false)
    expect(check).toMatchObject({ notCompared: { blocked: 1, leftOut: 0 } })
  })

  it('writes nothing when the check fails: an id the new library refuses had an arm before', async () => {
    await ids(['x'.repeat(300)])
    const outcome = await imp('--check-ids', 'ids.txt', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('check: FAILED')
    expect(puts()).toEqual([])
  })

  it('does not pass a file with no id in it', async () => {
    await ids([])
    const outcome = await imp('--check-ids', 'ids.txt')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('the file held no id')
  })

  it('refuses a file that is not there before reading either store', async () => {
    const outcome = await imp('--check-ids', 'nowhere.txt')
    expect(outcome.code).toBe(64)
    expect(h.fake.calls).toEqual([])
  })

  it('is refused on another command, as --skip is', async () => {
    for (const flag of ['--check-ids=a', '--skip=a']) {
      const outcome = await h.run('list', flag, ...TO)
      expect(outcome.code).toBe(64)
      expect(outcome.stderr).toContain('only for import')
    }
  })
})

describe('import: what users were served', () => {
  const two = (data: unknown, other: unknown): OldInstanceSpec => ({
    active: 'T-1',
    experiments: [
      {
        name: 'T',
        id: 1,
        control: { name: 'a', id: 1, data },
        variations: [{ name: 'b', id: 2, data: other }],
        splits: [50, 50],
        ...running,
      },
    ],
  })

  async function only(spec: OldInstanceSpec, value: unknown): Promise<void> {
    h = await harness()
    seedOld(h, 'old/', 'one', spec)
    await h.write('defaults.json', JSON.stringify({ one: value }))
  }

  const served = async (locale: string): Promise<unknown> => {
    const chameleon = await OpenChameleon.create({
      storage: createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client }),
      logger: SILENT,
    })
    try {
      const instance = chameleon.getInstance<unknown>('one', {
        default: null,
        validate: (_: unknown): _ is unknown => true,
      })
      const result = instance.getVariation('x', {
        force: { experiment: 't', variation: 'a' },
        locale,
      })
      return JSON.parse(JSON.stringify(result.data))
    } finally {
      await chameleon.close()
    }
  }

  it.each<[string, unknown, Record<string, unknown>, unknown]>([
    [
      'a translation that put keys beside those of the payload',
      { 'button.label': 'Go' },
      { 'button.label': 'Ir' },
      { 'button.label': 'Go', button: { label: 'Ir' } },
    ],
    ['an array at the root', [{ t: 'Go' }], { '0.t': 'Ir' }, [{ t: 'Ir' }]],
    ['nested arrays', { r: [[{ t: 'Go' }]] }, { 'r[0][0].t': 'Ir' }, { r: [[{ t: 'Ir' }]] }],
  ])('carries %s', async (_, data, paths, wanted) => {
    const spec = two(data, data)
    const experiment = spec.experiments[0] as OldExperimentSpec
    await only(
      { ...spec, experiments: [{ ...experiment, translations: { 'a-1': { es: paths } } }] },
      data,
    )
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(await served('es')).toEqual(wanted)
  })

  it('refuses a payload shape the default does not have, naming the place and both ways out', async () => {
    const blocks = {
      blocks: [
        { type: 'text', text: 'a' },
        { type: 'image', src: 'SECRET' },
      ],
    }
    await only(two(blocks, blocks), blocks)
    const outcome = await imp('--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain(
      "at 'blocks[1].text' the default has text and the payload has nothing",
    )
    expect(outcome.stdout).toContain('whenever no experiment is live')
    expect(outcome.stdout).toContain('your own validate')
    expect(outcome.stdout).toContain('--custom-validate')
    expect(outcome.stdout).not.toContain('SECRET')
    expect(puts()).toEqual([])
  })

  // The old library answered null for these, so the app served its default, not the payload.
  it.each<[string, unknown]>([
    ['empty text', ''],
    ['zero', 0],
    ['false', false],
    ['null', null],
  ])('does not serve %s where the app served its default', async (_, nothing) => {
    await only(two(nothing, 'b'), 'fallback')
    const outcome = await imp('--apply', '--custom-validate', 'one')
    expect(outcome.code, outcome.stdout).toBe(1)
    expect(outcome.stdout).toContain('PAYLOAD_DIFFERS')
    expect(puts()).toEqual([])
  })

  it.each<[string, unknown]>([
    ['empty text', ''],
    ['zero', 0],
    ['false', false],
  ])('reads a translation that was %s as the default the app served', async (_, nothing) => {
    // With the base equal to the default, the base is what the app served: nothing differs.
    await only(two({ t: 'fallback' }, { t: 'fallback' }), { t: 'fallback' })
    const key = 'old/one/index.json'
    const index = JSON.parse(new TextDecoder().decode(h.fake.stored(key))) as {
      experiments: Record<string, { translatedVariationsMap: Record<string, unknown> }>
    }
    ;(
      index.experiments['T-1'] as { translatedVariationsMap: Record<string, unknown> }
    ).translatedVariationsMap['a-1'] = { es: { data: nothing } }
    h.fake.seed(key, new TextEncoder().encode(JSON.stringify(index)))
    const same = await imp()
    expect(same.code, same.stdout).toBe(0)
    await h.write('defaults.json', JSON.stringify({ one: { t: 'other' } }))
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(1)
    expect(outcome.stdout).toContain('PAYLOAD_DIFFERS')
  })

  it('takes such payloads for an instance whose code passes validate, and says the code must', async () => {
    await only(two({ cta: null }, { cta: 'Buy' }), { cta: null })
    expect((await imp('--apply')).code).toBe(1)
    const outcome = await imp('--apply', '--custom-validate', 'one')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain('THE CODE MUST PASS validate')
    expect(outcome.stdout).toContain("'one' -> getInstance('one', ...)")
    expect(outcome.stdout).toContain('1 proven')
  })
})

describe('import: the ids file', () => {
  it('does not read a byte-order mark as part of the first id', async () => {
    // 256 bytes is the longest id that gets an arm: three more for the mark would lose it.
    await h.write('ids.txt', `\uFEFF${'x'.repeat(256)}\n`)
    const outcome = await imp('--check-ids', 'ids.txt')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain('check: passed')
  })

  it.each([
    ['UTF-16 with a mark', Buffer.from('\uFEFFuser-1\r\n', 'utf16le')],
    ['big-endian UTF-16', Buffer.from('\uFEFFuser-1\r\n', 'utf16le').swap16()],
    ['UTF-16 with no mark', Buffer.from('user-1\r\n', 'utf16le')],
  ])('is refused as %s, with nothing written', async (_, bytes) => {
    await h.write('ids.txt', 'x')
    await writeFile(join(h.dir, 'ids.txt'), bytes)
    const outcome = await imp('--check-ids', 'ids.txt', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stderr).toContain('save it as UTF-8 text')
    expect(puts()).toEqual([])
  })
})
