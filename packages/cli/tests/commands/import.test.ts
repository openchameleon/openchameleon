import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenChameleon, type Experiment, type JsonValue, type Logger } from 'openchameleon'
import { storageFailure, type IStorageAdapter } from 'openchameleon/adapter-kit'
import { createStorage } from '@/storage.js'
import { NOW, harness, FAKE_BUCKET, type Harness } from '../helpers/harness.js'
import {
  T,
  oldFiles,
  seedOld,
  writeOldDir,
  type OldExperimentSpec,
  type OldInstanceSpec,
} from '../helpers/old-bucket.js'
import { arm } from '../helpers/seed.js'

const SECRET = 'SECRET-PAYLOAD-TEXT'
const SECRET_TRANSLATION = 'SECRET-TRANSLATED-TEXT'
const NOW_ISO = new Date(NOW).toISOString()

const page = (title: string, labels: readonly string[] = ['Go']) => ({
  title,
  cta: labels.map((label) => ({ label })),
})
const oldArm = (name: string, id: number, data: unknown) => ({ name, id, data })

/** An instance with every kind of experiment: live, never live, stopped, and archived. */
const PAYWALL: OldInstanceSpec = {
  active: 'Big Test-12',
  template: { title: '', cta: [] },
  experiments: [
    {
      name: 'Big Test',
      id: 12,
      control: oldArm('Control', 1, page(SECRET)),
      variations: [oldArm('Big Button', 2, page('Hi', ['Go!']))],
      splits: [60, 40],
      translations: {
        'Control-1': { es: { title: SECRET_TRANSLATION, 'cta[0].label': 'Ir' } },
      },
      activatedAt: T.activated,
      activations: { [String(T.activated)]: null },
    },
    {
      name: 'Draft Idea',
      id: 13,
      control: oldArm('Control', 1, page('a')),
      variations: [oldArm('Variant', 2, page('b'))],
    },
    {
      name: 'Earlier Test',
      id: 14,
      control: oldArm('Control', 1, page('c')),
      variations: [oldArm('Variant', 2, page('d'))],
      activatedAt: T.activated,
      activations: { [String(T.activated)]: T.deactivated },
    },
  ],
  archived: [
    {
      name: 'Old One',
      id: 3,
      control: oldArm('Control', 1, page('e')),
      variations: [oldArm('Variant', 2, page('f'))],
      activations: { [String(T.activated)]: T.deactivated },
      archivedAt: T.archived,
      archivals: { [String(T.archived)]: null },
    },
  ],
}

const SEARCH: OldInstanceSpec = {
  experiments: [
    {
      name: 'Result Order',
      id: 1,
      control: oldArm('Control', 1, { sort: 'date' }),
      variations: [oldArm('By Price', 2, { sort: 'price' })],
    },
  ],
}

const DEFAULTS = { Paywall: { title: 'Welcome', cta: [] }, Search: { sort: 'date' } }

let h: Harness
beforeEach(async () => {
  h = await harness()
})
afterEach(() => h.cleanup())

const FROM = ['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/']
const TO = ['--bucket', FAKE_BUCKET, '--prefix', 'new/']
const imp = (...extra: string[]) => h.run('import', ...FROM, ...TO, ...extra)
const puts = () => h.fake.calls.filter((call) => call.command === 'PutObject')

async function defaults(value: unknown = DEFAULTS): Promise<void> {
  await h.write('defaults.json', JSON.stringify(value))
}

async function newState(instance = 'paywall', prefix = 'new/') {
  const handle = await h.manage(instance, prefix)
  const all = [...handle.getAllExperiments(), ...(await handle.getAllArchivedExperiments())]
  return new Map<string, Experiment<JsonValue>>(
    all.map((experiment) => [experiment.name, experiment]),
  )
}

/** An arm's payload, typed loosely: the library's deep read-only type is too deep for the compiler to compare. */
const payloadOf = (arm: unknown): unknown => (arm as { data: unknown } | undefined)?.data

const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

describe('import: the command line', () => {
  it('needs the old store from exactly one of --from-bucket and --from-dir', async () => {
    const neither = await h.run('import', ...TO)
    expect(neither.code).toBe(64)
    expect(neither.stderr).toContain('exactly one of --from-bucket or --from-dir')
    const both = await h.run('import', ...TO, ...FROM, '--from-dir', 'old')
    expect(both.code).toBe(64)
    expect(both.stderr).toContain('exactly one of --from-bucket or --from-dir')
  })

  it('refuses the bucket-only flags beside --from-dir', async () => {
    for (const flag of ['--from-prefix', '--from-region', '--from-endpoint']) {
      const outcome = await h.run('import', ...TO, '--from-dir', 'old', flag, 'x')
      expect(outcome.code, flag).toBe(64)
      expect(outcome.stderr, flag).toContain('go with --from-bucket')
    }
  })

  it('takes no arguments', async () => {
    const outcome = await h.run('import', 'paywall', ...FROM, ...TO)
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('too many arguments')
  })

  it.each([
    ['list', '--apply', 'apply'],
    ['list', '--from-bucket=x', 'from-bucket'],
    ['show', '--defaults=d.json', 'defaults'],
    ['validate', '--map=m', 'map'],
  ])('refuses the flag of import on %s (%s)', async (command, flag, name) => {
    const outcome = await h.run(command, ...(command === 'list' ? [] : ['x']), flag, ...TO)
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain(`--${name} is only for import`)
  })

  it('is in the help, with its flags', async () => {
    const help = (await h.run('--help')).stdout
    expect(help).toContain('openchameleon import')
    for (const flag of [
      '--from-bucket',
      '--from-prefix',
      '--from-region',
      '--from-endpoint',
      '--from-dir',
      '--defaults',
      '--map',
      '--apply',
    ]) {
      expect(help, flag).toContain(flag)
    }
  })

  it('refuses a source endpoint that holds a password, without printing it', async () => {
    const outcome = await h.run(
      'import',
      '--from-bucket',
      'old',
      '--from-endpoint',
      'https://user:hunter2@example.com',
      ...TO,
    )
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).not.toContain('hunter2')
  })
})

describe('import: a dry run', () => {
  beforeEach(async () => {
    seedOld(h, 'old/', 'Paywall', PAYWALL)
    seedOld(h, 'old/', 'Search', SEARCH)
    await defaults()
  })

  it('reads the old store and writes nothing anywhere, the target included', async () => {
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.code).toBe(0)
    expect(outcome.stdout).toContain('dry run, nothing was written')
    expect(h.fake.calls.length).toBeGreaterThan(0)
    expect(puts()).toEqual([])
    expect(h.fake.stored('new/paywall.json')).toBeUndefined()
    expect(h.fake.stored('new/search.json')).toBeUndefined()
  })

  it('says what each old instance and experiment becomes, and in what state', async () => {
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.stdout).toContain(
      "instance 'Paywall' -> 'paywall' (renamed): ready, new document",
    )
    expect(outcome.stdout).toContain(
      "experiment 'Big Test-12' -> 'big-test' (renamed) (live): ready",
    )
    expect(outcome.stdout).toContain(
      "experiment 'Draft Idea-13' -> 'draft-idea' (renamed) (draft): ready",
    )
    expect(outcome.stdout).toContain(
      "experiment 'Earlier Test-14' -> 'earlier-test' (renamed) (stopped): ready",
    )
    expect(outcome.stdout).toContain(
      "experiment 'Old One-3' -> 'old-one' (renamed) (archived): ready",
    )
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): ready, new document")
    expect(outcome.stdout).toContain('instances: 2 ready')
    expect(outcome.stdout).toContain('experiments: 5 ready')
  })

  it('has the same --json report: modes, statuses and the names on both sides', async () => {
    const outcome = await imp('--defaults', 'defaults.json', '--json')
    expect(outcome.code).toBe(0)
    const report = outcome.json() as {
      mode: string
      source: unknown
      instances: {
        oldName: string
        newName: string
        status: string
        experiments: {
          oldKey: string
          newName: string
          newState: string
          arms: { oldKey: string; newName: string }[]
        }[]
      }[]
      totals: { experiments: Record<string, number> }
    }
    expect(report.mode).toBe('dry-run')
    expect(report.source).toEqual({ kind: 'bucket', bucket: FAKE_BUCKET, prefix: 'old/' })
    const paywall = report.instances.find((instance) => instance.oldName === 'Paywall')
    expect(paywall).toMatchObject({ newName: 'paywall', status: 'ready' })
    const big = paywall?.experiments.find((experiment) => experiment.oldKey === 'Big Test-12')
    expect(big).toMatchObject({ newName: 'big-test', newState: 'live' })
    expect(big?.arms).toEqual([
      { oldName: 'Control', oldId: '1', oldKey: 'Control-1', newName: 'control' },
      { oldName: 'Big Button', oldId: '2', oldKey: 'Big Button-2', newName: 'big-button' },
    ])
    expect(report.totals.experiments).toEqual({ ready: 5 })
  })

  it('lists every instance that has no default, with the reason, and imports none of their experiments', async () => {
    const outcome = await imp()
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('NOTHING CAN BE WRITTEN')
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): skipped")
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): skipped")
    // Once per instance, and once more for the live experiment that stops the run.
    expect(outcome.stdout.match(/no default was given/g)).toHaveLength(3)
    expect(
      outcome.stdout.match(/its instance was skipped: see the reason above \(NO_DEFAULT\)/g),
    ).toHaveLength(5)
    expect(outcome.stdout).toContain('add the instance to the --defaults file')
    expect(outcome.stdout).toContain('(NO_DEFAULT)')
    expect(outcome.stdout).toContain('instances: 2 skipped')
    expect(outcome.stdout).toContain('experiments: 5 skipped')
  })

  it('tells a blanked-out template from a shape check, and never prints the template', async () => {
    seedOld(h, 'old/', 'Blank', {
      template: { a: '', b: 0, c: [], d: { e: false } },
      experiments: SEARCH.experiments,
    })
    seedOld(h, 'old/', 'Shaped', {
      template: { a: 'real text', n: 3 },
      experiments: SEARCH.experiments,
    })
    const outcome = await imp('--defaults', 'defaults.json')
    const blank = outcome.stdout.split("instance 'Blank'")[1]?.split('\n\n')[0] ?? ''
    expect(blank).toContain('only a blanked-out shape')
    const shaped = outcome.stdout.split("instance 'Shaped'")[1]?.split('\n\n')[0] ?? ''
    expect(shaped).toContain('a shape check, not what the app served')
    expect(outcome.stdout).not.toContain('real text')
  })

  it('prints no payload, translation, default or template text, in any output', async () => {
    await defaults({ Paywall: { title: 'DEFAULT-SECRET', cta: [] }, Search: { sort: 'date' } })
    const text = await imp('--defaults', 'defaults.json', '--map', 'map')
    const json = await imp('--defaults', 'defaults.json', '--json', '--map', 'map2')
    const none = await imp()
    const files = [
      await readFile(join(h.dir, 'map.json'), 'utf8'),
      await readFile(join(h.dir, 'map.csv'), 'utf8'),
    ]
    for (const output of [
      text.stdout,
      text.stderr,
      json.stdout,
      json.stderr,
      none.stdout,
      none.stderr,
      ...files,
    ]) {
      expect(output).not.toContain(SECRET)
      expect(output).not.toContain(SECRET_TRANSLATION)
      expect(output).not.toContain('DEFAULT-SECRET')
    }
  })

  it('names a default for an instance the old store does not have', async () => {
    await defaults({ ...DEFAULTS, Typo: {} })
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.stdout).toContain(
      "the defaults file names an instance the old store does not have: 'Typo'",
    )
  })

  it('refuses a defaults file that is not a JSON object, and one that cannot be read', async () => {
    await h.write('list.json', '[1]')
    const notObject = await imp('--defaults', 'list.json')
    expect(notObject.code).toBe(1)
    expect(notObject.stderr).toContain('must hold a JSON object of instance names')
    await h.write('broken.json', '{')
    expect((await imp('--defaults', 'broken.json')).code).toBe(1)
    const missing = await imp('--defaults', 'nowhere.json')
    expect(missing.code).toBe(64)
    expect(missing.stderr).toContain("cannot read the file 'nowhere.json'")
  })

  it('skips an experiment whose payload does not match the default, names why, and imports the rest', async () => {
    await defaults({
      Paywall: { title: 'Welcome', cta: [], extra: 'must exist' },
      Search: { sort: 'date' },
    })
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain(
      "arm 'control' does not match the shape of the default: at 'extra' the default has text and the payload has nothing",
    )
    expect(outcome.stdout).toContain('(INVALID_PAYLOAD)')
    expect(outcome.stdout).toContain('instances: 1 ready, 1 nothing')
    expect(outcome.stdout).toContain('experiments: 1 ready, 4 skipped')
  })

  it('checks an overlay merged over its payload against the default too', async () => {
    seedOld(h, 'old/', 'Overlay', {
      experiments: [
        {
          name: 'Bad Overlay',
          id: 1,
          control: oldArm('A', 1, { title: 'a' }),
          variations: [oldArm('B', 2, { title: 'b' })],
          // The served translation holds a number where the default has text.
          translations: { 'A-1': { es: { title: 5 } } },
        },
      ],
    })
    await defaults({ ...DEFAULTS, Overlay: { title: '' } })
    const outcome = await imp('--defaults', 'defaults.json', '--json')
    const overlay = (
      outcome.json() as { instances: { oldName: string; experiments: { status: string }[] }[] }
    ).instances.find((instance) => instance.oldName === 'Overlay')
    expect(overlay?.experiments[0]).toMatchObject({
      status: 'skipped',
      reason: {
        code: 'INVALID_PAYLOAD',
        message: expect.stringContaining("arm 'a' locale es does not match") as string,
      },
    })
  })

  it('reports an experiment already in the target as exists, instead of overwriting it', async () => {
    const existing = await h.manage('paywall', 'new/')
    await existing.createExperiment(
      { name: 'draft-idea' },
      arm('control', page('x')),
      [arm('b', page('y'))],
      [50, 50],
    )
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.stdout).toContain(
      "instance 'Paywall' -> 'paywall' (renamed): ready, added to the existing document",
    )
    expect(outcome.stdout).toContain("'draft-idea' (renamed) (draft): exists")
    expect(outcome.stdout).toContain('EXPERIMENT_EXISTS')
    expect(outcome.stdout).toContain('experiments: 4 ready, 1 exists')
  })

  it('skips an instance whose document in the target is invalid, and says so', async () => {
    h.fake.seed(
      'new/paywall.json',
      new TextEncoder().encode('{"formatVersion":2,"experiments":"no"}'),
    )
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): skipped")
    expect(outcome.stdout).toContain('INVALID_DOCUMENT')
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): ready")
  })
})

describe('import: converting the old format', () => {
  async function applied(spec: OldInstanceSpec, name = 'Paywall', value: unknown = {}) {
    seedOld(h, 'old/', name, spec)
    await defaults({ [name]: value })
    const outcome = await imp('--defaults', 'defaults.json', '--apply', '--json')
    return outcome
  }

  it('turns free-text names into keys, keeps the old title as the label, and gives every experiment the default unit', async () => {
    await applied(PAYWALL, 'Paywall', { title: 'Welcome', cta: [] })
    const state = await newState()
    const big = state.get('big-test')
    expect(big).toMatchObject({ label: 'Big Test', unit: 'user' })
    expect(big?.control.name).toBe('control')
    expect(big?.variations.map((variation) => variation.name)).toEqual(['big-button'])
    expect([...state.keys()].sort()).toEqual(['big-test', 'draft-idea', 'earlier-test', 'old-one'])
  })

  it('keeps every payload as it was', async () => {
    await applied(PAYWALL, 'Paywall', { title: 'Welcome', cta: [] })
    const big = (await newState()).get('big-test')
    expect(payloadOf(big?.control)).toEqual(page(SECRET))
    expect(payloadOf(big?.variations[0])).toEqual(page('Hi', ['Go!']))
  })

  it('gives colliding names a stable suffix in the order of their old ids, and reports it', async () => {
    const experiments: OldExperimentSpec[] = [
      {
        name: 'big test',
        id: 2,
        control: oldArm('Same', 1, {}),
        variations: [oldArm('same', 2, {})],
      },
      { name: 'Big Test', id: 1, control: oldArm('A', 1, {}), variations: [oldArm('B', 2, {})] },
      { name: 'BIG-TEST', id: 3, control: oldArm('A', 1, {}), variations: [oldArm('B', 2, {})] },
    ]
    const outcome = await applied({ experiments }, 'Paywall')
    const report = outcome.json() as {
      instances: { experiments: { oldKey: string; newName: string; warnings: string[] }[] }[]
    }
    const names = Object.fromEntries(
      report.instances[0]?.experiments.map((e) => [e.oldKey, e.newName]) ?? [],
    )
    // Taken in the order of their old name-id strings, which sort as text: "BIG-TEST-3" < "Big Test-1" < "big test-2".
    expect(names).toEqual({
      'BIG-TEST-3': 'big-test',
      'Big Test-1': 'big-test-2',
      'big test-2': 'big-test-3',
    })
    const state = await newState()
    expect([...state.keys()].sort()).toEqual(['big-test', 'big-test-2', 'big-test-3'])
    expect(state.get('big-test-2')?.label).toBe('Big Test')
    const withSuffix = report.instances[0]?.experiments.find((e) => e.newName === 'big-test-2')
    expect(withSuffix?.warnings.join(' ')).toContain("already has the key 'big-test'")
    // Two arms of one experiment that make the same key are told apart too.
    // The arm that is a valid key already keeps it, though the other one comes first.
    expect(state.get('big-test-3')?.control.name).toBe('same-2')
    expect(state.get('big-test-3')?.variations.map((v) => v.name)).toEqual(['same'])
  })

  it('gives the same keys on every run, whatever order the old store lists in', async () => {
    seedOld(h, 'old/', 'Paywall', {
      experiments: [
        { name: 'Dup', id: 9, control: oldArm('A', 1, {}), variations: [oldArm('B', 2, {})] },
        { name: 'dup', id: 8, control: oldArm('A', 1, {}), variations: [oldArm('B', 2, {})] },
      ],
    })
    await defaults({ Paywall: {} })
    const first = await imp('--defaults', 'defaults.json', '--json')
    const second = await imp('--defaults', 'defaults.json', '--json')
    expect(first.stdout).toBe(second.stdout)
  })

  it('gives instances that make the same key a suffix too', async () => {
    seedOld(h, 'old/', 'Pay Wall', SEARCH)
    seedOld(h, 'old/', 'pay-wall', SEARCH)
    await defaults({ 'Pay Wall': { sort: 'date' }, 'pay-wall': { sort: 'date' } })
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(0)
    expect(outcome.stdout).toContain("instance 'Pay Wall' -> 'pay-wall-2' (renamed): created")
    expect(outcome.stdout).toContain("instance 'pay-wall' -> 'pay-wall': created")
    expect(h.fake.stored('new/pay-wall.json')).toBeDefined()
    expect(h.fake.stored('new/pay-wall-2.json')).toBeDefined()
  })

  describe('splits', () => {
    const splitsOf = async (splits: unknown[] | undefined, arms = 2) => {
      const experiment: OldExperimentSpec = {
        name: 'S',
        id: 1,
        control: oldArm('A', 1, {}),
        variations: Array.from({ length: arms - 1 }, (_, i) => oldArm(`V${i}`, i + 2, {})),
        ...(splits === undefined ? {} : { splits }),
      }
      const outcome = await applied({ experiments: [experiment] })
      const state = (await newState()).get('s')
      const warnings = (
        outcome.json() as { instances: { experiments: { warnings: string[] }[] }[] }
      ).instances[0]?.experiments[0]?.warnings
      return { splits: state?.splits, warnings: warnings?.join('\n') ?? '' }
    }

    it('carries stored splits as the counts the old bounds gave', async () => {
      expect((await splitsOf([70, 30])).splits).toEqual([70.01, 29.99])
    })

    it('writes out an empty split as the equal one the old library ran, and says so', async () => {
      const { splits, warnings } = await splitsOf([])
      expect(splits).toEqual([50.01, 49.99])
      expect(warnings).toContain('no splits were stored')
    })

    it('gives the positions of an equal split of three arms as the old library did', async () => {
      expect((await splitsOf(undefined, 3)).splits).toEqual([33.34, 33.33, 33.33])
    })

    it('says in plain words that a table starting with 0 really ran an equal split', async () => {
      const { splits, warnings } = await splitsOf([0, 100])
      expect(splits).toEqual([50.01, 49.99])
      expect(warnings).toContain('start with 0')
      expect(warnings).toContain('really ran an equal split')
    })

    it('carries percentages outside 0 to 100 that sum to 100', async () => {
      expect((await splitsOf([150, -50])).splits).toEqual([100, 0])
    })

    it.each([[[60, 50]], [[50, 40]], [[50.5, 49.5]], [['50', '50']]])(
      'leaves out a stopped experiment whose table cannot be carried: %j',
      async (bad) => {
        const experiment: OldExperimentSpec = {
          name: 'S',
          id: 1,
          control: oldArm('A', 1, {}),
          variations: [oldArm('V', 2, {})],
          splits: bad,
        }
        const outcome = await applied({ experiments: [experiment] })
        expect(outcome.stdout).toContain('SPLITS_NOT_CARRIED')
        expect(outcome.code).toBe(1)
        expect(h.fake.stored('new/paywall.json')).toBeUndefined()
      },
    )
  })

  describe('translations', () => {
    const BASE = {
      headline: { title: 'Try it free' },
      bullets: { items: ['One', 'Two'] },
      cta: [{ label: 'Start' }, { label: 'Skip' }],
      price: 5,
    }
    const PATHS = {
      'headline.title': 'Pruébalo gratis',
      'bullets.items': ['Uno', 'Dos'],
      'cta[0].label': 'Empezar',
      'cta[1].label': 'Omitir',
    }
    const EXPECTED_ES = {
      headline: { title: 'Pruébalo gratis' },
      bullets: { items: ['Uno', 'Dos'] },
      cta: [{ label: 'Empezar' }, { label: 'Omitir' }],
      price: 5,
    }

    async function served(locale: string | undefined, arm: string) {
      const chameleon = await OpenChameleon.create({
        storage: createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client }),
        logger: SILENT,
        onExposure: () => undefined,
      })
      try {
        const instance = chameleon.getInstance<unknown>('pages', { default: BASE })
        return instance.getVariation('someone', {
          force: { experiment: 'translated', variation: arm },
          ...(locale === undefined ? {} : { locale }),
        }).data
      } finally {
        await chameleon.close()
      }
    }

    const TRANSLATED: OldInstanceSpec = {
      experiments: [
        {
          name: 'Translated',
          id: 1,
          control: oldArm('Control', 1, BASE),
          variations: [oldArm('Other', 2, { ...BASE, price: 6 })],
          translations: { 'Control-1': { es: PATHS, 'fr-CA': { 'headline.title': 'Essayez' } } },
        },
      ],
    }

    it('become overlays in the payload shape that serve exactly what the old library served for the locale', async () => {
      await applied(TRANSLATED, 'Pages', BASE)
      expect(await served('es', 'control')).toEqual(EXPECTED_ES)
      expect(await served('fr-CA', 'control')).toEqual({ ...BASE, headline: { title: 'Essayez' } })
      expect(await served(undefined, 'control')).toEqual(BASE)
      expect(await served('de', 'control')).toEqual(BASE)
    })

    it('are stored as a whole array for a path through an array, and only what differs', async () => {
      await applied(TRANSLATED, 'Pages', BASE)
      const control = (await newState('pages')).get('translated')?.control
      expect(control?.locales.es).toEqual({
        headline: { title: 'Pruébalo gratis' },
        bullets: { items: ['Uno', 'Dos'] },
        cta: [{ label: 'Empezar' }, { label: 'Omitir' }],
      })
      expect(control?.locales['fr-CA']).toEqual({ headline: { title: 'Essayez' } })
    })

    it('give an arm with no translation for a locale an empty overlay, which serves its base payload, as the old library did', async () => {
      const outcome = await applied(TRANSLATED, 'Pages', BASE)
      const other = (await newState('pages')).get('translated')?.variations[0]
      expect(other?.locales).toEqual({ es: {}, 'fr-CA': {} })
      expect(await served('es', 'other')).toEqual({ ...BASE, price: 6 })
      const warnings = (
        outcome.json() as { instances: { experiments: { warnings: string[] }[] }[] }
      ).instances[0]?.experiments[0]?.warnings
      expect(warnings?.join('\n')).toContain("arm 'other' had no translation for es, fr-CA")
    })

    it('are not imported for a tag that is not a locale, or with texts no user was served', async () => {
      seedOld(h, 'old/', 'Pages', {
        experiments: [
          {
            ...(TRANSLATED.experiments[0] as OldExperimentSpec),
            translations: {
              'Control-1': { es: { 'headline.title': 'Hola' }, 'x-': { 'headline.title': 'x' } },
            },
          },
        ],
      })
      const key = 'old/Pages/index.json'
      const index = JSON.parse(new TextDecoder().decode(h.fake.stored(key))) as {
        experiments: Record<string, { translationsMap: Record<string, Record<string, unknown>> }>
      }
      // Texts uploaded for a locale that never got a finished translation.
      const texts = index.experiments['Translated-1']?.translationsMap['Control-1']
      ;(texts as Record<string, unknown>).de = { 'headline.title': 'Hallo' }
      h.fake.seed(key, new TextEncoder().encode(JSON.stringify(index)))
      await defaults({ Pages: BASE })
      const outcome = await imp('--defaults', 'defaults.json', '--apply', '--json')
      const state = (await newState('pages')).get('translated')
      expect(Object.keys(state?.control.locales ?? {})).toEqual(['es'])
      const warnings = (
        outcome.json() as { instances: { experiments: { warnings: string[] }[] }[] }
      ).instances[0]?.experiments[0]?.warnings.join('\n')
      expect(warnings).toContain("arm 'control': de had texts but no finished translation")
      expect(warnings).toContain('not well-formed')
    })

    it('read back to the same paths: each overlay string is at the old path in the served payload', async () => {
      await applied(TRANSLATED, 'Pages', BASE)
      const served_ = (await served('es', 'control')) as typeof EXPECTED_ES
      expect(served_.headline.title).toBe(PATHS['headline.title'])
      expect(served_.bullets.items).toEqual(PATHS['bullets.items'])
      expect(served_.cta[0]?.label).toBe(PATHS['cta[0].label'])
      expect(served_.cta[1]?.label).toBe(PATHS['cta[1].label'])
    })
  })

  describe('locale tags', () => {
    const spec = (tags: Record<string, Record<string, string>>): OldInstanceSpec => ({
      experiments: [
        {
          name: 'Tagged',
          id: 1,
          control: oldArm('Control', 1, { title: 'Hi' }),
          variations: [oldArm('Other', 2, { title: 'Yo' })],
          translations: { 'Control-1': tags },
        },
      ],
    })
    const report = (outcome: { json(): unknown }) =>
      outcome.json() as {
        instances: { warnings: string[]; experiments: { warnings: string[] }[] }[]
      }

    it('are stored in canonical form', async () => {
      await applied(spec({ 'en-us': { title: 'Howdy' } }), 'Paywall', { title: '' })
      const control = (await newState()).get('tagged')?.control
      expect(Object.keys(control?.locales ?? {})).toEqual(['en-US'])
    })

    it.each(['en-us', 'en_US'])(
      'are one locale when %s and en-US were served the same payload',
      async (other) => {
        const outcome = await applied(
          spec({ [other]: { title: 'same' }, 'en-US': { title: 'same' } }),
          'Paywall',
          { title: '' },
        )
        expect(outcome.code, outcome.stdout).toBe(0)
        const control = (await newState()).get('tagged')?.control
        expect(control?.locales).toEqual({ 'en-US': { title: 'same' } })
      },
    )

    it('block the run, naming both, when two tags of one locale were served different payloads', async () => {
      const outcome = await applied(
        {
          ...spec({ 'en-us': { title: 'lower' }, 'en-US': { title: 'upper' } }),
          active: 'Tagged-1',
        },
        'Paywall',
        { title: '' },
      )
      expect(outcome.code).toBe(1)
      const { blockers } = outcome.json() as { blockers: { code: string; message: string }[] }
      expect(blockers.map((one) => one.code)).toEqual(['LOCALES_COLLIDE'])
      expect(blockers[0]?.message).toContain("'en-US' and 'en-us' (arm 'control')")
      expect(puts()).toEqual([])
    })

    it('are reported per instance when the new library serves them differently from the old one', async () => {
      const outcome = await applied(
        spec({ es: { title: 'Hola' }, 'en-us': { title: 'Howdy' }, 'fr-CA': { title: 'Salut' } }),
        'Paywall',
        { title: '' },
      )
      const warning = report(outcome).instances[0]?.warnings.join('\n') ?? ''
      expect(warning).toContain('locales en-us, es:')
      expect(warning).toContain('to a stored tag exactly')
      expect(warning).not.toContain('fr-CA')
    })

    it('are not reported when every tag is canonical and has a region', async () => {
      const outcome = await applied(spec({ 'fr-CA': { title: 'Salut' } }), 'Paywall', { title: '' })
      expect(report(outcome).instances[0]?.warnings).toEqual([])
    })
  })

  describe('warnings that must say what happened', () => {
    const base = {
      name: 'W',
      id: 1,
      control: oldArm('A', 1, {}),
      variations: [oldArm('B', 2, {})],
    }
    const warningsOf = async (spec: OldExperimentSpec, active?: string) => {
      const outcome = await applied({
        experiments: [spec],
        ...(active === undefined ? {} : { active }),
      })
      return (
        (
          outcome.json() as { instances: { experiments: { warnings: string[] }[] }[] }
        ).instances[0]?.experiments[0]?.warnings.join('\n') ?? ''
      )
    }

    it('says an experiment that was never live but was archived and unarchived arrives stopped', async () => {
      const warnings = await warningsOf({
        ...base,
        archivals: { [String(T.archived)]: T.unarchived },
      })
      expect((await newState()).get('w')?.state).toBe('stopped')
      expect(warnings).toContain('never live, but it was archived and unarchived')
    })

    it('does not say an experiment that was not live was live, when its odd times made the import pause it', async () => {
      // A span that ends before it starts replays as an activation with no stop: the import pauses it.
      const warnings = await warningsOf({
        ...base,
        activatedAt: T.deactivated,
        activations: { [String(T.deactivated)]: T.activated },
      })
      const history = (await newState()).get('w')?.history ?? []
      expect(history.map((entry) => entry.change)).toEqual(['create', 'activate', 'deactivate'])
      expect(warnings).not.toContain('it was live')
    })

    it('records the import time for an activation dated later than it, and keeps it live', async () => {
      const future = NOW + 86_400_000
      seedOld(h, 'old/', 'Paywall', {
        active: 'W-1',
        experiments: [{ ...base, activatedAt: future, activations: { [String(future)]: null } }],
      })
      await defaults({ Paywall: {} })
      const outcome = await imp('--defaults', 'defaults.json', '--apply', '--json')
      const experiment = (
        outcome.json() as { instances: { experiments: { notCarried: string[] }[] }[] }
      ).instances[0]?.experiments[0]
      const state = (await newState()).get('w')
      expect(state?.state).toBe('live')
      expect(state?.activatedAt).toBe(NOW_ISO)
      expect(experiment?.notCarried.join(' ')).toContain('is later than the import time')
    })

    it('prints no more than a short part of a very long old title, and the JSON holds it whole', async () => {
      const title = `Long ${'x'.repeat(15_000)}`
      seedOld(h, 'old/', 'Paywall', {
        experiments: [{ ...base, name: title }],
      })
      await defaults({ Paywall: {} })
      const text = await imp('--defaults', 'defaults.json')
      expect(text.stdout.length).toBeLessThan(3000)
      expect(text.stdout).toContain('...')
      const json = await imp('--defaults', 'defaults.json', '--json')
      expect(json.stdout).toContain(title)
    })
  })

  describe('state and history', () => {
    beforeEach(async () => {
      await applied(PAYWALL, 'Paywall', { title: 'Welcome', cta: [] })
    })

    it('leaves each experiment in the state it was in: the live one stays live', async () => {
      const state = await newState()
      expect(state.get('big-test')?.state).toBe('live')
      expect(state.get('draft-idea')?.state).toBe('draft')
      expect(state.get('earlier-test')?.state).toBe('stopped')
      expect(state.get('old-one')?.state).toBe('archived')
      const handle = await h.manage('paywall', 'new/')
      expect(handle.getActiveExperiment()?.name).toBe('big-test')
    })

    it('carries the old creation, activation and deactivation times into the history', async () => {
      const state = await newState()
      expect(state.get('earlier-test')?.history).toEqual([
        { change: 'create', at: '2021-01-05T10:00:00.123Z', revision: 1 },
        { change: 'activate', at: '2021-01-06T09:30:00.000Z', revision: 1 },
        { change: 'deactivate', at: '2021-01-20T17:45:00.500Z', revision: 1 },
      ])
      expect(state.get('earlier-test')).toMatchObject({
        createdAt: '2021-01-05T10:00:00.123Z',
        activatedAt: '2021-01-06T09:30:00.000Z',
        deactivatedAt: '2021-01-20T17:45:00.500Z',
      })
    })

    it('records the live experiment with its activation time and no entry of the import', async () => {
      const big = (await newState()).get('big-test')
      expect(big?.history).toEqual([
        { change: 'create', at: '2021-01-05T10:00:00.123Z', revision: 1 },
        { change: 'activate', at: '2021-01-06T09:30:00.000Z', revision: 1 },
      ])
    })

    it('carries the archive time of an archived experiment', async () => {
      const old = (await newState()).get('old-one')
      expect(old?.history.map((entry) => `${entry.change}@${entry.at}`)).toEqual([
        'create@2021-01-05T10:00:00.123Z',
        'activate@2021-01-06T09:30:00.000Z',
        'deactivate@2021-01-20T17:45:00.500Z',
        'archive@2021-03-01T12:00:00.000Z',
      ])
      expect(old?.archivedAt).toBe('2021-03-01T12:00:00.000Z')
    })

    it('says in the report what was carried and what was not', async () => {
      seedOld(h, 'old/', 'Lossy', {
        experiments: [
          {
            name: 'Odd',
            id: 1,
            control: oldArm('A', 1, {}),
            variations: [oldArm('B', 2, {})],
            createdAt: Number.NaN,
            activations: { [String(T.activated)]: null },
          },
        ],
      })
      await defaults({ Lossy: {} })
      const outcome = await imp('--defaults', 'defaults.json')
      expect(outcome.stdout).toContain('not carried: the creation time was missing')
      expect(outcome.stdout).toContain(
        'not carried: the activation at 2021-01-06T09:30:00.000Z had no end time',
      )
    })
  })

  it('skips an experiment record it cannot read and imports the rest of the instance', async () => {
    const files = oldFiles('Paywall', SEARCH)
    const index = JSON.parse(files['Paywall/index.json'] as string) as {
      experiments: Record<string, unknown>
    }
    index.experiments['Broken-5'] = { name: 'Broken', id: 5 }
    index.experiments['Number-6'] = 7
    h.fake.seed('old/index.json', new TextEncoder().encode('{"activeInstances":[]}'))
    h.fake.seed('old/Paywall/index.json', new TextEncoder().encode(JSON.stringify(index)))
    await defaults({ Paywall: { sort: 'date' } })
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain("experiment 'Broken-5': skipped")
    expect(outcome.stdout).toContain('EXPERIMENT_UNREADABLE')
    expect(outcome.stdout).toContain("experiment 'Number-6': skipped")
    expect([...(await newState()).keys()]).toEqual(['result-order'])
  })

  it('skips an instance whose index.json is not JSON, names why, and imports the others', async () => {
    h.fake.seed('old/Broken/index.json', new TextEncoder().encode('{ nope'))
    seedOld(h, 'old/', 'Search', SEARCH)
    await defaults({ Search: { sort: 'date' } })
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.stdout).toContain("instance 'Broken': skipped")
    expect(outcome.stdout).toContain('index.json is not valid JSON (INDEX_UNREADABLE)')
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): ready")
  })

  it.each([
    ['is not JSON', 'nope', 'archive.json is not valid JSON'],
    ['is not an archive', '{"experiments":[]}', 'archive.json does not hold experiments'],
    ['is over the size limit', ' '.repeat(32 * 1024 * 1024 + 1), 'is over the size limit'],
  ])('writes nothing while an archive.json %s', async (_, text, reason) => {
    seedOld(h, 'old/', 'Search', SEARCH)
    h.fake.seed('old/Search/archive.json', new TextEncoder().encode(text))
    await defaults({ Search: { sort: 'date' } })
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain(reason)
    expect(outcome.stdout).toContain('(ARCHIVE_UNREADABLE)')
    expect(outcome.stdout).toContain('or remove it from the copy')
    expect(puts()).toEqual([])
    const skipped = await imp('--defaults', 'defaults.json', '--apply', '--skip', 'Search')
    expect(skipped.code, skipped.stdout).toBe(0)
  })

  it('imports an experiment filed in both files once, from index.json', async () => {
    const experiment = SEARCH.experiments[0] as OldExperimentSpec
    seedOld(h, 'old/', 'Search', { experiments: [experiment], archived: [experiment] })
    await defaults({ Search: { sort: 'date' } })
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.stdout).toContain('only the index.json one is imported')
    expect(outcome.stdout).toContain('experiments: 1 ready, 1 skipped')
  })

  it('does not read the variation files, which repeat what the index holds', async () => {
    seedOld(h, 'old/', 'Search', SEARCH)
    h.fake.seed('old/Search/Result Order-1/Control-1.json', new TextEncoder().encode('{'))
    await defaults({ Search: { sort: 'date' } })
    const outcome = await imp('--defaults', 'defaults.json')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain('instances: 1 ready')
  })
})

describe('import: nothing goes missing quietly', () => {
  const live = { ...SEARCH, active: 'Result Order-1' }
  const DATE = { sort: 'date' }

  beforeEach(async () => {
    seedOld(h, 'old/', 'Paywall', live)
    seedOld(h, 'old/', 'Search', live)
    await defaults({ Paywall: DATE, Search: DATE, paywall: DATE })
  })

  it('blocks an instance the root index lists and the copy lacks, unless it is skipped', async () => {
    h.fake.seed(
      'old/index.json',
      new TextEncoder().encode('{"activeInstances":["Paywall","paywall","Search"]}'),
    )
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain("'paywall': the index at the root lists it as live")
    expect(outcome.stdout).toContain('the copy is incomplete')
    expect(outcome.stdout).toContain('(INSTANCE_MISSING)')
    expect(puts()).toEqual([])
    const skipped = await imp('--defaults', 'defaults.json', '--apply', '--skip', 'paywall')
    expect(skipped.code, skipped.stdout).toBe(0)
    expect(skipped.stdout).toContain('proof: 3 live in the old store, 2 proven, 1 left out')
  })

  it.each([
    ['an archive', 'old/Stray/archive.json'],
    ['variation files', 'old/Stray/Result Order-1/Control-1.json'],
  ])('blocks a folder with %s and no index.json', async (_, key) => {
    h.fake.seed(key, new TextEncoder().encode('{}'))
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain("'Stray': it has files and no index.json")
    expect(puts()).toEqual([])
  })

  it('blocks a folder whose index.json names another instance, as a folded case leaves it', async () => {
    const files = oldFiles('paywall', live)
    h.fake.seed('old/Paywall/index.json', new TextEncoder().encode(files['paywall/index.json']))
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('index.json belongs to another instance')
    expect(puts()).toEqual([])
  })

  it.each([
    ['there is none', undefined],
    ['it is not JSON', '{'],
    ['it lists no instances, as the index of one instance does', '{"instanceName":"Paywall"}'],
  ])('refuses a source with no root index: %s', async (_, text) => {
    const source = join(h.dir, 'copy')
    await writeOldDir(source, 'Paywall', live)
    if (text === undefined) await rm(join(source, 'index.json'))
    else await writeFile(join(source, 'index.json'), text)
    const outcome = await h.run('import', '--from-dir', 'copy', ...TO, '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stderr).toContain('at its root listing activeInstances')
    expect(outcome.stderr).toContain('wrong, or the copy is incomplete')
    expect(puts()).toEqual([])
  })

  it('refuses a source that holds no instance at all', async () => {
    h.fake.seed('empty/index.json', new TextEncoder().encode('{"activeInstances":[]}'))
    const outcome = await h.run(
      'import',
      '--from-bucket',
      FAKE_BUCKET,
      '--from-prefix',
      'empty/',
      ...TO,
    )
    expect(outcome.code).toBe(1)
    expect(outcome.stderr).toContain('no folder with an index.json was found')
    expect(outcome.stderr).toContain('wrong, or the copy is incomplete')
  })
})

describe('import: --apply', () => {
  beforeEach(async () => {
    seedOld(h, 'old/', 'Paywall', PAYWALL)
    seedOld(h, 'old/', 'Search', SEARCH)
    await defaults()
  })

  it('creates the new documents, which read back with every experiment', async () => {
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(0)
    expect(outcome.stdout).toContain('import: applied')
    expect(outcome.stdout).toContain('instances: 2 created')
    expect(outcome.stdout).toContain('experiments: 5 created')
    expect([...(await newState('paywall')).keys()].sort()).toEqual([
      'big-test',
      'draft-idea',
      'earlier-test',
      'old-one',
    ])
    expect([...(await newState('search')).keys()]).toEqual(['result-order'])
  })

  it('writes each document with a condition that it did not exist', async () => {
    await imp('--defaults', 'defaults.json', '--apply')
    expect(
      puts()
        .map((call) => call.input.Key)
        .sort(),
    ).toEqual(['new/paywall.json', 'new/search.json'])
    expect(
      puts().every((call) => call.input.IfNoneMatch === '*' && call.input.IfMatch === undefined),
    ).toBe(true)
  })

  it('reports a second run as already imported: success, nothing written', async () => {
    await imp('--defaults', 'defaults.json', '--apply')
    const before = [h.fake.stored('new/paywall.json'), h.fake.stored('new/search.json')]
    const putsBefore = puts().length
    const second = await imp('--defaults', 'defaults.json', '--apply')
    expect(second.code).toBe(0)
    expect(second.stdout).toContain('instances: 2 alreadyImported')
    expect(second.stdout).toContain('experiments: 5 alreadyImported')
    expect(puts()).toHaveLength(putsBefore)
    expect([h.fake.stored('new/paywall.json'), h.fake.stored('new/search.json')]).toEqual(before)
  })

  it('adds to a document the target already has, with a compare-and-set, and leaves what is there as it is', async () => {
    const existing = await h.manage('paywall', 'new/')
    await existing.createExperiment(
      { name: 'hand-made' },
      arm('control', page('x')),
      [arm('b', page('y'))],
      [50, 50],
    )
    await existing.activateExperiment({ name: 'hand-made' })
    await existing.deactivateExperiment({ name: 'hand-made' })
    const before = (await newState()).get('hand-made')
    const put = puts().length
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(0)
    expect(outcome.stdout).toContain('added to the existing document')
    const state = await newState()
    // The document has more experiments now, so its hash is another one; the experiment is the same.
    expect({ ...state.get('hand-made'), configVersion: before?.configVersion }).toEqual(before)
    expect(state.get('hand-made')?.state).toBe('stopped')
    expect([...state.keys()].sort()).toEqual([
      'big-test',
      'draft-idea',
      'earlier-test',
      'hand-made',
      'old-one',
    ])
    const added = puts()
      .slice(put)
      .find((call) => call.input.Key === 'new/paywall.json')
    expect(added?.input.IfMatch).toBeDefined()
  })

  it('refuses a name the target uses for a stopped or draft one, adds the others, and exits 1', async () => {
    const existing = await h.manage('paywall', 'new/')
    await existing.createExperiment(
      { name: 'draft-idea', label: 'Mine' },
      arm('control', page('x')),
      [arm('b', page('y'))],
      [50, 50],
    )
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain("'draft-idea' (renamed) (draft): exists")
    const state = await newState()
    expect(state.get('draft-idea')?.label).toBe('Mine')
    expect(state.get('big-test')?.state).toBe('live')
  })

  it('exits 1 when an instance with nothing live was skipped, after creating the rest', async () => {
    seedOld(h, 'old/', 'Quiet', { experiments: SEARCH.experiments })
    const outcome = await imp('--defaults', 'defaults.json', '--apply')
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('instances: 2 created, 1 skipped')
    expect(h.fake.stored('new/search.json')).toBeDefined()
    expect(h.fake.stored('new/quiet.json')).toBeUndefined()
  })

  it('builds again from the document that is there now when another writer lands first', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    let raced = false
    const racing: IStorageAdapter = {
      capabilities: real.capabilities,
      read: (key, options) => real.read(key, options),
      list: (prefix, options) => real.list(prefix, options),
      async write(key, bytes, ifMatch) {
        if (!raced && key === 'search.json') {
          raced = true
          const other = await h.manage('search', 'new/')
          await other.createExperiment(
            { name: 'racer' },
            arm('control', { sort: 'x' }),
            [arm('b', { sort: 'y' })],
            [50, 50],
          )
        }
        return real.write(key, bytes, ifMatch)
      },
    }
    const outcome = await h.runWith(
      racing,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(outcome.code).toBe(0)
    expect(raced).toBe(true)
    expect([...(await newState('search')).keys()].sort()).toEqual(['racer', 'result-order'])
  })

  it('stops with exit 2 after exactly three tries when another writer keeps landing first', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    let writes = 0
    const losing: IStorageAdapter = {
      capabilities: real.capabilities,
      read: (key, options) => real.read(key, options),
      list: (prefix, options) => real.list(prefix, options),
      write: () => {
        writes += 1
        // Fails loudly instead of looping, so a missing limit shows as a count, not a hang.
        return Promise.resolve(storageFailure(writes > 6 ? 'failed' : 'conflict'))
      },
    }
    const outcome = await h.runWith(
      losing,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(outcome.code).toBe(2)
    expect(writes).toBe(3)
    expect(outcome.stdout).toContain('CONFLICT')
    expect(outcome.stdout).toContain('experiments: 4 failed, 1 notAttempted')
    expect(puts()).toEqual([])
  })

  it('leaves a report that says exactly what was written when the store fails part-way', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    const failing: IStorageAdapter = {
      capabilities: real.capabilities,
      read: (key, options) => real.read(key, options),
      list: (prefix, options) => real.list(prefix, options),
      write: (key, bytes, ifMatch) =>
        key === 'search.json'
          ? Promise.resolve(storageFailure('unreachable'))
          : real.write(key, bytes, ifMatch),
    }
    const outcome = await h.runWith(
      failing,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
      '--map',
      'partial',
    )
    expect(outcome.code).toBe(4)
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): created")
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): failed")
    expect(outcome.stdout).toContain('STORE_UNREACHABLE')
    expect(h.fake.stored('new/paywall.json')).toBeDefined()
    expect(h.fake.stored('new/search.json')).toBeUndefined()
    const map = JSON.parse(await readFile(join(h.dir, 'partial.json'), 'utf8')) as {
      instances: { oldName: string; status: string }[]
    }
    expect(map.instances.map((instance) => `${instance.oldName}:${instance.status}`)).toEqual([
      'Paywall:created',
      'Search:failed',
    ])
  })

  it('does not attempt the instances after a failed write, and says so', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    const failing: IStorageAdapter = {
      capabilities: real.capabilities,
      read: (key, options) => real.read(key, options),
      list: (prefix, options) => real.list(prefix, options),
      write: () => Promise.resolve(storageFailure('accessDenied')),
    }
    const outcome = await h.runWith(
      failing,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(outcome.code).toBe(4)
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): failed")
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): notAttempted")
    expect(outcome.stdout).toContain('STORE_ACCESS_DENIED')
  })

  it('exits 4 when the target cannot be read at all, with a report that marks the instance failed', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    const down: IStorageAdapter = {
      capabilities: real.capabilities,
      read: () => Promise.resolve(storageFailure('unreachable')),
      list: (prefix, options) => real.list(prefix, options),
      write: (key, bytes, ifMatch) => real.write(key, bytes, ifMatch),
    }
    const outcome = await h.runWith(
      down,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(outcome.code).toBe(4)
    expect(outcome.stdout).toContain('STORE_UNREACHABLE')
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): failed")
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): notAttempted")
    // The store being down is not a bug of the import, and must not be reported as one.
    expect(outcome.stdout).not.toContain('LIVE_NOT_PROVEN')
    expect(puts()).toEqual([])
  })

  it('writes nothing when a later instance cannot be read, and still writes the map', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    const down: IStorageAdapter = {
      capabilities: real.capabilities,
      read: (key, options) =>
        key === 'search.json'
          ? Promise.resolve(storageFailure('unreachable'))
          : real.read(key, options),
      list: (prefix, options) => real.list(prefix, options),
      write: (key, bytes, ifMatch) => real.write(key, bytes, ifMatch),
    }
    const outcome = await h.runWith(
      down,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
      '--map',
      'later',
    )
    expect(outcome.code).toBe(4)
    expect(outcome.stderr).toBe('')
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): notAttempted")
    expect(outcome.stdout).toContain("instance 'Search' -> 'search' (renamed): failed")
    expect(outcome.stdout).toContain('instances: 1 failed, 1 notAttempted')
    expect(puts()).toEqual([])
    const map = JSON.parse(await readFile(join(h.dir, 'later.json'), 'utf8')) as {
      instances: { oldName: string; status: string }[]
    }
    expect(map.instances.map((instance) => `${instance.oldName}:${instance.status}`)).toEqual([
      'Paywall:notAttempted',
      'Search:failed',
    ])
  })

  it('reports a defect mid-run as a failed instance and exits 1, still printing the report', async () => {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: 'new/' }, { client: h.fake.client })
    const broken: IStorageAdapter = {
      capabilities: real.capabilities,
      read: (key, options) =>
        key === 'search.json' ? Promise.reject(new Error('boom')) : real.read(key, options),
      list: (prefix, options) => real.list(prefix, options),
      write: (key, bytes, ifMatch) => real.write(key, bytes, ifMatch),
    }
    const outcome = await h.runWith(
      broken,
      'import',
      ...FROM,
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(outcome.code).toBe(1)
    expect(outcome.stdout).toContain('UNEXPECTED')
    expect(outcome.stdout).toContain("instance 'Paywall' -> 'paywall' (renamed): notAttempted")
    expect(outcome.stdout).not.toContain('boom')
    expect(puts()).toEqual([])
  })
})

describe('import: the old store is never written', () => {
  it('sends the old bucket no write, in a dry run or an apply, and leaves every old object as it was', async () => {
    seedOld(h, 'old/', 'Paywall', PAYWALL)
    seedOld(h, 'old/', 'Search', SEARCH)
    await defaults()
    const oldKeys = Object.keys({ ...oldFiles('Paywall', PAYWALL), ...oldFiles('Search', SEARCH) })
    const before = oldKeys.map((key) => h.fake.stored(`old/${key}`))
    await imp('--defaults', 'defaults.json')
    await imp('--defaults', 'defaults.json', '--apply')
    await imp('--defaults', 'defaults.json', '--apply')
    for (const call of puts()) {
      expect(String(call.input.Key), JSON.stringify(call.input.Key)).toMatch(/^new\//)
    }
    expect(oldKeys.map((key) => h.fake.stored(`old/${key}`))).toEqual(before)
    const reads = h.fake.calls.filter((call) => String(call.input.Key ?? '').startsWith('old/'))
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((call) => call.command === 'GetObject')).toBe(true)
  })

  it('does not even try a write when the old store is the same bucket and prefix as the target', async () => {
    seedOld(h, 'same/', 'Search', SEARCH)
    await defaults({ Search: { sort: 'date' } })
    await h.run(
      'import',
      '--from-bucket',
      FAKE_BUCKET,
      '--from-prefix',
      'same/',
      '--bucket',
      FAKE_BUCKET,
      '--prefix',
      'same/',
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(puts().map((call) => call.input.Key)).toEqual(['same/search.json'])
  })
})

describe('import: a local copy of the old bucket', () => {
  beforeEach(async () => {
    await writeOldDir(join(h.dir, 'copy'), 'Paywall', PAYWALL)
    await writeOldDir(join(h.dir, 'copy'), 'Search', SEARCH)
    await defaults()
  })

  it('gives the same report as reading the bucket it was copied from', async () => {
    seedOld(h, 'old/', 'Paywall', PAYWALL)
    seedOld(h, 'old/', 'Search', SEARCH)
    const fromDir = await h.run(
      'import',
      '--from-dir',
      'copy',
      ...TO,
      '--defaults',
      'defaults.json',
      '--json',
    )
    const fromBucket = await imp('--defaults', 'defaults.json', '--json')
    const strip = (outcome: { json(): unknown }) => ({
      ...(outcome.json() as object),
      source: null,
    })
    expect(strip(fromDir)).toEqual(strip(fromBucket))
    expect((fromDir.json() as { source: unknown }).source).toEqual({ kind: 'folder', path: 'copy' })
  })

  it('creates the documents from the copy, and writes nothing under it', async () => {
    const outcome = await h.run(
      'import',
      '--from-dir',
      'copy',
      ...TO,
      '--defaults',
      'defaults.json',
      '--apply',
    )
    expect(outcome.code).toBe(0)
    expect([...(await newState('paywall')).keys()].sort()).toEqual([
      'big-test',
      'draft-idea',
      'earlier-test',
      'old-one',
    ])
    const again = await h.run('import', '--from-dir', 'copy', ...TO, '--defaults', 'defaults.json')
    expect(again.stdout).toContain('experiments: 5 alreadyImported')
  })

  it('says a folder that is not there is a store problem (exit 4)', async () => {
    const outcome = await h.run('import', '--from-dir', 'nowhere', ...TO)
    expect(outcome.code).toBe(4)
    expect(outcome.stderr).toContain('STORE_UNREACHABLE')
  })
})

describe('import: the map of old names to new', () => {
  beforeEach(async () => {
    seedOld(h, 'old/', 'Paywall', PAYWALL)
    await defaults()
  })

  const mapJsonOf = async (name = 'map') =>
    JSON.parse(await readFile(join(h.dir, `${name}.json`), 'utf8')) as {
      instances: {
        oldName: string
        newName: string
        status: string
        experiments: {
          oldComposite: string
          oldId: string
          oldName: string
          newName: string
          status: string
          arms: { oldComposite: string; oldId: string; oldName: string; newName: string }[]
        }[]
      }[]
    }

  it('writes <path>.json with the old instance, experiment and variation ids and names beside the new names', async () => {
    const outcome = await imp('--defaults', 'defaults.json', '--map', 'map')
    expect(outcome.code).toBe(0)
    const map = await mapJsonOf()
    expect(map.instances).toHaveLength(1)
    expect(map.instances[0]).toMatchObject({ oldName: 'Paywall', newName: 'paywall' })
    const big = map.instances[0]?.experiments.find(
      (experiment) => experiment.oldComposite === 'Big Test-12',
    )
    expect(big).toMatchObject({
      oldId: '12',
      oldName: 'Big Test',
      newName: 'big-test',
      status: 'ready',
    })
    expect(big?.arms).toEqual([
      { oldComposite: 'Control-1', oldId: '1', oldName: 'Control', newName: 'control' },
      { oldComposite: 'Big Button-2', oldId: '2', oldName: 'Big Button', newName: 'big-button' },
    ])
  })

  it('writes <path>.csv with a header, one row per instance, experiment and arm, and the old name-id strings', async () => {
    await imp('--defaults', 'defaults.json', '--map', 'map')
    const lines = (await readFile(join(h.dir, 'map.csv'), 'utf8')).trimEnd().split('\n')
    expect(lines[0]).toBe(
      'kind,old_instance,old_experiment_id,old_experiment_name,old_variation_id,old_variation_name,old_composite,new_instance,new_experiment,new_arm,status,seed,counts,shares',
    )
    expect(lines).toContain('"instance","Paywall","","","","","","paywall","","","ready","","",""')
    expect(lines).toContain(
      '"experiment","Paywall","12","Big Test","","","Big Test-12","paywall","big-test","","ready","17","6001/3999","60.01/39.99"',
    )
    expect(lines).toContain(
      '"arm","Paywall","12","Big Test","2","Big Button","Big Button-2","paywall","big-test","big-button","ready","","",""',
    )
    // 1 instance + 4 experiments + 8 arms.
    expect(lines).toHaveLength(1 + 1 + 4 + 8)
  })

  it('strips a .json or .csv the path ends in, so the two files sit side by side', async () => {
    await imp('--defaults', 'defaults.json', '--map', 'out.csv')
    expect((await mapJsonOf('out')).instances).toHaveLength(1)
  })

  it('records what an --apply did in the map, not only what a dry run planned', async () => {
    await imp('--defaults', 'defaults.json', '--apply', '--map', 'done')
    const map = await mapJsonOf('done')
    expect(map.instances[0]?.status).toBe('created')
    expect(
      map.instances[0]?.experiments.every((experiment) => experiment.status === 'created'),
    ).toBe(true)
  })

  it('lists experiments that were not imported too, with the names they would have had', async () => {
    await imp('--map', 'nodefault')
    const map = await mapJsonOf('nodefault')
    expect(map.instances[0]?.status).toBe('skipped')
    expect(map.instances[0]?.experiments.map((experiment) => experiment.newName).sort()).toEqual([
      'big-test',
      'draft-idea',
      'earlier-test',
      'old-one',
    ])
  })

  it('never overwrites a map: it refuses before reading anything, naming the file', async () => {
    await writeFile(join(h.dir, 'map.csv'), 'mine')
    const callsBefore = h.fake.calls.length
    const outcome = await imp('--defaults', 'defaults.json', '--map', 'map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('already exists')
    expect(outcome.stderr).toContain('the map never overwrites')
    expect(h.fake.calls).toHaveLength(callsBefore)
    expect(await readFile(join(h.dir, 'map.csv'), 'utf8')).toBe('mine')
    await expect(readFile(join(h.dir, 'map.json'), 'utf8')).rejects.toThrow()
  })

  it('says a map path in a folder that is not there is a usage error before anything is read or written, even with --apply', async () => {
    const callsBefore = h.fake.calls.length
    const outcome = await imp(
      '--defaults',
      'defaults.json',
      '--apply',
      '--map',
      'no/such/folder/map',
    )
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('is not there or is not a folder')
    expect(h.fake.calls).toHaveLength(callsBefore)
    expect(puts()).toEqual([])
    expect(h.fake.stored('new/paywall.json')).toBeUndefined()
  })

  it('says a map path whose folder is a file is the same usage error', async () => {
    await writeFile(join(h.dir, 'afile'), 'x')
    const outcome = await imp('--defaults', 'defaults.json', '--map', 'afile/map')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain('is not there or is not a folder')
  })

  it('leaves no empty map file behind when the run ends without a report', async () => {
    await h.write('broken.json', '{')
    const outcome = await imp('--defaults', 'broken.json', '--map', 'gone')
    expect(outcome.code).toBe(1)
    await expect(readFile(join(h.dir, 'gone.json'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(h.dir, 'gone.csv'), 'utf8')).rejects.toThrow()
  })

  it('leaves the other file alone when only one of the two exists, and creates neither', async () => {
    await writeFile(join(h.dir, 'half.json'), 'mine')
    const outcome = await imp('--defaults', 'defaults.json', '--map', 'half')
    expect(outcome.code).toBe(64)
    expect(await readFile(join(h.dir, 'half.json'), 'utf8')).toBe('mine')
    await expect(readFile(join(h.dir, 'half.csv'), 'utf8')).rejects.toThrow()
  })

  it('writes the map in a folder that exists', async () => {
    await mkdir(join(h.dir, 'out'))
    const outcome = await imp('--defaults', 'defaults.json', '--map', 'out/map')
    expect(outcome.code).toBe(0)
    expect((await mapJsonOf('out/map')).instances).toHaveLength(1)
  })

  it('guards a CSV cell a spreadsheet would read as a formula, and keeps the exact value in the JSON', async () => {
    seedOld(h, 'old/', 'Formulas', {
      experiments: [
        {
          name: '=SUM(A1)',
          id: 1,
          control: oldArm('+cmd', 1, {}),
          variations: [oldArm('@x', 2, {})],
        },
      ],
    })
    await defaults({ Formulas: {} })
    await imp('--defaults', 'defaults.json', '--map', 'f')
    const csv = await readFile(join(h.dir, 'f.csv'), 'utf8')
    expect(csv).toContain('"\'=SUM(A1)"')
    expect(csv).toContain('"\'+cmd"')
    expect(csv).toContain('"\'@x"')
    const map = await mapJsonOf('f')
    const formulas = map.instances.find((instance) => instance.oldName === 'Formulas')
    expect(formulas?.experiments[0]?.oldName).toBe('=SUM(A1)')
  })

  it('quotes a cell that holds a quote or a comma', async () => {
    seedOld(h, 'old/', 'Quotes', {
      experiments: [
        {
          name: 'Say "hi", then go',
          id: 1,
          control: oldArm('A', 1, {}),
          variations: [oldArm('B', 2, {})],
        },
      ],
    })
    await defaults({ Quotes: {} })
    await imp('--defaults', 'defaults.json', '--map', 'q')
    expect(await readFile(join(h.dir, 'q.csv'), 'utf8')).toContain('"Say ""hi"", then go"')
  })
})

describe('import: text from the old store is made safe to print', () => {
  it('replaces terminal control characters in names, and escapes them in --json', async () => {
    seedOld(h, 'old/', 'Evil\u001b[2JName', {
      experiments: [
        {
          name: 'Title\u001b]0;x\u0007',
          id: 1,
          control: oldArm('A\u001b[31m', 1, {}),
          variations: [oldArm('B', 2, {})],
        },
      ],
    })
    await defaults({ 'Evil\u001b[2JName': {} })
    const text = await imp('--defaults', 'defaults.json')
    const json = await imp('--defaults', 'defaults.json', '--json')
    // eslint-disable-next-line no-control-regex
    expect(text.stdout).not.toMatch(/[\u001b\u0007]/)
    // eslint-disable-next-line no-control-regex
    expect(json.stdout).not.toMatch(/[\u001b\u0007]/)
    expect(text.stdout).toContain("instance 'Evil?[2JName'")
    const report = json.json() as { instances: { oldName: string }[] }
    expect(report.instances[0]?.oldName).toBe('Evil\u001b[2JName')
  })

  it('keeps a control character out of the label', async () => {
    seedOld(h, 'old/', 'Paywall', {
      experiments: [
        {
          name: 'Line\nBreak\u0000Title',
          id: 1,
          control: oldArm('A', 1, {}),
          variations: [oldArm('B', 2, {})],
        },
      ],
    })
    await defaults({ Paywall: {} })
    await imp('--defaults', 'defaults.json', '--apply')
    const experiment = [...(await newState()).values()][0]
    expect(experiment?.label).toBe('Line Break Title')
  })
})
