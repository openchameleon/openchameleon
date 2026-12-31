/**
 * `import --only` moves the instances named and no others: everything the import promises applies to
 * them, and moving every instance one at a time ends where one full import ends.
 */
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import { createStorage } from '@/storage.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import {
  T,
  seedOld,
  writeOldDir,
  type OldExperimentSpec,
  type OldInstanceSpec,
} from '../helpers/old-bucket.js'
import { arm } from '../helpers/seed.js'

const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }

function experiment(name: string, more: Partial<OldExperimentSpec> = {}): OldExperimentSpec {
  return {
    name,
    id: 1,
    control: { name: 'Control', id: 1, data: arm('control', { title: 'a' }).data },
    variations: [{ name: 'Variant', id: 2, data: { title: 'b' } }],
    splits: [50, 50],
    ...more,
  }
}

const live = (name: string): OldInstanceSpec => ({
  active: `${name}-1`,
  experiments: [experiment(name, running)],
})

/** Two names that make one key, one with an archive and a draft, and one with nothing live. */
const STORE: Record<string, OldInstanceSpec> = {
  'Pay Wall': live('Big Test'),
  'pay-wall': live('Other'),
  checkout: {
    ...live('Button'),
    experiments: [experiment('Button', running), experiment('Draft')],
    archived: [experiment('Old One', { archivedAt: T.archived })],
  },
  search: { experiments: [experiment('Order')] },
}

const DEFAULTS = Object.fromEntries(Object.keys(STORE).map((name) => [name, { title: '' }]))

let h: Harness
beforeEach(async () => {
  h = await harness()
  for (const [name, spec] of Object.entries(STORE)) seedOld(h, 'old/', name, spec)
  await defaults()
})
afterEach(() => h.cleanup())

async function defaults(value: unknown = DEFAULTS): Promise<void> {
  await h.write('defaults.json', JSON.stringify(value))
}

const FROM = ['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/']
const to = (prefix: string) => ['--bucket', FAKE_BUCKET, '--prefix', prefix]
const args = (prefix: string, ...extra: string[]) => [
  'import',
  ...FROM,
  ...to(prefix),
  '--defaults',
  'defaults.json',
  ...extra,
]
const imp = (...extra: string[]) => h.run(...args('new/', ...extra))
const only = (name: string, ...extra: string[]) => imp('--only', name, ...extra)
const puts = () => h.fake.calls.filter((call) => call.command === 'PutObject')
const file = (name: string) => readFile(join(h.dir, name), 'utf8')
const BROKEN = 'old/broken/index.json'
const breakOne = () => h.fake.seed(BROKEN, new TextEncoder().encode('{'))

interface MapFile {
  source: unknown
  target: unknown
  instances: {
    oldName: string
    newName: string | null
    status: string
    experiments: { oldComposite: string; newName: string; status: string; counts: number[] }[]
  }[]
}
const mapFile = async (name = 'map.json') => JSON.parse(await file(name)) as MapFile
const statuses = async () =>
  (await mapFile()).instances.map((one) => `${one.oldName}:${one.status}`)

interface Json {
  notAsked?: number
  instances: { oldName: string; newName: string; status: string }[]
  blockers: unknown[]
  notes: string[]
  check?: { experiments: { instance: string }[] }
  summary: { unread: { path: string }[] }
}

describe('import --only: moving every instance one at a time ends where a full import ends', () => {
  it('writes the same documents and, byte for byte, the same two map files', async () => {
    breakOne()
    const fixed = ['--skip', 'broken', '--apply']
    const full = await h.run(...args('new/', '--map', 'map', ...fixed))
    expect(full.code, full.stdout).toBe(0)

    // A second store like the first: the map names the store the documents went to.
    const one = await harness()
    try {
      for (const [name, spec] of Object.entries(STORE)) seedOld(one, 'old/', name, spec)
      one.fake.seed(BROKEN, new TextEncoder().encode('{'))
      await one.write('defaults.json', JSON.stringify(DEFAULTS))
      for (const name of ['search', 'pay-wall', 'broken', 'checkout', 'Pay Wall']) {
        const outcome = await one.run(...args('new/', '--only', name, '--map', 'map', ...fixed))
        expect(outcome.code, outcome.stdout).toBe(0)
      }
      for (const key of ['pay-wall', 'pay-wall-2', 'checkout', 'search']) {
        expect(one.fake.stored(`new/${key}.json`), key).toBeDefined()
        expect(one.fake.stored(`new/${key}.json`), key).toEqual(h.fake.stored(`new/${key}.json`))
      }
      for (const map of ['map.json', 'map.csv']) {
        expect(await readFile(join(one.dir, map), 'utf8'), map).toBe(await file(map))
      }
    } finally {
      await one.cleanup()
    }
  })

  it('gives an instance the new name a full import gives it', async () => {
    const outcome = await only('Pay Wall', '--apply', '--json')
    // `pay-wall` is a key already, so it keeps the plain one whether or not it is asked for.
    expect((outcome.json() as Json).instances.map((one) => one.newName)).toEqual(['pay-wall-2'])
    expect(h.fake.stored('new/pay-wall.json')).toBeUndefined()
  })

  it('changes no document and doubles no entry when an instance is imported again', async () => {
    await only('checkout', '--apply', '--map', 'map')
    const csv = await file('map.csv')
    const before = puts().length
    const outcome = await only('checkout', '--apply', '--map', 'map')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(puts()).toHaveLength(before)
    expect(await statuses()).toEqual(['checkout:alreadyImported'])
    expect((await file('map.csv')).split('\n')).toHaveLength(csv.split('\n').length)
  })

  it('writes nothing to the store on a dry run', async () => {
    const outcome = await only('checkout', '--map', 'map')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(puts()).toEqual([])
    expect(await statuses()).toEqual(['checkout:ready'])
  })
})

describe('import --only: the instances not asked for', () => {
  it('neither block the run nor change the exit code, and are counted in one line', async () => {
    breakOne()
    await defaults({ checkout: { title: '' } })
    const text = await only('checkout', '--apply')
    expect(text.code, text.stdout).toBe(0)
    expect(text.stdout).toContain('4 instances not asked for (--only)')
    expect(text.stdout).not.toContain('pay-wall')
    const json = (await only('checkout', '--json')).json() as Json
    expect(json.notAsked).toBe(4)
    expect(json.blockers).toEqual([])
    expect(json.instances.map((one) => one.oldName)).toEqual(['checkout'])
    expect(json.notes.filter((note) => note.includes('defaults file'))).toEqual([])
  })

  it('leave a report without --only as it was', async () => {
    const outcome = await imp('--json')
    expect(outcome.json()).not.toHaveProperty('notAsked')
    expect((await imp()).stdout).not.toContain('not asked for')
  })

  it('are not read: only the files of the instances asked for are', async () => {
    await only('checkout', '--only', 'search', '--apply')
    const read = h.fake.calls
      .filter((call) => call.command === 'GetObject')
      .map((call) => String(call.input.Key))
      .filter((key) => key.startsWith('old/'))
    expect([...new Set(read)].sort()).toEqual([
      'old/checkout/archive.json',
      'old/checkout/index.json',
      'old/index.json',
      'old/search/archive.json',
      'old/search/index.json',
    ])
  })

  it('are not compared by --check-ids', async () => {
    await h.write('ids.txt', 'a\nb\nc\n')
    const outcome = await only('checkout', '--check-ids', 'ids.txt', '--json')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect((outcome.json() as Json).check?.experiments.map((one) => one.instance)).toEqual([
      'checkout',
    ])
  })

  it('keep a blocker of an instance that is asked for', async () => {
    await defaults({})
    const outcome = await only('checkout', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('NO_DEFAULT')
    expect(puts()).toEqual([])
  })

  it('leave what a folder copy holds and is not read out of the report', async () => {
    const old = join(h.dir, 'copy')
    for (const [name, spec] of Object.entries(STORE)) await writeOldDir(old, name, spec)
    await mkdir(join(old, 'search', 'Gone-9'), { recursive: true })
    await writeFile(join(old, 'search', 'Gone-9', 'Control-1.json'), '{}')
    await symlink(join(old, 'index.json'), join(old, 'a-link'))
    const from = ['--from-dir', 'copy', ...to('new/'), '--defaults', 'defaults.json', '--json']
    const other = await h.run('import', ...from, '--only', 'checkout')
    expect(other.code, other.stdout).toBe(0)
    expect((other.json() as Json).summary.unread).toEqual([])
    const own = await h.run('import', ...from, '--only', 'search')
    expect(own.code).toBe(1)
    expect((own.json() as Json).summary.unread.map((one) => one.path)).toEqual(['search/Gone-9'])
  })
})

describe('import --only: flags', () => {
  it('refuses a name the old store does not have, before anything is written', async () => {
    const outcome = await only('Checkout', '--apply', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain("--only names nothing in the old store: 'Checkout'")
    expect(puts()).toEqual([])
    await expect(file('map.json')).rejects.toThrow()
  })

  it('needs a value, and goes with import alone', async () => {
    expect((await imp('--only=')).stderr).toContain("option '--only' needs a value")
    const list = await h.run('list', ...to('new/'), '--only', 'checkout')
    expect(list.code).toBe(64)
    expect(list.stderr).toContain('--only is only for import')
  })

  it('ignores with a note a --skip or --custom-validate about an instance not asked for', async () => {
    breakOne()
    const flags = [
      ...['--skip', 'search', '--skip', 'pay-wall/Other-1', '--skip', 'broken/Gone-1'],
      ...['--custom-validate', 'search'],
    ]
    const outcome = await only('checkout', '--apply', '--json', ...flags)
    expect(outcome.code, outcome.stdout).toBe(0)
    const about = (flag: string, value: string) =>
      `not used: --${flag} '${value}' is about an instance that --only does not ask for`
    expect((outcome.json() as Json).notes).toEqual(
      expect.arrayContaining([
        about('skip', 'search'),
        about('skip', 'pay-wall/Other-1'),
        about('skip', 'broken/Gone-1'),
        about('custom-validate', 'search'),
      ]),
    )
  })

  it('still applies a --skip about an instance that is asked for', async () => {
    const outcome = await only('checkout', '--skip', 'checkout/Draft-1', '--apply')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain("left out on purpose (--skip): 'checkout/Draft-1'")
    expect(outcome.stdout).toContain("experiment 'Draft-1' -> 'draft' (renamed) (draft): leftOut")
  })

  it('refuses a --skip or --custom-validate that names nothing in the old store', async () => {
    for (const flags of [
      ['--skip', 'nowhere'],
      ['--skip', 'search/Nothing-1'],
      ['--custom-validate', 'nowhere'],
    ]) {
      const outcome = await only('checkout', ...flags)
      expect(outcome.code, flags.join(' ')).toBe(64)
      expect(outcome.stderr, flags.join(' ')).toContain('names nothing in the old store')
    }
  })
})

describe('import --only: the map is added to', () => {
  /** Run `--only checkout --apply --map map`, doing `meanwhile` when the document is written. */
  async function whileWriting(meanwhile: () => Promise<void>) {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    const storage: IStorageAdapter = {
      capabilities: real.capabilities,
      list: (prefix) => real.list(prefix),
      read: (key, options) => real.read(key, options),
      write: async (key, bytes, version) => {
        await meanwhile()
        return real.write(key, bytes, version)
      },
    }
    return h.runWith(storage, ...args('new/', '--only', 'checkout', '--apply', '--map', 'map'))
  }

  it('keeps what was added to the map while the run was going', async () => {
    const outcome = await whileWriting(async () => {
      await only('search', '--map', 'map')
    })
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(await statuses()).toEqual(['checkout:created', 'search:ready'])
  })

  it('reports a map that can no longer be added to, and leaves it as it is', async () => {
    const outcome = await whileWriting(() => h.write('map.json', 'mine'))
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('the map may be partly written: run the same command again')
    expect(await file('map.json')).toBe('mine')
  })

  it('keeps the entry of an imported instance when a later run of it is blocked', async () => {
    await only('checkout', '--apply', '--map', 'map')
    const before = await file('map.json')
    await defaults({})
    const blocked = await only('checkout', '--apply', '--map', 'map')
    expect(blocked.code).toBe(1)
    expect(await file('map.json')).toBe(before)
  })

  it('replaces an entry that says nothing was imported', async () => {
    await defaults({})
    await only('checkout', '--map', 'map')
    expect(await statuses()).toEqual(['checkout:skipped'])
    await defaults()
    await only('checkout', '--apply', '--map', 'map')
    expect(await statuses()).toEqual(['checkout:created'])
  })

  it('refuses a map made from another old store, before anything is read or written', async () => {
    await only('checkout', '--map', 'map')
    const [json, csv] = [await file('map.json'), await file('map.csv')]
    for (const [name, spec] of Object.entries(STORE)) seedOld(h, 'other/', name, spec)
    const calls = h.fake.calls.length
    const outcome = await h.run(
      'import',
      ...['--from-bucket', FAKE_BUCKET, '--from-prefix', 'other/', ...to('new/')],
      ...['--defaults', 'defaults.json', '--only', 'search', '--apply', '--map', 'map'],
    )
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('it was made from another old store')
    expect(h.fake.calls).toHaveLength(calls)
    expect([await file('map.json'), await file('map.csv')]).toEqual([json, csv])
  })

  it.each([
    ['text that is not JSON', 'map.json', 'mine'],
    ['other JSON', 'map.json', '{ "instances": [] }'],
    ['a map with no source', 'map.json', '{ "instances": [{ "oldName": "a" }] }'],
    ['a CSV with no JSON beside it', 'map.csv', 'mine'],
  ])('refuses %s and leaves it as it is', async (_, name, text) => {
    await h.write(name, text)
    const calls = h.fake.calls.length
    const outcome = await only('checkout', '--apply', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('cannot add to the map file')
    expect(h.fake.calls).toHaveLength(calls)
    expect(await file(name)).toBe(text)
  })

  it('refuses a map of this old store with an entry it could not have written', async () => {
    const source = { kind: 'bucket', bucket: FAKE_BUCKET, prefix: 'old/' }
    const target = { bucket: FAKE_BUCKET, prefix: 'new/' }
    const text = JSON.stringify({ source, target, instances: [{ oldName: 'a' }] })
    await h.write('map.json', text)
    const outcome = await only('checkout', '--apply', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain(
      'it is not a map that release 0.4.0 or later of this command wrote',
    )
    expect(await file('map.json')).toBe(text)
  })

  it('refuses a CSV that is not of a map, beside one that is', async () => {
    await only('checkout', '--map', 'map')
    await h.write('map.csv', 'mine')
    const outcome = await only('search', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('not the CSV of a map')
    expect(await file('map.csv')).toBe('mine')
  })

  it('refuses a link where the map should be', async () => {
    await only('checkout', '--map', 'real')
    await symlink(join(h.dir, 'real.json'), join(h.dir, 'map.json'))
    const outcome = await only('search', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('not a file that can be read')
  })

  it('is not added to without --only: a full import still never overwrites it', async () => {
    await only('checkout', '--map', 'map')
    const outcome = await imp('--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('the map never overwrites')
  })

  it('names the old store it was made from and the store it was made for', async () => {
    await only('checkout', '--map', 'map')
    const map = await mapFile()
    expect(map.source).toEqual({ kind: 'bucket', bucket: FAKE_BUCKET, prefix: 'old/' })
    expect(map.target).toEqual({ bucket: FAKE_BUCKET, prefix: 'new/' })
  })

  it('refuses a map made for another target, before anything is read or written', async () => {
    await h.run(...args('staging/', '--only', 'checkout', '--apply', '--map', 'map'))
    const [json, csv] = [await file('map.json'), await file('map.csv')]
    const calls = h.fake.calls.length
    const outcome = await h.run(...args('prod/', '--only', 'checkout', '--apply', '--map', 'map'))
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('use one map for each target')
    expect(h.fake.calls).toHaveLength(calls)
    expect([await file('map.json'), await file('map.csv')]).toEqual([json, csv])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'says a folder that cannot be written to is that, and to keep the map',
    async () => {
      await mkdir(join(h.dir, 'maps'))
      await only('checkout', '--map', 'maps/map')
      await chmod(join(h.dir, 'maps'), 0o500)
      try {
        const outcome = await only('search', '--map', 'maps/map')
        expect(outcome.code).toBe(64)
        expect(outcome.stderr).toContain('its folder cannot be written to; keep the map')
        expect(outcome.stderr).not.toContain('remove it')
      } finally {
        await chmod(join(h.dir, 'maps'), 0o700)
      }
    },
  )
})

describe('import --only: an entry of the map never vanishes without a word', () => {
  const reimport = async (second: readonly OldExperimentSpec[]) => {
    const first = [experiment('Alpha', running), experiment('Beta', { id: 2 })]
    seedOld(h, 'old/', 'shop', { active: 'Alpha-1', experiments: first })
    await defaults({ shop: { title: '' } })
    expect((await only('shop', '--apply', '--map', 'map')).code).toBe(0)
    // The old store changed, and the place it was imported into was emptied.
    seedOld(h, 'old/', 'shop', {
      active: `${second[0]?.name}-${second[0]?.id}`,
      experiments: second,
    })
    h.fake.remove('new/shop.json')
    const outcome = await only('shop', '--apply', '--map', 'map', '--json')
    expect(outcome.code, outcome.stdout).toBe(0)
    const entry = (await mapFile()).instances[0]
    return { notes: (outcome.json() as Json).notes, rows: entry?.experiments ?? [], entry }
  }

  it('keeps and names what a run did not import, replaces what it did and adds what is new', async () => {
    const { notes, rows } = await reimport([
      experiment('Gamma', { id: 3, ...running }),
      experiment('Beta', { id: 2, splits: [70, 30] }),
    ])
    expect(rows.map((row) => `${row.oldComposite}:${row.status}:${row.counts.join('/')}`)).toEqual([
      'Beta-2:created:7001/2999',
      'Gamma-3:created:5001/4999',
      'Alpha-1:created:5001/4999',
    ])
    expect(notes.filter((note) => note.includes('the map'))).toEqual([
      "kept in the map from an earlier import: 'shop' experiment 'Alpha-1'",
    ])
  })

  it('names an entry it drops because another experiment now has its new name', async () => {
    const { notes, rows } = await reimport([
      experiment('Alpha', { id: 9, ...running }),
      experiment('Beta', { id: 2 }),
    ])
    expect(rows.map((row) => `${row.oldComposite}:${row.newName}`)).toEqual([
      'Alpha-9:alpha',
      'Beta-2:beta',
    ])
    expect(notes).toContain(
      "no longer in the map: 'shop' experiment 'Alpha-1', since the name 'alpha' is now that of 'Alpha-9'",
    )
  })
})

describe('import --only: a new name the map already tells of', () => {
  /** `Pay Wall` moved while it was the only one of its key; `pay-wall` appears afterwards. */
  async function movedThenTaken(spec: OldInstanceSpec, ...first: string[]): Promise<void> {
    await h.cleanup()
    h = await harness()
    seedOld(h, 'old/', 'Pay Wall', live('Big Test'))
    await defaults({ 'Pay Wall': { title: '' }, 'pay-wall': { title: '' } })
    expect((await only('Pay Wall', '--map', 'map', ...first)).code).toBe(0)
    seedOld(h, 'old/', 'pay-wall', spec)
  }

  it.each([
    ['with a live experiment', live('Other')],
    ['with nothing live', { experiments: [experiment('Other')] }],
  ])('blocks another instance %s that would be written under it', async (_, spec) => {
    await movedThenTaken(spec, '--apply')
    const before = h.fake.stored('new/pay-wall.json')
    const writes = puts().length
    const outcome = await only('pay-wall', '--apply', '--map', 'map')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain("the document of the old instance 'Pay Wall'")
    expect(outcome.stdout).toContain('NAME_IN_MAP')
    expect(puts()).toHaveLength(writes)
    expect(h.fake.stored('new/pay-wall.json')).toEqual(before)
  })

  it('blocks the moved instance that would now get another name, and keeps its entry', async () => {
    await movedThenTaken(live('Other'), '--apply')
    const writes = puts().length
    const outcome = await only('Pay Wall', '--apply', '--map', 'map')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain("this run would name it 'pay-wall-2'")
    expect(puts()).toHaveLength(writes)
    expect((await mapFile()).instances[0]).toMatchObject({
      newName: 'pay-wall',
      status: 'created',
    })
  })

  it('does not block on the name of an instance that was only tried', async () => {
    await movedThenTaken(live('Other'))
    const outcome = await only('pay-wall', '--apply', '--map', 'map')
    expect(outcome.code, outcome.stdout).toBe(0)
  })
})

describe('import --only: without --map', () => {
  const note = 'without --map nothing protects the names'

  it('says that the names are not protected and to use --map in every run', async () => {
    const outcome = await only('checkout', '--json')
    const notes = (outcome.json() as Json).notes.join()
    expect(notes).toContain(note)
    expect(notes).toContain('Give --map, with the same path, in every run')
  })

  it('says nothing of it with --map, or without --only', async () => {
    expect((await only('checkout', '--map', 'map')).stdout).not.toContain(note)
    expect((await imp()).stdout).not.toContain(note)
  })
})

describe('import --only: an instance renamed in the old store after it moved', () => {
  /** Rename the old folder `from`, as the old store would after it: the root index included. */
  function rename(from: string, to: string): void {
    for (const file of ['index.json', 'archive.json']) h.fake.remove(`old/${from}/${file}`)
    const root = new TextDecoder().decode(h.fake.stored('old/index.json'))
    h.fake.seed('old/index.json', new TextEncoder().encode(root.replace(`"${from}"`, `"${to}"`)))
    seedOld(h, 'old/', to, live('Big Test'))
  }

  it('is blocked, and told to take its old name again, which works', async () => {
    await h.cleanup()
    h = await harness()
    await defaults({ 'Pay Wall': { title: '' }, 'pay wall': { title: '' } })
    seedOld(h, 'old/', 'Pay Wall', live('Big Test'))
    await only('Pay Wall', '--apply', '--map', 'map')
    rename('Pay Wall', 'pay wall')
    const blocked = await only('pay wall', '--apply', '--map', 'map')
    expect(blocked.code, blocked.stdout).toBe(1)
    expect(blocked.stdout).toContain('NAME_IN_MAP')
    expect(blocked.stdout).toContain('give it its old name again and run again')
    expect(blocked.stdout).toContain('keep it on the old library')

    rename('pay wall', 'Pay Wall')
    const restored = await only('Pay Wall', '--apply', '--map', 'map')
    expect(restored.code, restored.stdout).toBe(0)
  })
})

describe('import --only: one folder or prefix, however it is written', () => {
  it('takes a prefix with and without its slash as one, for the old store and the target', async () => {
    const run = (from: string, prefix: string, name: string) =>
      h.run(
        'import',
        ...['--from-bucket', FAKE_BUCKET, '--from-prefix', from, ...to(prefix)],
        ...['--defaults', 'defaults.json', '--only', name, '--map', 'map'],
      )
    await run('old', 'staging', 'checkout')
    const outcome = await run('old/', 'staging/', 'search')
    expect(outcome.code, outcome.stderr).toBe(0)
    const map = await mapFile()
    expect(map.source).toMatchObject({ prefix: 'old/' })
    expect(map.target).toMatchObject({ prefix: 'staging/' })
  })

  it('takes ./copy and copy/ as one folder', async () => {
    for (const [name, spec] of Object.entries(STORE)) {
      await writeOldDir(join(h.dir, 'copy'), name, spec)
    }
    const run = (folder: string, name: string) =>
      h.run(
        'import',
        ...['--from-dir', folder, ...to('new/'), '--defaults', 'defaults.json'],
        ...['--only', name, '--map', 'map'],
      )
    await run('./copy', 'checkout')
    const outcome = await run('copy/', 'search')
    expect(outcome.code, outcome.stderr).toBe(0)
    expect((await mapFile()).source).toEqual({ kind: 'folder', path: 'copy' })
  })
})

describe('import --only: an old store repaired in a copy', () => {
  const fromDir = (folder: string, name: string, ...extra: string[]) =>
    h.run(
      'import',
      ...['--from-dir', folder, ...to('new/'), '--defaults', 'defaults.json'],
      ...['--only', name, '--map', 'map', ...extra],
    )

  beforeEach(async () => {
    for (const folder of ['copy', 'other']) {
      for (const [name, spec] of Object.entries(STORE)) {
        await writeOldDir(join(h.dir, folder), name, spec)
      }
    }
  })

  it('adds to the map made from the bucket, which keeps its source', async () => {
    await only('checkout', '--apply', '--map', 'map')
    const { source } = await mapFile()
    const outcome = await fromDir('copy', 'search', '--apply')
    expect(outcome.code, outcome.stdout + outcome.stderr).toBe(0)
    expect((await mapFile()).source).toEqual(source)
    expect(await statuses()).toEqual(['checkout:created', 'search:created'])
    expect((await only('Pay Wall', '--map', 'map')).code).toBe(0)
  })

  it('refuses another folder for a map made from a folder', async () => {
    await fromDir('copy', 'checkout')
    const outcome = await fromDir('other', 'search')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('it was made from another old store')
  })

  it('refuses the bucket for a map made from a folder', async () => {
    await fromDir('copy', 'checkout')
    const outcome = await only('search', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('it was made from another old store')
  })
})
