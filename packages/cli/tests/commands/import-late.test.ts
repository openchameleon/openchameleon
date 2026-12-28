/** Rare states: a target near its limits, names that move between runs, an old store edited mid-run. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildDocument } from '@/import/build.js'
import { convertInstance, MOST_DOCUMENT_BYTES } from '@/import/convert.js'
import { readOldInstance } from '@/import/old-format.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import {
  T,
  oldFiles,
  overSize,
  seedOld,
  type OldExperimentSpec,
  type OldInstanceSpec,
} from '../helpers/old-bucket.js'

const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }

const experiment = (name: string, more: Partial<OldExperimentSpec> = {}): OldExperimentSpec => ({
  name,
  id: 1,
  control: { name: 'Control', id: 1, data: { title: 'a' } },
  variations: [{ name: 'B', id: 2, data: { title: 'b' } }],
  splits: [50, 50],
  ...more,
})

/** An experiment of about `2 * size` bytes. */
const big = (
  name: string,
  size: number,
  more: Partial<OldExperimentSpec> = {},
): OldExperimentSpec =>
  experiment(name, {
    control: { name: 'Control', id: 1, data: { title: 'x'.repeat(size) } },
    variations: [{ name: 'B', id: 2, data: { title: 'y'.repeat(size) } }],
    ...more,
  })

/** About 400,000 payload values across locales, in few bytes. */
const many = (name: string, more: Partial<OldExperimentSpec> = {}): OldExperimentSpec => {
  const data = {
    title: 'a',
    ...Object.fromEntries(Array.from({ length: 999 }, (_, i) => [`k${i}`, 0])),
  }
  const locales = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [`en-x-l${i}`, { title: 'z' }]),
  )
  return experiment(name, {
    control: { name: 'Control', id: 1, data },
    variations: [{ name: 'B', id: 2, data }],
    translations: { 'Control-1': locales, 'B-2': locales },
    ...more,
  })
}

/** Which S3 command was sent. */
const kindOf = (command: unknown): string => (command as object).constructor.name

let h: Harness
beforeEach(async () => {
  h = await harness()
  root([])
})
afterEach(async () => {
  vi.restoreAllMocks()
  await h.cleanup()
})

/** Where the old store now is: each one is a new prefix, so nothing of an earlier one is left. */
let from = 0
const oldPrefix = (): string => `old/${from}/`

function root(activeInstances: string[]): void {
  h.fake.seed(
    `${oldPrefix()}index.json`,
    new TextEncoder().encode(JSON.stringify({ activeInstances })),
  )
}

/** Replace the whole old store. */
async function old(instances: Record<string, OldInstanceSpec>): Promise<void> {
  from += 1
  root([])
  for (const [name, spec] of Object.entries(instances)) seedOld(h, oldPrefix(), name, spec)
  await h.write(
    'defaults.json',
    JSON.stringify(Object.fromEntries(Object.keys(instances).map((name) => [name, { title: '' }]))),
  )
}

const imp = (...extra: string[]) =>
  h.run(
    'import',
    ...['--from-bucket', FAKE_BUCKET, '--from-prefix', oldPrefix()],
    ...['--bucket', FAKE_BUCKET, '--prefix', 'new/', '--defaults', 'defaults.json'],
    ...extra,
  )

interface Read {
  blockers: { instance: string; code: string; message: string; action: string }[]
  instances: { oldName: string; newName: string; experiments: Item[] }[]
  summary: { leftOut: { experiment: string; code: string; do: string }[] }
}
interface Item {
  oldKey: string
  newName: string
  status: string
  reason?: { code: string; message: string }
}

const json = async (...extra: string[]) => {
  const outcome = await imp('--json', ...extra)
  return { code: outcome.code, ...(outcome.json() as Read) }
}
const statuses = (read: Read): [string, string][] =>
  (read.instances[0]?.experiments ?? []).map((one) => [one.oldKey, one.reason?.code ?? one.status])
const stored = (name: string) => new TextDecoder().decode(h.fake.stored(`new/${name}.json`))

describe('import: room beside what the target holds', () => {
  const size = 150_000
  const main = big('Main', size, running)

  it('leaves out by name what does not fit beside an earlier import', async () => {
    await old({
      p: {
        active: 'Main-1',
        experiments: [main, big('A', size), big('B', size), big('C', size)],
      },
    })
    const first = await json('--apply')
    expect(first.blockers).toEqual([])
    expect(first.summary.leftOut.map((one) => [one.experiment, one.code])).toEqual([
      ['C-1', 'DOCUMENT_TOO_LARGE'],
    ])
    await old({ p: { active: 'Main-1', experiments: [main, big('B', size), big('C', size)] } })
    const before = stored('p')
    const again = await json('--apply')
    expect(again.blockers).toEqual([])
    expect(statuses(again)).toEqual([
      ['B-1', 'alreadyImported'],
      ['C-1', 'NO_ROOM'],
      ['Main-1', 'alreadyImported'],
    ])
    expect(again.summary.leftOut[0]?.do).toContain('new empty prefix')
    expect(stored('p')).toBe(before)
  }, 30_000)

  it('counts payload values of what the target holds', async () => {
    await old({ p: { experiments: [many('A')] } })
    expect((await json('--apply')).code).toBe(0)
    await old({ p: { experiments: [many('B')] } })
    const again = await json('--apply')
    expect(again.blockers).toEqual([])
    expect(statuses(again)).toEqual([['B-1', 'NO_ROOM']])
  }, 30_000)

  it('does not count the values of what the target has archived', async () => {
    const archived = { archivals: { [String(T.archived)]: null }, archivedAt: T.archived }
    await old({ p: { experiments: [], archived: [many('A', archived)] } })
    expect((await json('--apply')).code).toBe(0)
    await old({ p: { experiments: [many('B')] } })
    expect((await json('--apply')).code).toBe(0)
  }, 30_000)

  it('blocks with an honest way when the live one does not fit beside it', async () => {
    await old({ p: { experiments: [big('A', size), big('B', size), big('C', size)] } })
    expect((await json('--apply')).code).toBe(0)
    await old({ p: { active: 'Main-1', experiments: [main] } })
    const again = await json('--apply')
    expect(again.blockers.map((one) => one.code)).toEqual(['NO_ROOM'])
    expect(again.blockers[0]?.action).toContain('new empty prefix')
  })

  const buildOf = (...experiments: OldExperimentSpec[]) => {
    const files = oldFiles('p', { hashSeed: 0, experiments })
    const read = readOldInstance('p', JSON.parse(files['p/index.json'] as string), undefined)
    return buildDocument({
      instance: 'p',
      defaultValue: { title: '' },
      ownValidate: false,
      experiments: convertInstance(read, new Date(T.archived).toISOString()).experiments,
      existing: undefined,
    })
  }
  const sized = (first: number, second: number): OldExperimentSpec =>
    experiment('B', {
      control: { name: 'Control', id: 1, data: { title: 'x'.repeat(first) } },
      variations: [{ name: 'B', id: 2, data: { title: 'y'.repeat(second) } }],
    })

  it.each([
    ['exactly the limit', 0, 'ready'],
    ['one byte over it', 1, 'DOCUMENT_TOO_LARGE'],
  ])('measures one experiment alone by its old seed: %s', async (_, over, expected) => {
    const small = (await buildOf(sized(1, 1))).bytes as Uint8Array
    const { outcomes, bytes } = await buildOf(
      sized(500_000, MOST_DOCUMENT_BYTES - small.length - 499_998 + over),
    )
    expect([...outcomes.values()].map((o) => (o.status === 'skipped' ? o.code : o.status))).toEqual(
      [expected],
    )
    if (over === 0) expect(bytes).toHaveLength(MOST_DOCUMENT_BYTES)
  })

  it.each([
    ['exactly the limit', 0, ['ready', 'ready']],
    ['one byte over it', 1, ['ready', 'DOCUMENT_TOO_LARGE']],
  ])('measures what will be written: %s', async (_, over, expected) => {
    const build = (first: number, second: number) =>
      buildOf(big('A', 200_000), sized(first, second))
    const small = (await build(1, 1)).bytes as Uint8Array
    const { outcomes, bytes } = await build(
      200_000,
      MOST_DOCUMENT_BYTES - small.length - 199_998 + over,
    )
    const byName = [...outcomes].sort(([a], [b]) => a.localeCompare(b))
    expect(byName.map(([, o]) => (o.status === 'skipped' ? o.code : o.status))).toEqual(expected)
    if (over === 0) expect(bytes).toHaveLength(MOST_DOCUMENT_BYTES)
  })
})

describe('import: a live experiment past the size limits', () => {
  it('is told to shrink itself, not to take others out', async () => {
    await old({ p: { active: 'Test-1', experiments: [overSize('Test', running)] } })
    const [blocker] = (await json()).blockers
    expect(blocker?.action).toContain('fewer locales or smaller payloads in that experiment')
    expect(blocker?.action).not.toContain('nobody is in')
    expect(blocker?.message).not.toContain('counted before')
  })
})

describe('import: an experiment refused for another reason', () => {
  it('takes no room from one that fits', async () => {
    await old({ p: { experiments: [many('A', { splits: [50, 40] }), many('B')] } })
    expect(statuses(await json())).toEqual([
      ['A-1', 'SPLITS_NOT_CARRIED'],
      ['B-1', 'ready'],
    ])
  }, 30_000)
})

describe('import: a name more than one old name can take', () => {
  const live = (name: string): OldInstanceSpec => ({
    active: `${name}-1`,
    experiments: [experiment(name, running)],
  })
  const actions = async () => (await json()).blockers.map((one) => [one.instance, one.action])

  it('an unreadable folder holds its key, whatever its name', async () => {
    await old({ 'my shop': live('Test') })
    h.fake.seed(`${oldPrefix()}My Shop/index.json`, new TextEncoder().encode('{'))
    expect((await json()).instances.map((one) => one.newName)).toContain('my-shop-2')
  })

  it('a colliding instance added: never says to deactivate', async () => {
    await old({ Shop: live('Test') })
    expect((await json('--apply')).code).toBe(0)
    await old({ Shop: live('Test'), shop: live('Next') })
    const [found] = await actions()
    expect(found?.[0]).toBe('shop')
    expect(found?.[1]).not.toContain('deactivate')
    expect(found?.[1]).toContain('new empty prefix')
  })

  it('a colliding instance removed: never says to deactivate', async () => {
    await old({ Shop: live('Test'), shop: live('Next') })
    expect((await json('--apply')).code).toBe(0)
    await old({ Shop: live('Test') })
    const [found] = await actions()
    expect(found?.[1]).not.toContain('deactivate')
  })

  it('a colliding experiment added: never says to deactivate or delete', async () => {
    await old({ paywall: live('X') })
    expect((await json('--apply')).code).toBe(0)
    await old({
      paywall: {
        active: 'X-1',
        experiments: [experiment('X', running), experiment('x', { createdAt: T.activated })],
      },
    })
    const read = await json()
    expect(statuses(read)).toContainEqual(['x-1', 'ANOTHER_EXPERIMENT_LIVE'])
    for (const one of read.blockers) {
      expect(one.action).not.toContain('deactivate')
      expect(one.action).not.toContain('delete')
    }
  })

  const paywall = (active: string, ...names: string[]): Record<string, OldInstanceSpec> => ({
    paywall: {
      active: `${active}-1`,
      experiments: names.map((name) => experiment(name, name === active ? running : {})),
    },
  })

  it.each([
    [
      'removed: the live one was imported under a suffix',
      paywall('X', 'X', 'x'),
      paywall('X', 'X'),
    ],
    ['beside another live one now', paywall('X', 'X'), paywall('Y', 'X', 'x', 'Y')],
  ])('a colliding experiment %s: never says to deactivate', async (_, first, later) => {
    await old(first)
    expect((await json('--apply')).code).toBe(0)
    await old(later)
    const { blockers } = await json()
    expect(blockers.map((one) => one.code)).toContain('ANOTHER_EXPERIMENT_LIVE')
    for (const one of blockers) expect(one.action).not.toContain('deactivate')
  })

  it('a colliding experiment that is not live: never says to delete', async () => {
    await old({ paywall: { experiments: [experiment('X')] } })
    expect((await json('--apply')).code).toBe(0)
    await old({ paywall: { experiments: [experiment('X'), experiment('x')] } })
    const read = await json()
    expect(read.summary.leftOut.map((one) => one.code)).toContain('NAME_SHARED')
    expect(JSON.stringify(read)).not.toContain('delete')
  })

  it('another experiment under a name its namesake left: never says to delete', async () => {
    const two = experiment('Test', { id: 2, createdAt: T.activated })
    await old({ paywall: { experiments: [experiment('Test'), two] } })
    expect((await json('--apply')).code).toBe(0)
    await old({ paywall: { experiments: [two] } })
    const read = await json()
    expect(statuses(read)).toEqual([['Test-2', 'EXPERIMENT_EXISTS']])
    expect(JSON.stringify(read)).not.toContain('delete')
  })

  it('two instances sharing a name: an experiment there is not to be deleted', async () => {
    await old({ Shop: { experiments: [experiment('X')] } })
    expect((await json('--apply')).code).toBe(0)
    await old({
      Shop: { experiments: [experiment('X')] },
      shop: { experiments: [experiment('X', { splits: [1, 99] })] },
    })
    const read = await json()
    expect(JSON.stringify(read)).toContain('NAME_SHARED')
    expect(JSON.stringify(read)).not.toContain('delete')
  })
})

describe('import: a new name equal to one the import made with a suffix', () => {
  const live = (name: string): OldInstanceSpec => ({
    active: `${name}-1`,
    experiments: [experiment(name, running)],
  })

  it('an instance: never says to deactivate what is there', async () => {
    await old({ Shop: live('Test'), 'shop!': live('Other') })
    expect((await json('--apply')).code).toBe(0)
    await old({ Shop: live('Test'), 'shop!': live('Other'), 'shop-2': live('Next') })
    const { blockers } = await json()
    expect(blockers.map((one) => one.instance)).toContain('shop-2')
    for (const one of blockers) expect(one.action).not.toContain('deactivate')
  })

  it('an experiment: never says to delete what is there', async () => {
    await old({ p: { experiments: [experiment('Test'), experiment('test!')] } })
    expect((await json('--apply')).code).toBe(0)
    const added = experiment('test-2', { splits: [1, 99] })
    await old({ p: { experiments: [experiment('Test'), experiment('test!'), added] } })
    const read = await json()
    expect(statuses(read)).toContainEqual(['test-2-1', 'NAME_SHARED'])
    expect(JSON.stringify(read)).not.toContain('delete')
  })

  it('a live experiment whose name was cut for the suffix: never says to deactivate', async () => {
    const long = 'x'.repeat(64)
    const upper = experiment(long.toUpperCase(), running)
    await old({ p: { active: `${upper.name}-1`, experiments: [upper, experiment(long)] } })
    expect((await json('--apply')).code).toBe(0)
    await old({ p: { active: `${upper.name}-1`, experiments: [upper] } })
    const { blockers } = await json()
    expect(blockers.map((one) => one.code)).toContain('ANOTHER_EXPERIMENT_LIVE')
    for (const one of blockers) expect(one.action).not.toContain('deactivate')
  })

  it('two ordinary names, one ending in a number: still says to deactivate', async () => {
    await old({ shop: live('test'), 'shop-2': live('test') })
    expect((await json('--apply')).code).toBe(0)
    await old({ shop: live('test'), 'shop-2': live('next') })
    const { blockers } = await json()
    expect(blockers.map((one) => one.instance)).toEqual(['shop-2'])
    expect(blockers[0]?.action).toContain('openchameleon deactivate shop-2 test')
  })
})

describe('import: the check after writing cannot be made', () => {
  it('still prints the report, writes the map and exits non-zero', async () => {
    await old({ p: { active: 'Test-1', experiments: [experiment('Test', running)] } })
    await h.write('ids.txt', 'one\ntwo\n')
    const send = h.fake.client.send.bind(h.fake.client) as (command: unknown) => Promise<unknown>
    let written = false
    vi.spyOn(h.fake.client, 'send').mockImplementation(((command: unknown) => {
      if (kindOf(command) === 'PutObjectCommand') written = true
      else if (written && kindOf(command) === 'GetObjectCommand') {
        return Promise.reject(
          Object.assign(new Error('no'), {
            name: 'AccessDenied',
            $metadata: { httpStatusCode: 403 },
          }),
        )
      }
      return send(command)
    }) as typeof h.fake.client.send)
    const outcome = await imp('--apply', '--check-ids', 'ids.txt', '--map', 'map')
    expect(outcome.code, outcome.stderr).toBe(4)
    expect(outcome.stdout).toContain('the check after writing could not be made')
    expect(outcome.stdout).toContain('STORE_ACCESS_DENIED')
    expect(outcome.stdout).not.toContain('check: passed')
    expect(outcome.stdout).toContain('written: 1 experiment')
    await expect(imp('--map', 'map')).resolves.toMatchObject({ code: 64 })
  })
})

describe('import: listed as live, with nothing live', () => {
  it('names the instance in the summary and exits as before', async () => {
    await old({ quiet: { experiments: [experiment('Test')] } })
    root(['quiet'])
    const outcome = await imp()
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toMatch(/names no live experiment[^\n]*\n {2}'quiet'/)
  })
})

describe('import: the old store changes while it is read', () => {
  const tests = [experiment('Test', running), experiment('Next', running)]

  it.each([
    ['stops the live one', 'Test-1', undefined],
    ['starts one', undefined, 'Test-1'],
    ['replaces the live one', 'Test-1', 'Next-1'],
  ])('writes nothing when an edit %s', async (_, before, after) => {
    const spec = (active: string | undefined): OldInstanceSpec => ({
      ...(active === undefined ? {} : { active }),
      experiments: tests,
    })
    await old({ p: spec(before) })
    const send = h.fake.client.send.bind(h.fake.client) as (command: unknown) => Promise<unknown>
    let reads = 0
    vi.spyOn(h.fake.client, 'send').mockImplementation(((command: unknown) => {
      if (
        kindOf(command) === 'GetObjectCommand' &&
        (command as { input: { Key: string } }).input.Key === `${oldPrefix()}p/index.json`
      ) {
        reads += 1
        if (reads === 2) {
          const text = oldFiles('p', spec(after))['p/index.json'] as string
          h.fake.seed(`${oldPrefix()}p/index.json`, new TextEncoder().encode(text))
        }
      }
      return send(command)
    }) as typeof h.fake.client.send)
    const read = await json('--apply')
    expect(read.blockers.map((one) => [one.code, one.message])).toEqual([
      ['OLD_STORE_CHANGED', 'the old store changed while it was read: freeze edits and run again'],
    ])
    expect(read.blockers[0]?.action).not.toContain('--skip')
    expect(h.fake.stored('new/p.json')).toBeUndefined()
  })
})

describe('import: an archive that belongs to another instance', () => {
  it('is refused as its index would be', async () => {
    await old({ p: { experiments: [experiment('Test')], archived: [experiment('Old')] } })
    const text = new TextDecoder().decode(h.fake.stored(`${oldPrefix()}p/archive.json`))
    const other = text.replace('"instanceName":"p"', '"instanceName":"P"')
    h.fake.seed(`${oldPrefix()}p/archive.json`, new TextEncoder().encode(other))
    const read = await json()
    expect(read.blockers.map((one) => one.code)).toEqual(['ARCHIVE_UNREADABLE'])
    expect(read.blockers[0]?.message).toContain('belongs to another instance')
  })
})

describe('import: a --custom-validate value printed with a replacement', () => {
  it('says to take it from --json', async () => {
    const name = 'p\u200bq'
    await old({
      [name]: {
        experiments: [
          experiment('Test', { control: { name: 'Control', id: 1, data: { other: 1 } } }),
        ],
      },
    })
    const outcome = await imp()
    expect(outcome.stdout).toContain('take the --custom-validate value from --json')
    expect(outcome.stdout).toMatch(/\n {2}--custom-validate 'p\?q'[^\n]*from --json/)
  })
})
