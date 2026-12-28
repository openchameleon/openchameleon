/** An instance the import cannot take is refused by name, and --skip gets the run past it. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, overSize, seedOld, type OldExperimentSpec } from '../helpers/old-bucket.js'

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
  blockers: { instance: string; experiment: string | null; code: string; action: string }[]
  instances: { oldName: string; status: string; experiments: { oldKey: string }[] }[]
  summary: { leftOut: { experiment: string; code: string; do: string }[] }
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
  it('a live experiment whose translations would multiply past the limit', async () => {
    seedOld(h, 'old/', 'p', {
      active: 'Test-1',
      experiments: [experiment({ name: 'Also' }), overSize('Test', running)],
    })
    const { instances } = (await imp('--json')).json() as Summed
    expect(instances.map((one) => [one.oldName, one.status])).toEqual([
      ['p', 'skipped'],
      ['q', 'ready'],
    ])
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

describe('import: an experiment nobody is in whose translations are past the limit', () => {
  const stopped = { activations: { [String(T.activated)]: T.deactivated } }

  // Experiments are taken in the order of their names, so these stand before and after the live one.
  it.each([
    ['Alpha', 'Beta'],
    ['Yak', 'Zulu'],
    ['Alpha', 'Zulu'],
    ['Zulu', 'Alpha'],
  ])('leaves the live one to be written: %s archived, %s stopped', async (old, halted) => {
    seedOld(h, 'old/', 'p', {
      active: 'Test-1',
      experiments: [overSize(halted, stopped), experiment()],
      archived: [overSize(old)],
    })
    const first = await imp('--apply', '--json')
    expect(first.code, first.stdout).toBe(1)
    const { blockers, instances, summary } = first.json() as Summed
    expect(blockers).toEqual([])
    const names = [`${old}-1`, `${halted}-1`].sort()
    expect(summary.leftOut.map((one) => [one.experiment, one.code])).toEqual(
      names.map((name) => [name, 'DOCUMENT_TOO_LARGE']),
    )
    expect(instances[0]?.experiments.map((one) => one.oldKey)).toEqual([...names, 'Test-1'].sort())
    expect(new TextDecoder().decode(h.fake.stored('new/p.json'))).toContain('"activate"')

    const flags = summary.leftOut.flatMap((one) => [
      '--skip',
      /--skip '([^']*)'/.exec(one.do)?.[1] ?? '',
    ])
    const followed = await imp('--apply', ...flags)
    expect(followed.code, followed.stdout).toBe(0)
  })
})
