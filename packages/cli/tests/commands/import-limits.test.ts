/** An instance the import cannot take is refused by name, and --skip gets the run past it. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld, type OldExperimentSpec } from '../helpers/old-bucket.js'

const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }

const experiment = (more: Partial<OldExperimentSpec> = {}): OldExperimentSpec => ({
  name: 'Test',
  id: 1,
  control: { name: 'Control', id: 1, data: { title: 'a' } },
  variations: [{ name: 'B', id: 2, data: { title: 'b' } }],
  splits: [50, 50],
  ...running,
  ...more,
})

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.write('defaults.json', JSON.stringify({ p: { title: '' }, q: { title: '' } }))
  h.fake.seed('old/index.json', new TextEncoder().encode('{"activeInstances":[]}'))
  seedOld(h, 'old/', 'q', { active: 'Test-1', experiments: [experiment()] })
})
afterEach(() => h.cleanup())

interface Summed {
  blockers: { instance: string; code: string; action: string }[]
}

const imp = (...extra: string[]) =>
  h.run(
    'import',
    ...['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/'],
    ...['--bucket', FAKE_BUCKET, '--prefix', 'new/', '--defaults', 'defaults.json'],
    ...extra,
  )

/** The run stops on `p` alone with this code, and skipping `p` lets `q` be written. */
async function refusedThenSkipped(code: string): Promise<void> {
  const stopped = await imp('--apply', '--json')
  expect(stopped.code, stopped.stdout).toBe(1)
  const { blockers } = stopped.json() as Summed
  expect(blockers.map((one) => [one.instance, one.code])).toEqual([['p', code]])
  expect(blockers[0]?.action).toContain("--skip 'p'")
  expect(h.fake.stored('new/q.json')).toBeUndefined()
  const skipped = await imp('--apply', '--skip', 'p')
  expect(skipped.code, skipped.stdout).toBe(0)
  expect(h.fake.stored('new/q.json')).toBeDefined()
}

describe('import: an instance that cannot be taken', () => {
  it('translations that would multiply past the limit', async () => {
    const list = Array.from({ length: 1000 }, () => 1)
    const locales = Object.fromEntries(
      Array.from({ length: 600 }, (_, i) => [`en-x-l${i}`, { '0': 'z' }]),
    )
    seedOld(h, 'old/', 'p', {
      active: 'Test-1',
      experiments: [
        experiment({
          control: { name: 'Control', id: 1, data: ['a'] },
          variations: [{ name: 'B', id: 2, data: list }],
          translations: { 'Control-1': locales },
        }),
      ],
    })
    await refusedThenSkipped('DOCUMENT_TOO_LARGE')
  })

  it('a file nested too deep', async () => {
    seedOld(h, 'old/', 'p', { active: 'Test-1', experiments: [experiment()] })
    const text = new TextDecoder().decode(h.fake.stored('old/p/index.json'))
    const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`
    h.fake.seed('old/p/index.json', new TextEncoder().encode(text.replaceAll('"b"', deep)))
    await refusedThenSkipped('INDEX_UNREADABLE')
  })

  it('a live translation under a tag too long to be served', async () => {
    const tag = `en-x-${'aaaaaaaa-'.repeat(4)}b`
    seedOld(h, 'old/', 'p', {
      active: 'Test-1',
      experiments: [experiment({ translations: { 'Control-1': { [tag]: { title: 'z' } } } })],
    })
    await refusedThenSkipped('PAYLOAD_DIFFERS')
  })
})
