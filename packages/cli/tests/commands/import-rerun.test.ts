/** Running the import again, and what an operator is told: a run never changes what the target holds. */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld, type OldExperimentSpec, type OldInstanceSpec } from '../helpers/old-bucket.js'
import { arm } from '../helpers/seed.js'

const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }

const experiment = (name: string, more: Partial<OldExperimentSpec> = {}): OldExperimentSpec => ({
  name,
  id: 1,
  control: { name: 'Control', id: 1, data: { title: 'a' } },
  variations: [{ name: 'B', id: 2, data: { title: 'b' } }],
  splits: [50, 50],
  ...more,
})

const live = (name: string): OldInstanceSpec => ({
  active: `${name}-1`,
  experiments: [experiment(name, running)],
})

const DEFAULTS = { paywall: { title: '' }, search: { title: '' } }

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.write('defaults.json', JSON.stringify(DEFAULTS))
})
afterEach(() => h.cleanup())

const imp = (...extra: string[]) =>
  h.run(
    'import',
    ...['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/'],
    ...['--bucket', FAKE_BUCKET, '--prefix', 'new/', '--defaults', 'defaults.json'],
    ...extra,
  )
const puts = () => h.fake.calls.filter((call) => call.command === 'PutObject')

interface Entry {
  instance: string
  experiment: string | null
  code: string
  do: string
}
interface Summed {
  summary: {
    written: number
    blocked: Entry[]
    leftOut: Entry[]
    customValidate: string[]
  }
  blockers: { instance: string; code: string; message: string; action: string }[]
  check?: { differs: boolean; notCompared: { blocked: number; leftOut: number } }
}

/** The old bucket again, from the start, with this content. */
function reseed(instances: Record<string, OldInstanceSpec>): void {
  h.fake.seed(
    'old/index.json',
    new TextEncoder().encode(JSON.stringify({ activeInstances: [], instancesMap: {} })),
  )
  for (const [name, spec] of Object.entries(instances)) seedOld(h, 'old/', name, spec)
}

describe('import again: what changed is noticed', () => {
  it.each<[string, OldInstanceSpec, string]>([
    ['was stopped', { experiments: [experiment('Test', running)] }, 'no experiment'],
    ['was replaced', live('Next'), "'next'"],
  ])('blocks when a live experiment %s in the old library', async (_, changed, serves) => {
    seedOld(h, 'old/', 'paywall', live('Test'))
    expect((await imp('--apply')).code).toBe(0)
    reseed({ paywall: changed })
    const before = puts().length
    const stored = h.fake.stored('new/paywall.json')
    for (const flags of [[], ['--apply']]) {
      const outcome = await imp(...flags, '--json')
      expect(outcome.code, outcome.stdout).toBe(1)
      const { blockers } = outcome.json() as Summed
      expect(blockers.map((one) => one.code)).toEqual(['ANOTHER_EXPERIMENT_LIVE'])
      expect(blockers[0]?.message).toContain("has 'test' live")
      expect(blockers[0]?.message).toContain(`serves ${serves}`)
      expect(blockers[0]?.action).toContain('openchameleon deactivate paywall test')
      expect(blockers[0]?.action).toContain('new empty prefix')
    }
    expect(puts()).toHaveLength(before)
    expect(h.fake.stored('new/paywall.json')).toEqual(stored)
  })

  it('blocks an experiment made live in the new store where the old one serves none, default or not', async () => {
    seedOld(h, 'old/', 'quiet', { experiments: [experiment('Test')] })
    const handle = await h.manage('quiet', 'new/')
    await handle.createExperiment(
      { name: 'mine' },
      arm('a', { title: 'a' }),
      [arm('b', { title: 'b' })],
      [50, 50],
    )
    await handle.activateExperiment({ name: 'mine' })
    const outcome = await imp('--json')
    expect(outcome.code).toBe(1)
    expect((outcome.json() as Summed).blockers.map((one) => one.code)).toEqual([
      'ANOTHER_EXPERIMENT_LIVE',
    ])
  })

  it('says how to go on when the target has a different experiment of the same name', async () => {
    seedOld(h, 'old/', 'paywall', live('Test'))
    await imp('--apply')
    reseed({ paywall: { active: 'Test-1', experiments: [experiment('Test', running)] } })
    const index = JSON.parse(new TextDecoder().decode(h.fake.stored('old/paywall/index.json'))) as {
      experiments: Record<string, { control: { data: unknown } }>
    }
    ;(index.experiments['Test-1'] as { control: { data: unknown } }).control.data = { title: 'z' }
    h.fake.seed('old/paywall/index.json', new TextEncoder().encode(JSON.stringify(index)))
    const outcome = await imp('--apply', '--json')
    expect(outcome.code).toBe(1)
    expect((outcome.json() as Summed).blockers[0]?.message).toBe(
      "the target already has a different experiment 'test'. If the old one changed after your first import, import into a new empty prefix. To replace it in place: deactivate, archive and delete it, then run again (a live one stops serving meanwhile)",
    )
  })
})

/** An instance with a live experiment and a stopped one whose table left users out. */
const mixed: OldInstanceSpec = {
  active: 'Test-1',
  experiments: [experiment('Test', running), experiment('Short', { splits: [50, 40] })],
}

describe('import: one exit rule, and a dry run that predicts the run', () => {
  interface Scenario {
    readonly instances: Record<string, OldInstanceSpec>
    readonly flags: readonly string[]
    readonly code: number
  }
  it.each<[string, Scenario]>([
    ['everything is carried', { instances: { paywall: live('Test') }, flags: [], code: 0 }],
    ['an experiment is left out unasked', { instances: { paywall: mixed }, flags: [], code: 1 }],
    [
      'the experiment is left out on purpose',
      { instances: { paywall: mixed }, flags: ['--skip', 'paywall/Short-1'], code: 0 },
    ],
    [
      'a live experiment blocks',
      {
        instances: {
          paywall: { active: 'Short-1', experiments: [experiment('Short', { splits: [50, 40] })] },
          search: live('Test'),
        },
        flags: [],
        code: 1,
      },
    ],
  ])('when %s', async (_, { instances, flags, code }) => {
    reseed(instances)
    const dry = await imp(...flags, '--json')
    const real = await imp(...flags, '--apply', '--json')
    expect([dry.code, real.code], dry.stdout).toEqual([code, code])
    const lists = ({ summary }: Summed) => [summary.blocked, summary.leftOut]
    expect(lists(dry.json() as Summed)).toEqual(lists(real.json() as Summed))
    const writes = (real.json() as Summed).summary.written
    expect((dry.json() as Summed).summary.written).toBe(writes)
  })

  it('takes --skip for one experiment, split at the first slash, and writes the rest', async () => {
    reseed({ paywall: mixed })
    const outcome = await imp('--apply', '--skip', 'paywall/Short-1')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain("experiment 'Short-1' -> 'short' (renamed) (draft): leftOut")
    expect(new TextDecoder().decode(h.fake.stored('new/paywall.json'))).not.toContain('short')
    const unknown = await imp('--skip', 'paywall/Nope-9', '--skip', 'nowhere/x')
    expect(unknown.stdout).toContain("an experiment the old store does not have: 'paywall/Nope-9'")
    expect(unknown.stdout).toContain("an instance the old store does not have: 'nowhere/x'")
  })

  it('leaves a live experiment out on purpose, counted as left out', async () => {
    reseed({ paywall: live('Test') })
    const outcome = await imp('--apply', '--skip', 'paywall/Test-1')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain('1 live in the old store, 0 proven, 1 left out')
    expect(puts()).toEqual([])
  })
})

describe('import: the summary an operator acts on', () => {
  it('ends with what to do, each with the flag to paste, and every --custom-validate at once', async () => {
    const odd = (active: boolean): OldInstanceSpec => ({
      ...(active ? { active: 'Test-1' } : {}),
      experiments: [
        experiment('Test', {
          ...(active ? running : {}),
          control: { name: 'Control', id: 1, data: { other: 1 } },
        }),
      ],
    })
    reseed({ paywall: odd(true), search: odd(false), "Bob's": mixed })
    await h.write('defaults.json', JSON.stringify({ ...DEFAULTS, "Bob's": { title: '' } }))
    const outcome = await imp('--json')
    const { summary } = outcome.json() as Summed
    expect(summary.customValidate).toEqual(['paywall', 'search'])
    expect(summary.blocked.map((one) => one.do)).toEqual([
      expect.stringContaining("--custom-validate 'paywall'"),
    ])
    expect(summary.leftOut.map((one) => one.do)).toEqual([
      expect.stringContaining("--skip 'Bob'\\''s/Short-1'"),
      expect.stringContaining("--skip 'search/Test-1'"),
    ])
    const text = (await imp()).stdout
    const end = text.slice(text.indexOf('\nSUMMARY'))
    expect(end).toContain('written: nothing')
    expect(end).toContain("--custom-validate 'paywall' --custom-validate 'search'")
    expect(end).toContain("--skip 'search/Test-1'")
    expect(end).not.toContain("experiment 'Test-1' ->")
    expect(text.indexOf("instance 'paywall'")).toBeLessThan(text.indexOf('\nSUMMARY'))
  })
})

describe('import: --check-ids says what it did not compare', () => {
  it('never says passed while a live experiment was blocked or left out', async () => {
    reseed({
      paywall: {
        active: 'Short-1',
        experiments: [experiment('Short', { ...running, splits: [50, 40] })],
      },
      search: live('Test'),
    })
    await h.write('ids.txt', 'a\nb\n')
    const outcome = await imp('--check-ids', 'ids.txt')
    expect(outcome.stdout).toContain(
      'check: 1 live experiment not compared (blocked above); 1 compared, 0 differ',
    )
    expect(outcome.stdout).not.toContain('check: passed')
    expect(outcome.stdout).not.toContain('check: FAILED')
    const skipped = await imp('--check-ids', 'ids.txt', '--skip', 'paywall', '--json')
    expect((skipped.json() as Summed).check?.notCompared).toEqual({ blocked: 0, leftOut: 1 })
    expect((await imp('--check-ids', 'ids.txt', '--skip', 'paywall')).stdout).toContain(
      'check: 1 live experiment not compared (left out with --skip); 1 compared, 0 differ',
    )
  })
})

describe('import: messages', () => {
  it('reports a missing instance with both reasons it can have', async () => {
    reseed({ search: live('Test') })
    h.fake.seed(
      'old/index.json',
      new TextEncoder().encode(JSON.stringify({ activeInstances: ['gone', 'search'] })),
    )
    const outcome = await imp('--json')
    const action = (outcome.json() as Summed).blockers[0]?.action
    expect(action).toContain('no longer uses')
    expect(action).toContain('copy is incomplete')
    expect(action).toContain("--skip 'gone'")
  })

  it('gives a name-id filed in both files its own code', async () => {
    reseed({
      paywall: { experiments: [experiment('Test')], archived: [experiment('Test')] },
    })
    const outcome = await imp('--json')
    expect(outcome.code).toBe(1)
    expect((outcome.json() as Summed).summary.leftOut.map((one) => one.code)).toEqual([
      'DUPLICATE_RECORD',
    ])
  })
})

describe('import: the map is never left half made', () => {
  const files = async () => (await readdir(h.dir)).filter((name) => name.startsWith('m.'))

  it('has no file while the run is going, and leaves none when it fails', async () => {
    seedOld(h, 'old/', 'paywall', live('Test'))
    const seen: string[][] = []
    const send = h.fake.client.send.bind(h.fake.client)
    h.fake.client.send = (async (...args: Parameters<typeof send>) => {
      seen.push(await files())
      return send(...args)
    }) as typeof send
    await imp('--apply', '--map', 'm')
    expect(seen.flat()).toEqual([])
    expect(await files()).toEqual(['m.csv', 'm.json'])
    expect((await readdir(h.dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(await readFile(join(h.dir, 'm.json'), 'utf8')).toContain('"paywall"')
  })
})
