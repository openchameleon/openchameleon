/**
 * The proof made on every run must not believe the converter: here the converter is broken on
 * purpose, and every break has to stop the run with nothing written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Build from '@/import/build.js'
import type * as ReadOld from '@/import/read-old.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld, type OldExperimentSpec, type OldInstanceSpec } from '../helpers/old-bucket.js'

interface Arm {
  name: string
  data: unknown
  locales: Record<string, unknown>
}
interface Document {
  experiments: { seed: number; splits: number[]; control: Arm; variations: Arm[] }[]
}

const sabotage = vi.hoisted(() => ({
  /** Changes the finished document of the instance `paywall`. */
  document: undefined as ((document: unknown) => void) | undefined,
  /** An instance the converter's read loses. */
  drop: undefined as string | undefined,
}))

vi.mock('@/import/build.js', async (original) => {
  const real = await original<typeof Build>()
  return {
    ...real,
    buildDocument: async (input: Parameters<typeof real.buildDocument>[0]) => {
      const built = await real.buildDocument(input)
      if (sabotage.document === undefined || input.instance !== 'paywall') return built
      const document = JSON.parse(new TextDecoder().decode(built.bytes)) as unknown
      sabotage.document(document)
      return { ...built, bytes: new TextEncoder().encode(JSON.stringify(document)) }
    },
  }
})

vi.mock('@/import/read-old.js', async (original) => {
  const real = await original<typeof ReadOld>()
  return {
    ...real,
    readOldStore: async (source: Parameters<typeof real.readOldStore>[0]) => {
      const store = await real.readOldStore(source)
      return { ...store, instances: store.instances.filter((i) => i.old.folder !== sabotage.drop) }
    },
  }
})

const spec: OldInstanceSpec = {
  active: 'Test-1',
  experiments: [
    {
      name: 'Test',
      id: 1,
      control: { name: 'Control', id: 1, data: { title: 'a' } },
      variations: [{ name: 'B', id: 2, data: { title: 'b' } }],
      splits: [50, 50],
      translations: {
        'Control-1': { es: { title: 'hola' } },
        'B-2': { es: { title: 'adios' } },
      },
      activatedAt: T.activated,
      activations: { [String(T.activated)]: null },
    },
  ],
}

let h: Harness
beforeEach(async () => {
  h = await harness()
  seedOld(h, 'old/', 'paywall', spec)
  seedOld(h, 'old/', 'search', spec)
  const value = { title: '' }
  await h.write('defaults.json', JSON.stringify({ paywall: value, search: value }))
})
afterEach(async () => {
  sabotage.document = undefined
  sabotage.drop = undefined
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
const live = (document: unknown) =>
  (document as Document).experiments[0] as Document['experiments'][number]

describe('import: the proof on every run', () => {
  it('passes an honest conversion and says what it proved', async () => {
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(0)
    expect(outcome.stdout).toContain('proof: 2 live in the old store, 2 proven, 0 left out')
    expect(outcome.stdout).toContain('every text id of 1 to 256 bytes')
  })

  it.each<[string, string, (document: unknown) => void]>([
    [
      'the seed of one instance of two is off by one',
      'ASSIGNMENT_DIFFERS',
      (d) => (live(d).seed += 1),
    ],
    [
      'the counts are off by one bucket',
      'ASSIGNMENT_DIFFERS',
      (d) => (live(d).splits = [5000, 5000]),
    ],
    [
      'two arms have each other’s payload',
      'PAYLOAD_DIFFERS',
      (d) => {
        const { control, variations } = live(d)
        const other = variations[0] as Arm
        ;[control.data, other.data] = [other.data, control.data]
      },
    ],
    [
      'a locale is lost',
      'PAYLOAD_DIFFERS',
      (d) => {
        const { control, variations } = live(d)
        for (const arm of [control, ...variations]) delete arm.locales.es
      },
    ],
  ])('writes nothing when %s', async (_, code, change) => {
    sabotage.document = change
    for (const flags of [[], ['--apply']]) {
      const outcome = await imp(...flags)
      expect(outcome.code, outcome.stdout).toBe(1)
      expect(outcome.stdout).toContain(`(${code})`)
      expect(outcome.stdout).toContain('2 live in the old store, 1 proven')
    }
    expect(puts()).toEqual([])
  })

  it('writes nothing when the document has an arm the old experiment did not', async () => {
    sabotage.document = (d) => {
      const experiment = live(d)
      // Nobody is put in it, so every position still gets the arm it had.
      experiment.variations.push({ ...structuredClone(experiment.variations[0] as Arm), name: 'c' })
      experiment.splits.push(0)
    }
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(1)
    expect(outcome.stdout).toContain('the arms are not the same number')
    expect(puts()).toEqual([])
  })

  it('writes nothing for another seed even where one arm holds every position', async () => {
    seedOld(h, 'old/', 'paywall', {
      ...spec,
      experiments: [{ ...(spec.experiments[0] as OldExperimentSpec), splits: [100, 0] }],
    })
    sabotage.document = (d) => (live(d).seed += 1)
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(1)
    expect(outcome.stdout).toContain('the new seed does not hash as the old one did')
    expect(puts()).toEqual([])
  })

  it('writes nothing when an instance is lost while reading', async () => {
    sabotage.drop = 'search'
    const outcome = await imp('--apply')
    expect(outcome.code, outcome.stdout).toBe(1)
    expect(outcome.stdout).toContain('(LIVE_NOT_PROVEN)')
    expect(puts()).toEqual([])
  })
})
