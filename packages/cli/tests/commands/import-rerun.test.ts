/** Running the import again, and what an operator is told: a run never changes what the target holds. */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Files from 'node:fs/promises'
import { storageFailure, type IStorageAdapter } from 'openchameleon/adapter-kit'
import { actionOf, leftOutAction } from '@/import/advice.js'
import { exitCodeOf } from '@/import/outcome.js'
import { createStorage } from '@/storage.js'
import { wordingFor } from '@/import/wording.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld, type OldExperimentSpec, type OldInstanceSpec } from '../helpers/old-bucket.js'
import { arm } from '../helpers/seed.js'

/** A disk without hard links, when `noLinks` is set. */
const disk = vi.hoisted(() => ({ noLinks: false }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof Files>()
  return {
    ...real,
    link: (from: string, to: string) =>
      disk.noLinks ? Promise.reject(new Error('EPERM')) : real.link(from, to),
  }
})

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
afterEach(async () => {
  disk.noLinks = false
  await h.cleanup()
})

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
      "the target already has a different experiment 'test': the old one or the new one changed after your first import. Import into a new empty prefix, or replace it in place: deactivate, archive and delete it, then run again (it stops serving meanwhile)",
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

/** Change the live record of an instance as the old bucket stores it. */
function damage(instance: string, key: string, field: string): void {
  const path = `old/${instance}/index.json`
  const index = JSON.parse(new TextDecoder().decode(h.fake.stored(path))) as {
    experiments: Record<string, Record<string, unknown>>
  }
  delete index.experiments[key]?.[field]
  h.fake.seed(path, new TextEncoder().encode(JSON.stringify(index)))
}

const stored = (instance: string): string =>
  new TextDecoder().decode(h.fake.stored(`new/${instance}.json`))

const twice: OldInstanceSpec = { ...live('Test'), archived: [experiment('Test')] }

describe('import: a name-id filed in both files', () => {
  it('leaves out only the archived copy with --skip, and imports the live one', async () => {
    reseed({ paywall: twice })
    const before = (await imp('--json')).json() as Summed
    expect(before.summary.leftOut.map((one) => [one.code, one.do])).toEqual([
      ['DUPLICATE_RECORD', expect.stringContaining("--skip 'paywall/Test-1'")],
    ])
    // The same flag means the live record once the archived copy is gone.
    expect(before.summary.leftOut[0]?.do).toContain('the same flag then means the live record')
    const outcome = await imp('--apply', '--skip', 'paywall/Test-1')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain('the archived copy is what is lost')
    expect(outcome.stdout).toContain('1 in the old store, 1 proven, 0 blocked, 0 left out')
    expect(stored('paywall')).toContain('"activate"')
  })

  it('leaves out the live one only with its instance', async () => {
    reseed({ paywall: twice })
    const outcome = await imp('--apply', '--skip', 'paywall')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain("'paywall' 'Test-1'")
    expect(puts()).toEqual([])
  })

  it('keeps blocking a live record that cannot be read, though its copy is left out', async () => {
    reseed({ paywall: twice })
    damage('paywall', 'Test-1', 'control')
    const outcome = await imp('--skip', 'paywall/Test-1', '--json')
    expect(outcome.code).toBe(1)
    expect((outcome.json() as Summed).blockers.map((one) => one.code)).toEqual([
      'EXPERIMENT_UNREADABLE',
    ])
  })

  it('does not block for an unreadable copy of a readable live record', async () => {
    reseed({ paywall: twice })
    const path = 'old/paywall/archive.json'
    h.fake.seed(path, new TextEncoder().encode('{"experiments":{"Test-1":{}}}'))
    const outcome = await imp('--json')
    expect((outcome.json() as Summed).blockers).toEqual([])
  })

  it('offers no --skip for the index.json record of a pair: no flag names just that one', async () => {
    const short = experiment('Short', { splits: [50, 40] })
    reseed({ paywall: { experiments: [short], archived: [short] } })
    const { summary } = (await imp('--json')).json() as Summed
    expect(summary.leftOut.map((one) => [one.code, one.do])).toEqual([
      [
        'SPLITS_NOT_CARRIED',
        'it cannot be carried: create it again by hand if you still want it; no --skip names just this record, so edit it in a copy of the old bucket and import that with --from-dir',
      ],
      ['DUPLICATE_RECORD', expect.stringContaining("--skip 'paywall/Short-1'")],
    ])
  })
})

describe('import: --skip and --custom-validate', () => {
  it.each(['control', 'id'])(
    'takes an unreadable live record (no %s) by name, and says who gets the default',
    async (field) => {
      reseed({ paywall: live('Test'), search: live('Test') })
      damage('paywall', 'Test-1', field)
      const outcome = await imp('--apply', '--skip', 'paywall/Test-1')
      expect(outcome.code, outcome.stdout).toBe(0)
      expect(outcome.stdout).toContain('2 in the old store, 1 proven, 0 blocked, 1 left out')
      expect(outcome.stdout).toContain('their users will get the default')
      expect(outcome.stdout).toContain("\n  'paywall' 'Test-1'\n")
    },
  )

  it('takes the longest instance name the old store has, when a name holds a slash', async () => {
    await h.write('defaults.json', JSON.stringify({ team: { title: '' } }))
    reseed({ team: live('Test'), 'team/paywall': live('Test') })
    const outcome = await imp('--apply', '--skip', 'team/paywall/Test-1')
    expect(outcome.stdout).toContain("\n  'team/paywall' 'Test-1'\n")
    expect(outcome.stdout).toContain('2 in the old store, 1 proven')
  })

  it('leaves out every record of a skipped instance, unreadable and duplicate ones too', async () => {
    reseed({
      paywall: {
        experiments: [experiment('Test'), experiment('Odd')],
        archived: [experiment('Test')],
      },
    })
    damage('paywall', 'Odd-1', 'control')
    const outcome = await imp('--apply', '--skip', 'paywall', '--json')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect((outcome.json() as Summed).summary.leftOut).toEqual([])
  })

  it.each([
    ['--skip', 'nowhere'],
    ['--skip', 'nowhere/x'],
    ['--skip', 'paywall/Nope-9'],
    ['--custom-validate', 'Paywal'],
  ])('refuses %s %s, which names nothing, before anything is written', async (flag, value) => {
    reseed({ paywall: live('Test') })
    const outcome = await imp('--apply', '--map', 'm', flag, value)
    expect(outcome.code, outcome.stdout).toBe(64)
    expect(outcome.stderr).toContain(`'${value}'`)
    expect(puts()).toEqual([])
    expect((await readdir(h.dir)).filter((name) => name.startsWith('m.'))).toEqual([])
  })
})

describe('import: what a rerun says', () => {
  const header = 'these live experiments cannot be carried'

  it.each<[string, OldInstanceSpec, string]>([
    [
      'was stopped',
      { experiments: [experiment('Test', running)] },
      '0 in the old store, 0 proven, 0 blocked',
    ],
    ['was replaced', live('Next'), '1 in the old store, 0 proven, 1 blocked'],
  ])(
    'counts live experiments when one %s, and names the new store apart',
    async (_, changed, counts) => {
      seedOld(h, 'old/', 'paywall', live('Test'))
      await imp('--apply')
      reseed({ paywall: changed })
      const outcome = await imp()
      expect(outcome.stdout).toContain(`live experiments: ${counts}, 0 left out with --skip`)
      expect(outcome.stdout).toContain('live only in the new store: 1')
      expect(outcome.stdout).not.toContain(header)
      // The experiment that is live in the new store is served, and the blocker says what to do.
      expect(outcome.stdout).not.toContain('nothing serves them')
      expect(outcome.stdout).not.toContain('delete that experiment')
      expect(outcome.stdout).not.toContain('archive and delete')
    },
  )

  it.each([
    ['stopped', ['deactivateExperiment'] as const, false],
    ['stopped and started again', ['deactivateExperiment', 'activateExperiment'] as const, true],
  ])(
    'says to deactivate only what is live, for one %s in the new store',
    async (_, calls, serving) => {
      seedOld(h, 'old/', 'paywall', live('Test'))
      await imp('--apply')
      const handle = await h.manage('paywall', 'new/')
      for (const call of calls) await handle[call]({ name: 'test' })
      const { blockers } = (await imp('--json')).json() as Summed
      expect(blockers.map((one) => one.code)).toEqual(['EXPERIMENT_EXISTS'])
      expect(blockers[0]?.message).toContain('changed after your first import')
      expect(blockers[0]?.message.includes('deactivate')).toBe(serving)
      expect(blockers[0]?.action).not.toContain('deactivate')
    },
  )

  it('advises leaving out what nobody is in when the document is too large', async () => {
    const big = { title: 'x'.repeat(200_000) }
    const heavy = (name: string) =>
      experiment(name, {
        control: { name: 'Control', id: 1, data: big },
        variations: [{ name: 'B', id: 2, data: big }],
      })
    reseed({ paywall: { experiments: [heavy('One'), heavy('Two'), heavy('Three')] } })
    const outcome = await imp()
    expect(outcome.stdout).toContain('DOCUMENT_TOO_LARGE')
    expect(outcome.stdout).toContain('nobody is in')
    expect(outcome.stdout).not.toContain('maxDocumentBytes')
  })
})

const target = () =>
  createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })

const run = (storage: IStorageAdapter, ...extra: string[]) =>
  h.runWith(
    storage,
    'import',
    ...['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/'],
    ...['--bucket', FAKE_BUCKET, '--prefix', 'new/', '--defaults', 'defaults.json', '--apply'],
    ...extra,
  )

/** The real target with another `write`. */
const writing = (write: IStorageAdapter['write']): IStorageAdapter => {
  const real = target()
  return {
    capabilities: real.capabilities,
    read: (key, options) => real.read(key, options),
    list: (prefix, options) => real.list(prefix, options),
    write,
  }
}

describe('import: a write that does not go through', () => {
  it('writes nothing after a conflict when the new plan is blocked', async () => {
    seedOld(h, 'old/', 'paywall', {
      active: 'Test-1',
      experiments: [experiment('Test', running), experiment('Draft')],
    })
    const real = target()
    let writes = 0
    const outcome = await run(
      writing(async (key, bytes, ifMatch) => {
        writes += 1
        if (writes === 1) {
          const other = await h.manage('paywall', 'new/')
          await other.createExperiment(
            { name: 'mine' },
            arm('a', { title: 'a' }),
            [arm('b', { title: 'b' })],
            [50, 50],
          )
          await other.activateExperiment({ name: 'mine' })
        }
        return real.write(key, bytes, ifMatch)
      }),
    )
    expect(outcome.code, outcome.stdout).toBe(2)
    expect(writes).toBe(1)
  })

  it.each([
    ['tooLarge', 1, 'DOCUMENT_TOO_LARGE'],
    ['failed', 4, 'STORAGE_FAILED'],
    ['thrown', 4, 'STORAGE_FAILED'],
  ] as const)('ends a %s write with exit %i', async (kind, code, reason) => {
    seedOld(h, 'old/', 'paywall', live('Test'))
    let writes = 0
    const outcome = await run(
      writing(() => {
        writes += 1
        return kind === 'thrown'
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(storageFailure(kind))
      }),
    )
    expect(outcome.code, outcome.stdout).toBe(code)
    expect(outcome.stdout).toContain(reason)
    expect(writes).toBe(1)
  })

  it('checks your ids against the bytes the store holds, not the ones it was sent', async () => {
    seedOld(h, 'old/', 'paywall', live('Test'))
    await h.write('ids.txt', Array.from({ length: 50 }, (_, i) => `id-${i}`).join('\n'))
    const real = target()
    const outcome = await run(
      writing((key, bytes, ifMatch) => {
        const text = new TextDecoder().decode(bytes).replace('"seed":17', '"seed":18')
        return real.write(key, new TextEncoder().encode(text), ifMatch)
      }),
      '--check-ids',
      'ids.txt',
    )
    expect(outcome.code, outcome.stdout).toBe(1)
    expect(outcome.stdout).toContain('check: FAILED')
  })
})

describe('import: the exit rule and the advice', () => {
  it.each(['notAttempted', 'failed', 'skipped'] as const)(
    'exits 1 for an instance that is %s, whatever else is fine',
    (status) => {
      const instance = {
        oldName: 'a',
        newName: 'a',
        renamed: false,
        status,
        action: null,
        warnings: [],
        experiments: [],
      }
      expect(exitCodeOf({ instances: [instance], blockers: [] }, undefined)).toBe(1)
    },
  )

  it('calls a failed proof a bug, and does not tell anyone to restart what nobody is in', () => {
    const facts = {
      names: { folders: new Set(['a']), instances: [], paths: new Map(), unchecked: [] },
      served: new Map(),
      theirs: new Map(),
      documents: new Map(),
      words: wordingFor(false),
    }
    for (const code of ['ASSIGNMENT_DIFFERS', 'LIVE_NOT_PROVEN']) {
      expect(actionOf(code, 'a', facts)).toContain('This is a bug in the import')
    }
    for (const code of ['ASSIGNMENT_DIFFERS', 'LIVE_NOT_PROVEN', 'PAYLOAD_DIFFERS']) {
      expect(actionOf(code, 'a', facts)).toMatch(/^if the old store was edited during this run/)
    }
    for (const code of ['SEED_NOT_CARRIED', 'SPLITS_NOT_CARRIED']) {
      expect(leftOutAction(code, 'a', undefined, facts)).toContain('create it again by hand')
      expect(leftOutAction(code, 'a', undefined, facts)).not.toContain('stop the experiment')
    }
  })
})

describe('import: the map', () => {
  const files = async () => (await readdir(h.dir)).filter((name) => name.startsWith('m.'))

  /** Make `name` appear while the run is going, after the map was reserved. */
  function appears(name: string): void {
    const send = h.fake.client.send.bind(h.fake.client)
    h.fake.client.send = (async (...args: Parameters<typeof send>) => {
      await h.write(name, 'mine')
      return send(...args)
    }) as typeof send
  }

  it.each([false, true])('leaves no half pair (no hard links: %s)', async (noLinks) => {
    disk.noLinks = noLinks
    seedOld(h, 'old/', 'paywall', live('Test'))
    appears('m.csv')
    const outcome = await imp('--apply', '--map', 'm')
    expect(outcome.code).toBe(1)
    expect(await files()).toEqual(['m.csv'])
    expect(await readFile(join(h.dir, 'm.csv'), 'utf8')).toBe('mine')
    expect(outcome.stdout).toContain('the map may be partly written: run the same command again')
    expect(outcome.stdout).toContain('\nexit: 1')
  })

  it('gives the report the exit code the process ends with', async () => {
    seedOld(h, 'old/', 'paywall', live('Test'))
    appears('m.json')
    const outcome = await imp('--apply', '--map', 'm', '--json')
    expect([
      outcome.code,
      (outcome.json() as { summary: { exitCode: number } }).summary.exitCode,
    ]).toEqual([1, 1])
  })

  it('writes both files where the disk has no hard links', async () => {
    disk.noLinks = true
    seedOld(h, 'old/', 'paywall', live('Test'))
    expect((await imp('--apply', '--map', 'm')).code).toBe(0)
    expect(await files()).toEqual(['m.csv', 'm.json'])
    expect((await readdir(h.dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})
