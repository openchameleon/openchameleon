import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, withoutTimes, type Harness } from '../helpers/harness.js'
import { sdkError } from '../../../s3/tests/helpers/fake-s3-client.js'
import { s3, type S3AdapterOptions } from '@openchameleon/s3'
import { createStorage } from '@/storage.js'
import type { IStorageAdapter, ReadResult } from 'openchameleon/adapter-kit'
import { experimentText } from '@/commands/show.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
})
afterEach(() => h.cleanup())

const arm = (name: string, data: unknown = { n: 1 }) => ({ name, data: data as never })

/** An instance with a live experiment, a draft, a stopped one and an archived one. */
async function seedPaywall(): Promise<void> {
  const handle = await h.manage('paywall')
  await handle.createExperiment(
    { name: 'old-one', label: 'The old one' },
    arm('control'),
    [arm('b')],
    [50, 50],
  )
  await handle.activateExperiment({ name: 'old-one' }, { operator: 'alice' })
  await handle.deactivateExperiment({ name: 'old-one' })
  await handle.createExperiment(
    { name: 'draft-one' },
    arm('control'),
    [arm('b'), arm('c')],
    [50, 25, 25],
  )
  await handle.createExperiment(
    { name: 'live-one', label: 'Live\u202e one' },
    arm('control'),
    [arm('b')],
    undefined,
    {
      continueFrom: 'old-one',
    },
  )
  await handle.activateExperiment({ name: 'live-one' })
  await handle.createExperiment({ name: 'gone-one' }, arm('control'), [arm('b')], [50, 50])
  await handle.archiveExperiment({ name: 'gone-one' })
}

describe('show, for a person', () => {
  it('lists every experiment, live first and archived last, with the archived one marked', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall')
    expect(out.code).toBe(0)
    expect(out.stderr).toBe('')
    expect(withoutTimes(out.stdout)).toBe(
      [
        'paywall: 4 experiments',
        '',
        'live-one  [live]  Live? one',
        '  revision 1 · unit user · continues old-one',
        '  splits: control 50% · b 50%',
        '  created <time> · updated <time> · activated <time> · deactivated never',
        '  history:',
        '    <time>  create  revision 1',
        '    <time>  activate  revision 1',
        '',
        'old-one  [stopped]  The old one',
        '  revision 1 · unit user',
        '  splits: control 50% · b 50%',
        '  created <time> · updated <time> · activated <time> · deactivated <time>',
        '  history:',
        '    <time>  create  revision 1',
        '    <time>  activate  revision 1  by alice',
        '    <time>  deactivate  revision 1',
        '',
        'draft-one  [draft]',
        '  revision 1 · unit user',
        '  splits: control 50% · b 25% · c 25%',
        '  created <time> · updated <time> · activated never · deactivated never',
        '  history:',
        '    <time>  create  revision 1',
        '',
        'gone-one  [archived]',
        '  revision 1 · unit user',
        '  splits: control 50% · b 50%',
        '  created <time> · updated <time> · activated never · deactivated never · archived <time>',
        '  history:',
        '    <time>  create  revision 1',
        '    <time>  archive  revision 1',
      ].join('\n') + '\n',
    )
  })

  it('says so when the instance has no experiments', async () => {
    const handle = await h.manage('empty')
    await handle.createExperiment({ name: 'x' }, arm('control'), [arm('b')], [50, 50])
    await handle.archiveExperiment({ name: 'x' })
    await handle.deleteExperiment({ name: 'x' })
    const out = await h.run('show', 'empty')
    expect(out).toMatchObject({ code: 0, stdout: 'empty: 0 experiments\n' })
  })

  it('writes an operator with a bidirectional control as ?', async () => {
    const handle = await h.manage('ops')
    await handle.createExperiment({ name: 'x' }, arm('control'), [arm('b')], [50, 50], undefined)
    await handle.activateExperiment({ name: 'x' }, { operator: 'eve\u202ex' })
    expect((await h.run('show', 'ops')).stdout).toContain('by eve?x')
  })

  it('reads one instance only: one read of its document, no listing, no write', async () => {
    await seedPaywall()
    h.fake.calls.length = 0
    await h.run('show', 'paywall')
    // The handle, the stored text and the archived experiments all answer from the one read.
    expect(h.fake.calls.map((c) => [c.command, c.input.Key])).toEqual([
      ['GetObject', 'paywall.json'],
    ])
    expect(
      h.fake.calls.some((c) => c.command === 'ListObjectsV2' || c.command === 'PutObject'),
    ).toBe(false)
  })
})

describe('show reads the document once', () => {
  /** A store whose document is `first` on its first read and `later` on every read after it. */
  function changing(first: ReadResult, later: ReadResult): IStorageAdapter {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: h.fake.client })
    let reads = 0
    return { ...real, read: async () => (reads++ === 0 ? first : later) }
  }

  async function documentNow(): Promise<ReadResult> {
    const real = createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: h.fake.client })
    return real.read('paywall.json', { maxBytes: 8 * 1024 * 1024 })
  }

  it('prints one version of the document, never a mix of two', async () => {
    const handle = await h.manage('paywall')
    await handle.createExperiment({ name: 'only-one' }, arm('control'), [arm('b')], [50, 50])
    await handle.activateExperiment({ name: 'only-one' })
    const before = await documentNow()
    await handle.deactivateExperiment({ name: 'only-one' })
    await handle.archiveExperiment({ name: 'only-one' })
    const after = await documentNow()
    const out = await h.runWith(changing(before, after), 'show', 'paywall')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('paywall: 1 experiment\n')
    expect(out.stdout).toContain('only-one  [live]')
    expect(out.stdout).not.toContain('[archived]')
  })

  it('prints the same version in JSON as the one it read', async () => {
    const handle = await h.manage('paywall')
    await handle.createExperiment({ name: 'only-one' }, arm('control'), [arm('b')], [50, 50])
    const before = await documentNow()
    await handle.archiveExperiment({ name: 'only-one' })
    const after = await documentNow()
    const out = await h.runWith(changing(before, after), 'show', 'paywall', '--json')
    expect(out.code).toBe(0)
    const expected = JSON.parse(
      new TextDecoder().decode((before as { bytes: Uint8Array }).bytes),
    ) as unknown
    expect(out.json()).toEqual(expected)
  })
})

describe('show --json', () => {
  it('prints the stored document formatted', async () => {
    await seedPaywall()
    const stored = JSON.parse(new TextDecoder().decode(h.fake.stored('paywall.json'))) as unknown
    const out = await h.run('show', 'paywall', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toEqual(stored)
    // The one bidirectional control in the document (a label) is written as an escape.
    expect(out.stdout).toBe(`${JSON.stringify(stored, null, 2).replace('\u202e', '\\u202e')}\n`)
    expect(out.stdout.split('\n').length).toBeGreaterThan(20)
  })

  it('finds the instance under the environment prefix', async () => {
    await h.config({ dev: { bucket: FAKE_BUCKET, prefix: 'app/' } })
    const handle = await h.manage('paywall', 'app/')
    await handle.createExperiment({ name: 'x' }, arm('control'), [arm('b')], [50, 50])
    expect(h.fake.stored('app/paywall.json')).toBeDefined()
    const out = await h.run('show', 'paywall', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toMatchObject({ formatVersion: 2 })
  })
})

describe('show fails with the documented exit code', () => {
  it('3 when the instance has no document', async () => {
    const out = await h.run('show', 'nothing-here')
    expect(out).toMatchObject({ code: 3, stdout: '' })
    expect(out.stderr).toBe(
      "error: the instance 'nothing-here' has no document in this store: run openchameleon list (NOT_FOUND)\n",
    )
  })

  it('3 in JSON, as an error document on stdout', async () => {
    const out = await h.run('show', 'nothing-here', '--json')
    expect(out.code).toBe(3)
    expect(out.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message:
          "the instance 'nothing-here' has no document in this store: run openchameleon list",
        exitCode: 3,
      },
    })
    expect(out.stderr).toBe('')
  })

  it('1 for an instance name that breaks the name rule', async () => {
    const out = await h.run('show', 'Not_A_Name', '--json')
    expect(out.code).toBe(1)
    expect(out.json()).toMatchObject({ error: { code: 'INVALID_NAME' } })
    expect(h.fake.calls).toEqual([])
  })

  it('4 when the store holds an invalid document', async () => {
    h.fake.seed('broken.json', new TextEncoder().encode('{"formatVersion":2,"experiments":"no"}'))
    const out = await h.run('show', 'broken', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toMatchObject({ error: { code: 'INVALID_DOCUMENT', exitCode: 4 } })
  })

  it('4 when the store holds a document that is not JSON', async () => {
    h.fake.seed('text.json', new TextEncoder().encode('not json'))
    expect((await h.run('show', 'text')).code).toBe(4)
  })

  it('4 when the store refuses access', async () => {
    const client = {
      send: () => Promise.reject(sdkError('AccessDenied', 403)),
    } as unknown as NonNullable<S3AdapterOptions['client']>
    const out = await h.runWith(s3({ bucket: FAKE_BUCKET, client }), 'show', 'paywall', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toMatchObject({ error: { code: 'STORE_ACCESS_DENIED' } })
  })

  it('4 when the bucket cannot be reached', async () => {
    await h.config({ dev: { bucket: 'no-such-bucket' } })
    const out = await h.run('show', 'paywall')
    expect(out.code).toBe(4)
    expect(out.stderr).toBe(
      'error: the store could not be reached or read: check the bucket name and region, or that the folder exists (the file adapter never creates its folder) (STORE_UNREACHABLE)\n',
    )
  })

  it('4 when the document is already over the size limit', async () => {
    h.fake.seed('huge.json', new Uint8Array(1_100_000).fill(32))
    const out = await h.run('show', 'huge', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toMatchObject({ error: { exitCode: 4 } })
  })
})

describe('show prints every stored text without raw controls', () => {
  it('the unit and the label, read from a document', async () => {
    const handle = await h.manage('texts')
    await handle.createExperiment(
      { name: 'x', label: 'L\u202eabel', unit: 'u\u2029nit' },
      arm('control'),
      [arm('b')],
      [50, 50],
    )
    const text = (await h.run('show', 'texts')).stdout
    expect(text).toContain('x  [draft]  L?abel')
    expect(text).toContain('unit u?nit')
    expect(text).not.toMatch(/[\u2029\u202e]/)
  })

  // The library accepts only plain names for an experiment, an arm, `continueFrom` and `with`, so a
  // document that passes it cannot carry these characters there. The calls to `safe` are a second
  // line of defence, tested on an experiment built by hand.
  it('every field the view prints: names, arm names, unit, continues, with and operator', () => {
    const lines = experimentText({
      name: 'n\u202eame',
      label: 'l\u202eabel',
      state: 'live',
      revision: 1,
      unit: 'u\u202enit',
      continueFrom: 'c\u202eont',
      splits: [50, 50],
      control: { name: 'co\u202entrol', data: {} },
      variations: [{ name: 'va\u202eriant', data: {} }],
      createdAt: 't',
      updatedAt: 't',
      activatedAt: null,
      deactivatedAt: null,
      archivedAt: null,
      history: [
        { at: 't', change: 'swap', revision: 1, with: 'w\u202eith', operator: 'o\u202eperator' },
      ],
    } as never)
    const text = lines.join('\n')
    expect(text).not.toMatch(/[\u202e]/)
    expect(lines[0]).toBe('n?ame  [live]  l?abel')
    expect(lines[1]).toBe('  revision 1 \u00b7 unit u?nit \u00b7 continues c?ont')
    expect(lines[2]).toBe('  splits: co?ntrol 50% \u00b7 va?riant 50%')
    expect(text).toContain('with w?ith  by o?perator')
  })
})

/** The names `show` printed, in order: the first line of each experiment block. */
const namesIn = (stdout: string): string[] =>
  stdout
    .split('\n')
    .filter((line) => /^\S.*\s{2}\[/.test(line))
    .map((line) => line.split('  ')[0] as string)

describe('show --state', () => {
  it.each([
    ['live', ['live-one']],
    ['stopped', ['old-one']],
    ['draft', ['draft-one']],
    ['archived', ['gone-one']],
  ])('keeps only the %s experiments', async (state, names) => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--state', state)
    expect(out.code).toBe(0)
    expect(namesIn(out.stdout)).toEqual(names)
    expect(out.stdout.startsWith('paywall: 1 experiment\n')).toBe(true)
  })

  it('refuses a state that is not one of the four (exit 64) and names the four', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--state', 'running')
    expect(out).toMatchObject({ code: 64, stdout: '' })
    expect(out.stderr).toBe(
      'error: --state must be one of live, draft, stopped, archived (USAGE)\n',
    )
  })

  it('refuses a state before it reads the store', async () => {
    h.fake.calls.length = 0
    expect((await h.run('show', 'paywall', '--state', 'Live')).code).toBe(64)
    expect(h.fake.calls).toEqual([])
  })

  it('is refused by the other commands', async () => {
    const out = await h.run('list', '--state', 'live')
    expect(out).toMatchObject({ code: 64 })
    expect(out.stderr).toBe('error: --state is only for show (USAGE)\n')
  })
})

describe('show --search', () => {
  it('matches the name, ignoring case', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--search', 'DRAFT')
    expect(namesIn(out.stdout)).toEqual(['draft-one'])
  })

  it('matches the label, ignoring case', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--search', 'the OLD')
    expect(namesIn(out.stdout)).toEqual(['old-one'])
  })

  it('matches a part of a word and keeps live first, archived last', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--search', 'one')
    expect(namesIn(out.stdout)).toEqual(['live-one', 'old-one', 'draft-one', 'gone-one'])
  })

  it('is refused by the other commands', async () => {
    const out = await h.run('validate', 'x.json', '--search', 'a')
    expect(out).toMatchObject({ code: 64 })
    expect(out.stderr).toBe('error: --search is only for show (USAGE)\n')
  })
})

describe('show --state and --search together', () => {
  it('keeps the experiments that match both', async () => {
    await seedPaywall()
    const both = await h.run('show', 'paywall', '--state', 'stopped', '--search', 'one')
    expect(namesIn(both.stdout)).toEqual(['old-one'])
    const neither = await h.run('show', 'paywall', '--state', 'live', '--search', 'draft')
    expect(neither).toMatchObject({ code: 0, stdout: 'paywall: 0 experiments\n', stderr: '' })
  })
})

describe('show with no match', () => {
  it('prints a count of 0 and exits 0', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--search', 'zebra')
    expect(out).toMatchObject({ code: 0, stdout: 'paywall: 0 experiments\n', stderr: '' })
  })
})

describe('show <instance> <experiment>', () => {
  it('prints that experiment only', async () => {
    await seedPaywall()
    const all = await h.run('show', 'paywall')
    const out = await h.run('show', 'paywall', 'old-one')
    expect(out.code).toBe(0)
    expect(
      out.stdout.startsWith('paywall: 1 experiment\n\nold-one  [stopped]  The old one\n'),
    ).toBe(true)
    expect(namesIn(out.stdout)).toEqual(['old-one'])
    // Its lines are the ones the whole listing prints for it.
    expect(all.stdout).toContain(out.stdout.split('\n\n')[1] as string)
  })

  it('finds an archived experiment too', async () => {
    await seedPaywall()
    expect(namesIn((await h.run('show', 'paywall', 'gone-one')).stdout)).toEqual(['gone-one'])
  })

  it('exits 3 for a name that is not there and lists the instance experiments', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', 'nope')
    expect(out).toMatchObject({ code: 3, stdout: '' })
    expect(out.stderr).toBe(
      "error: the instance 'paywall' has no experiment named 'nope' (it has 'live-one', 'old-one', 'draft-one', 'gone-one') (NOT_FOUND)\n",
    )
  })

  it('lists at most 20 names in the not-found message, then how many more', async () => {
    const handle = await h.manage('big')
    for (let i = 0; i < 23; i += 1) {
      const name = `e${String(i).padStart(2, '0')}`
      await handle.createExperiment({ name }, arm('control'), [arm('b')], [50, 50])
    }
    const out = await h.run('show', 'big', 'nope')
    expect(out.code).toBe(3)
    const listed = Array.from({ length: 20 }, (_, i) => `'e${String(i).padStart(2, '0')}'`)
    expect(out.stderr).toBe(
      `error: the instance 'big' has no experiment named 'nope' (it has ${listed.join(', ')} and 3 more) (NOT_FOUND)\n`,
    )
  })

  it('lists exactly 20 names with no count after them', async () => {
    const handle = await h.manage('twenty')
    for (let i = 0; i < 20; i += 1) {
      const name = `e${String(i).padStart(2, '0')}`
      await handle.createExperiment({ name }, arm('control'), [arm('b')], [50, 50])
    }
    const out = await h.run('show', 'twenty', 'nope')
    expect(out.code).toBe(3)
    const listed = Array.from({ length: 20 }, (_, i) => `'e${String(i).padStart(2, '0')}'`)
    expect(out.stderr).toBe(
      `error: the instance 'twenty' has no experiment named 'nope' (it has ${listed.join(', ')}) (NOT_FOUND)\n`,
    )
  })

  it('refuses a name together with --search (exit 64)', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', 'old-one', '--search', 'old')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe(
      'error: an experiment name cannot be combined with --state or --search (USAGE)\n',
    )
  })

  it('refuses a name together with a filter (exit 64)', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', 'old-one', '--state', 'stopped')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe(
      'error: an experiment name cannot be combined with --state or --search (USAGE)\n',
    )
  })

  it('refuses a third argument', async () => {
    expect((await h.run('show', 'paywall', 'a', 'b')).code).toBe(64)
  })
})

describe('show --json, narrowed', () => {
  const stored = (): { formatVersion: number; experiments: { name: string }[] } =>
    JSON.parse(new TextDecoder().decode(h.fake.stored('paywall.json')))

  it('is the stored document, unchanged, with no name and no filter', async () => {
    await seedPaywall()
    expect((await h.run('show', 'paywall', '--json')).json()).toEqual(stored())
  })

  it('keeps the document shape with the experiments cut to a filter', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', '--state', 'archived', '--json')
    const document = out.json() as ReturnType<typeof stored>
    expect(document).toEqual({
      ...stored(),
      experiments: stored().experiments.filter((e) => e.name === 'gone-one'),
    })
  })

  it('keeps the document shape with the experiments cut to one name', async () => {
    await seedPaywall()
    const document = (await h.run('show', 'paywall', 'live-one', '--json')).json() as ReturnType<
      typeof stored
    >
    expect(document.formatVersion).toBe(stored().formatVersion)
    expect(document.experiments.map((e) => e.name)).toEqual(['live-one'])
  })

  it('has an empty experiments list when nothing matches', async () => {
    await seedPaywall()
    const document = (await h.run('show', 'paywall', '--search', 'zebra', '--json')).json()
    expect(document).toEqual({ ...stored(), experiments: [] })
  })

  it('reports an unknown name as an error document with exit 3', async () => {
    await seedPaywall()
    const out = await h.run('show', 'paywall', 'nope', '--json')
    expect(out.code).toBe(3)
    expect(out.json()).toMatchObject({ error: { code: 'NOT_FOUND', exitCode: 3 } })
  })

  it('reports a bad state as an error document with exit 64', async () => {
    const out = await h.run('show', 'paywall', '--state', 'x', '--json')
    expect(out.code).toBe(64)
    expect(out.json()).toMatchObject({ error: { code: 'USAGE', exitCode: 64 } })
  })

  it('shows counts finer than whole percentages exactly, never rounded', () => {
    const lines = experimentText({
      name: 'n',
      state: 'draft',
      revision: 1,
      unit: 'user',
      splits: [50.01, 49.99],
      control: { name: 'control', data: {} },
      variations: [{ name: 'b', data: {} }],
      createdAt: 't',
      updatedAt: 't',
      activatedAt: null,
      deactivatedAt: null,
      archivedAt: null,
      history: [],
    } as never)
    expect(lines[2]).toBe('  splits: control 50.01% \u00b7 b 49.99%')
  })
})
