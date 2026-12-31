/**
 * Following the printed advice never loses a live experiment quietly: over random old stores, every
 * `do:` line that offers a `--skip` is followed and the import applied. A live experiment the dry run
 * had proven is then in the new store, or every line that offered the flag that left it out said so.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import {
  T,
  overSize,
  seedOld,
  type OldExperimentSpec,
  type OldInstanceSpec,
} from '../helpers/old-bucket.js'

// One fixed seed so every run, and every machine, explores the same stores.
const FC = { seed: 20261227, numRuns: 60 }

const INSTANCES = ['a', 'a/b', 'web', 'web/x-1', 'Shop', 'shop'] as const
const EXPERIMENTS = ['x', 'b/x', 'X', 'x y'] as const

type Kind = 'good' | 'badSplits' | 'badPayload' | 'unreadable' | 'tooLarge'

interface Filed {
  readonly name: (typeof EXPERIMENTS)[number]
  /** Where the name-id is filed, and what each record is like. */
  readonly index?: Kind
  readonly archive?: Kind
}

interface Spec {
  readonly name: (typeof INSTANCES)[number]
  readonly experiments: readonly Filed[]
  /** Which index record is live, counted around the ones there are; none when `undefined`. */
  readonly live: number | undefined
  readonly defaulted: boolean
  /** The instance's `archive.json` cannot be read at all. */
  readonly torn: boolean
}

const kind = fc.oneof(
  { weight: 5, arbitrary: fc.constant<Kind>('good') },
  {
    weight: 1,
    arbitrary: fc.constantFrom<Kind>('badSplits', 'badPayload', 'unreadable', 'tooLarge'),
  },
)
const filed: fc.Arbitrary<Filed> = fc
  .record({
    name: fc.constantFrom(...EXPERIMENTS),
    where: fc.constantFrom('index', 'archive', 'both'),
    index: kind,
    archive: kind,
  })
  .map(({ name, where, index, archive }) => ({
    name,
    ...(where === 'archive' ? {} : { index }),
    ...(where === 'index' ? {} : { archive }),
  }))
const store: fc.Arbitrary<readonly Spec[]> = fc.uniqueArray(
  fc.record({
    name: fc.constantFrom(...INSTANCES),
    experiments: fc.uniqueArray(filed, { minLength: 1, maxLength: 3, selector: (one) => one.name }),
    live: fc.option(fc.nat(2), { nil: undefined, freq: 5 }),
    defaulted: fc.integer({ min: 0, max: 9 }).map((n) => n > 0),
    torn: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
  }),
  { minLength: 1, maxLength: 3, selector: (one) => one.name },
)

const record = (name: string, what: Kind): OldExperimentSpec =>
  what === 'tooLarge'
    ? overSize(name)
    : {
        name,
        id: 1,
        control: {
          name: 'Control',
          id: 1,
          data: what === 'badPayload' ? { other: 1 } : { title: 'a' },
        },
        variations: [{ name: 'B', id: 2, data: { title: 'b' } }],
        splits: what === 'badSplits' ? [50, 40] : [50, 50],
        ...(what === 'unreadable' ? { variations: [] } : {}),
      }

/** A live record is never the over-size one here: that one is meant to block its instance. */
const liveRecord = (name: string, what: Kind): OldExperimentSpec =>
  record(name, what === 'tooLarge' ? 'good' : what)

const liveName = (spec: Spec): string | undefined => {
  const indexed = spec.experiments.filter((one) => one.index !== undefined)
  return spec.live === undefined ? undefined : indexed[spec.live % indexed.length]?.name
}

function oldInstance(spec: Spec): OldInstanceSpec {
  const active = liveName(spec)
  const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }
  return {
    ...(active === undefined ? {} : { active: `${active}-1` }),
    experiments: spec.experiments.flatMap((one) =>
      one.index === undefined
        ? []
        : one.name === active
          ? [{ ...liveRecord(one.name, one.index), ...running }]
          : [record(one.name, one.index)],
    ),
    archived: spec.experiments.flatMap((one) =>
      one.archive === undefined ? [] : [record(one.name, one.archive)],
    ),
  }
}

interface Read {
  readonly instances: readonly {
    readonly oldName: string
    readonly newName: string | null
    readonly experiments: readonly {
      readonly oldKey: string
      readonly newState: string | null
      readonly status: string
    }[]
  }[]
  readonly blockers: readonly unknown[]
  readonly summary: {
    readonly blocked: readonly { readonly do: string; readonly code: string }[]
    readonly leftOut: readonly { readonly do: string; readonly code: string }[]
  }
}

const OFFERED = /--skip '([^']*)'/g

async function follow(h: Harness, specs: readonly Spec[]) {
  h.fake.seed('old/index.json', new TextEncoder().encode(JSON.stringify({ activeInstances: [] })))
  for (const spec of specs) {
    seedOld(h, 'old/', spec.name, oldInstance(spec))
    if (spec.torn) h.fake.seed(`old/${spec.name}/archive.json`, new TextEncoder().encode('{'))
  }
  await h.write(
    'defaults.json',
    JSON.stringify(
      Object.fromEntries(specs.filter((s) => s.defaulted).map((s) => [s.name, { title: '' }])),
    ),
  )
  const flags = new Set<string>()
  const followed: { readonly flag: string; readonly line: string }[] = []
  const imp = async (...extra: string[]) => {
    const outcome = await h.run(
      'import',
      ...['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/'],
      ...['--bucket', FAKE_BUCKET, '--prefix', 'new/', '--defaults', 'defaults.json', '--json'],
      ...[...flags].flatMap((flag) => ['--skip', flag]),
      ...extra,
    )
    // A printed flag is never wrong usage.
    expect(outcome.code, outcome.stderr).toBeLessThan(2)
    return outcome.json() as Read
  }
  const first = await imp()
  let last = first
  for (;;) {
    const before = flags.size
    for (const { do: line } of [...last.summary.blocked, ...last.summary.leftOut]) {
      for (const [, flag = ''] of line.matchAll(OFFERED)) {
        followed.push({ flag, line })
        flags.add(flag)
      }
    }
    if (flags.size === before) break
    last = await imp()
  }
  return { first, followed, applied: await imp('--apply') }
}

describe('import: following the printed --skip advice', () => {
  it('loses no proven live experiment that the line offering the flag did not name', async () => {
    let skippedLive = 0
    let overSized = 0
    await fc.assert(
      fc.asyncProperty(store, async (specs) => {
        const h = await harness()
        try {
          const { first, followed, applied } = await follow(h, specs)
          // Only experiments nobody is in are over the size limit, so none of them stops the run.
          const codes = (list: Read['summary']['blocked']) => list.map((one) => one.code)
          expect(codes(first.summary.blocked)).not.toContain('DOCUMENT_TOO_LARGE')
          overSized += codes(first.summary.leftOut).filter((c) => c === 'DOCUMENT_TOO_LARGE').length
          // Every blocker offers a way past it, so the followed run writes.
          expect(applied.blockers).toEqual([])
          for (const instance of first.instances) {
            const live = instance.experiments.find(
              (one) => one.newState === 'live' && one.status === 'ready',
            )
            if (live === undefined) continue
            const handle = h.fake.stored(`new/${instance.newName}.json`)
            const served =
              handle !== undefined &&
              (await h.manage(instance.newName as string, 'new/'))
                .getAllExperiments()
                .some((one) => one.state === 'live')
            if (served) continue
            skippedLive += 1
            const lines = followed.filter(
              ({ flag }) =>
                flag === instance.oldName || flag === `${instance.oldName}/${live.oldKey}`,
            )
            expect(lines, `${instance.oldName} ${live.oldKey} is gone`).not.toEqual([])
            for (const { line } of lines) expect(line).toContain(`the live '${live.oldKey}'`)
          }
        } finally {
          await h.cleanup()
        }
      }),
      FC,
    )
    // The property is about lines that do leave a proven live one out: there must be some.
    expect(skippedLive).toBeGreaterThan(0)
    expect(overSized).toBeGreaterThan(0)
    // 60 whole imports take about seven seconds on a quiet machine and several times that on a loaded one.
  }, 120_000)
})
