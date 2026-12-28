/**
 * What a `do:` line and the summary say: a `--skip` is offered only for what it really leaves out,
 * names the live experiment that goes with it, and nothing the folder holds is passed over quietly.
 */
import { OpenChameleon } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { scratchStore } from '@/scratch-store.js'
import { rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
const uncarried = experiment('Short', { splits: [50, 40] })
const unreadable = experiment('Test', { variations: [] })

interface Summed {
  instances: {
    oldName: string
    newName: string
    experiments: { inArchive: boolean; reason?: { message: string } }[]
  }[]
  blockers: { code: string; message: string; action: string }[]
  summary: {
    leftOut: { instance: string; experiment: string | null; code: string; do: string }[]
    liveLeftOut: { instance: string; experiment: string | null; newStoreServes?: string }[]
    renamed: { oldName: string; newName: string }[]
    unread: { path: string; kind: string; do: string }[]
  }
}

let h: Harness
beforeEach(async () => {
  h = await harness()
})
afterEach(async () => {
  await h.cleanup()
})

const run = async (source: string[], ...extra: string[]) =>
  h.run(
    'import',
    ...source,
    ...['--bucket', FAKE_BUCKET, '--prefix', 'new/', '--defaults', 'defaults.json'],
    ...extra,
  )
const imp = (...extra: string[]) =>
  run(['--from-bucket', FAKE_BUCKET, '--from-prefix', 'old/'], ...extra)
const fromDir = (...extra: string[]) => run(['--from-dir', 'old'], ...extra)
const json = async (...extra: string[]) => (await imp('--json', ...extra)).json() as Summed

/** An old bucket with these instances, each with a default. */
async function seed(instances: Record<string, OldInstanceSpec>): Promise<void> {
  h.fake.seed('old/index.json', new TextEncoder().encode('{"activeInstances":[]}'))
  for (const [name, spec] of Object.entries(instances)) seedOld(h, 'old/', name, spec)
  await defaultsFor(Object.keys(instances))
}
const defaultsFor = (names: string[]) =>
  h.write(
    'defaults.json',
    JSON.stringify(Object.fromEntries(names.map((name) => [name, { title: '' }]))),
  )
const tear = (instance: string): void => {
  h.fake.seed(`old/${instance}/archive.json`, new TextEncoder().encode('{'))
}

/** The target holds its own live experiment `mine` under this instance. */
async function theirs(instance: string): Promise<void> {
  const handle = await h.manage(instance, 'new/')
  await handle.createExperiment(
    { name: 'mine' },
    arm('a', { title: 'a' }),
    [arm('b', { title: 'b' })],
    [50, 50],
  )
  await handle.activateExperiment({ name: 'mine' })
}

describe('import: a --skip is offered for what it leaves out, and no more', () => {
  it('names the live experiment a whole instance takes with it', async () => {
    await seed({ p: live('Main') })
    tear('p')
    const { blockers } = await json()
    expect(blockers.map((one) => one.action)).toEqual([
      expect.stringContaining(
        "--skip 'p' (this also leaves out the live 'Main-1': its users get the default)",
      ),
    ])
  })

  it('says so when the live experiment it takes cannot be read', async () => {
    await seed({ p: live('Main'), q: live('Main') })
    h.fake.seed('old/p/index.json', new TextEncoder().encode('{'))
    const { blockers } = await json()
    expect(blockers[0]?.action).toContain(
      "--skip 'p' (this also leaves out the live experiment, which cannot be read: its users get the default)",
    )
  })

  it('names no live experiment where there is none', async () => {
    await seed({ p: { experiments: [experiment('Test')] } })
    await defaultsFor([])
    const { summary } = await json()
    expect(summary.leftOut.map((one) => one.do)).toEqual([expect.stringMatching(/--skip 'p'$/)])
  })

  it('offers no record flag that means a whole instance of that name', async () => {
    await seed({
      web: { experiments: [experiment('x', { splits: [50, 40] })] },
      'web/x-1': live('Main'),
    })
    const { summary } = await json()
    expect(summary.leftOut.map((one) => one.do)).toEqual([
      expect.stringContaining('no --skip names just this record'),
    ])
  })

  const nested = { a: { experiments: [experiment('b/x', { splits: [50, 40] })] } }
  const deeper = { 'a/b': { experiments: [experiment('x', { splits: [50, 40] })] } }

  it('offers no record flag that two experiments could be', async () => {
    await seed({ ...nested, ...deeper })
    const { summary } = await json()
    expect(summary.leftOut.map((one) => one.do)).toEqual([
      expect.stringContaining('no --skip names just this record'),
      expect.stringContaining('no --skip names just this record'),
    ])
  })

  it('refuses a --skip that two experiments could be, naming both', async () => {
    await seed({ ...nested, ...deeper })
    const outcome = await imp('--skip', 'a/b/x-1')
    expect(outcome.code).toBe(64)
    expect(outcome.stderr).toContain("experiment 'b/x-1' of 'a'")
    expect(outcome.stderr).toContain("experiment 'x-1' of 'a/b'")
  })

  it('does not say the archived copy is what is lost when the whole instance is', async () => {
    await seed({
      p: { experiments: [experiment('Test')], archived: [experiment('Test'), uncarried] },
    })
    const alone = await json('--skip', 'p/Test-1')
    expect(JSON.stringify(alone.instances)).toContain('the archived copy is what is lost')
    const whole = await json('--skip', 'p')
    expect(JSON.stringify(whole.instances)).not.toContain('the archived copy')
  })

  it('leaves the index.json record of an unreadable pair blocking, whose copy is left out', async () => {
    await seed({ p: { experiments: [unreadable], archived: [unreadable] } })
    const outcome = await imp('--skip', 'p/Test-1', '--json')
    expect(outcome.code).toBe(1)
    expect((outcome.json() as Summed).summary.leftOut.map((one) => one.code)).toEqual([
      'EXPERIMENT_UNREADABLE',
    ])
  })
})

describe('import: who gets the default', () => {
  it('does not say the default for what the new store serves itself', async () => {
    await seed({ p: live('Main'), q: live('Main') })
    await theirs('p')
    const { blockers } = await json()
    expect(blockers.map((one) => one.action)).toEqual([
      expect.stringContaining(
        "--skip 'p' (this also leaves out the live 'Main-1': 'mine' stays live in the new store)",
      ),
    ])
    const flags = ['--skip', 'p', '--skip', 'q']
    expect((await json(...flags)).summary.liveLeftOut).toEqual([
      { instance: 'p', experiment: 'Main-1', newStoreServes: 'mine' },
      { instance: 'q', experiment: 'Main-1' },
    ])
    const text = (await imp(...flags)).stdout
    expect(text).toContain("their users will get the default\n  'q' 'Main-1'\n")
    expect(text).toContain("which goes on serving:\n  'p' 'Main-1': 'mine'\n")
  })

  it('looks in the new store for an instance that cannot be read and is not left out', async () => {
    await seed({ q: live('Main') })
    h.fake.seed('old/p/index.json', new TextEncoder().encode('{'))
    await theirs('p')
    expect((await json()).blockers[0]?.action).toContain("'mine' stays live in the new store")
  })

  it('says to take a --skip value from --json where the text prints it changed', async () => {
    const hidden = 'p\u200b'
    await seed({ [hidden]: { active: 'Short-1', experiments: [{ ...uncarried, ...running }] } })
    const said = 'take the --skip value from --json'
    expect((await imp()).stdout).toContain(said)
    const [blocker] = (await json()).blockers
    expect(blocker?.action).toContain(`--skip '${hidden}'`)
    expect(blocker?.action).not.toContain(said)
  })

  it('says it of what is left out and of what is not read, too', async () => {
    const hidden = 'p\u200b'
    await writeOldDir(join(h.dir, 'old'), hidden, { ...live('Main'), archived: [uncarried] })
    await defaultsFor([hidden])
    await h.write(join('old', hidden, 'Old-3/Control-1.json'), '{}')
    const lines = (await fromDir()).stdout.split('\n').filter((line) => line.includes('do: '))
    expect(lines).toHaveLength(2)
    for (const line of lines) expect(line).toContain('take the --skip value from --json')
  })

  it('does not say so for a flag printed as it is, whatever else on the line is changed', async () => {
    await seed({ p: { active: 'Short-1', experiments: [{ ...uncarried, ...running }] } })
    expect((await imp()).stdout).not.toContain('from --json')
  })

  it('looks in the new store for a left-out instance that cannot be read, too', async () => {
    await seed({ q: live('Main') })
    h.fake.seed('old/p/index.json', new TextEncoder().encode('{'))
    await theirs('p')
    const { summary } = await json('--skip', 'p')
    expect(summary.liveLeftOut).toEqual([
      { instance: 'p', experiment: null, newStoreServes: 'mine' },
    ])
  })
})

describe('import: names', () => {
  it('lets a valid name keep its key, and lists each renamed instance with a live experiment', async () => {
    await seed({ Paywall: live('Main'), paywall: live('Main'), Quiet: { experiments: [] } })
    const { summary, instances } = await json()
    expect(instances.map((one) => [one.oldName, one.newName])).toEqual([
      ['Paywall', 'paywall-2'],
      ['Quiet', 'quiet'],
      ['paywall', 'paywall'],
    ])
    expect(summary.renamed).toEqual([{ oldName: 'Paywall', newName: 'paywall-2' }])
    expect((await imp()).stdout).toContain("'Paywall' -> getInstance('paywall-2', ...)")
    expect((await json('--skip', 'Paywall')).summary.renamed).toEqual([])
  })

  it('keeps the name of an instance that cannot be read for it', async () => {
    await seed({ Paywall: live('Main') })
    h.fake.seed('old/paywall/index.json', new TextEncoder().encode('{'))
    expect((await json()).instances.find((one) => one.oldName === 'Paywall')?.newName).toBe(
      'paywall-2',
    )
  })

  it('gives every other instance the same name whatever is left out', async () => {
    await seed({ 'Pay Wall': live('Main'), 'pay.wall': live('Main') })
    const { instances } = await json('--skip', 'Pay Wall')
    expect(instances.map((one) => one.newName)).toEqual(['pay-wall', 'pay-wall-2'])
  })

  it('says one of two arms became the second name, whichever of them it was', async () => {
    await seed({
      p: {
        experiments: [
          experiment('Test', {
            control: { name: 'B', id: 1, data: { title: 'a' } },
            variations: [{ name: 'b', id: 2, data: { title: 'b' } }],
          }),
        ],
      },
    })
    expect((await imp()).stdout).toContain("two arms make the key 'b': one became 'b-2'")
  })

  it('reports a folder with files and no index though an instance is inside it', async () => {
    await seed({ 'a/b': live('Main') })
    h.fake.seed('old/a/archive.json', new TextEncoder().encode('{}'))
    const { blockers, instances } = await json()
    expect(blockers.map((one) => one.code)).toEqual(['INSTANCE_MISSING'])
    expect(instances.map((one) => one.oldName).sort()).toEqual(['a', 'a/b'])
  })

  it('counts a live experiment the root index does not list', async () => {
    await seed({})
    seedOld(h, 'old/', 'p', live('Main'))
    h.fake.seed('old/index.json', new TextEncoder().encode('{"activeInstances":[]}'))
    await defaultsFor([])
    expect((await imp()).stdout).toContain('live experiments: 1 in the old store')
  })

  it('says a folder with no index may be something else in the bucket', async () => {
    await seed({ q: live('Main') })
    h.fake.seed('old/new/q/x.json', new TextEncoder().encode('{}'))
    const { blockers } = await json()
    expect(blockers.map((one) => one.code)).toEqual(['INSTANCE_MISSING'])
    expect(blockers[0]?.message).toContain(
      'something else in the same bucket, such as the new store',
    )
    expect(blockers[0]?.action).toContain('not one at all')
  })
})

describe('import: what a folder holds and is not read', () => {
  const put = (path: string) => h.write(join('old', path), '{}')

  beforeEach(async () => {
    await writeOldDir(join(h.dir, 'old'), 'p', {
      ...live('Main'),
      archived: [experiment('Gone')],
    })
    await defaultsFor(['p'])
    // What the old library wrote beside the index, for experiments it lists.
    await put('p/Main-1/Control-1.json')
    await put('p/Gone-1/Control-1.json')
  })

  it('warns of an experiment folder neither file lists, and exits 1 until it is skipped', async () => {
    await put('p/Old-3/Control-1.json')
    const outcome = await fromDir('--apply', '--json')
    expect(outcome.code, outcome.stdout).toBe(1)
    // The rest is written.
    expect(h.fake.stored('new/p.json')).toBeDefined()
    expect((outcome.json() as Summed).summary.unread).toEqual([
      {
        path: 'p/Old-3',
        kind: 'experimentFolder',
        do: expect.stringContaining("accept the loss with --skip 'p/Old-3'") as string,
      },
    ])
    expect((await fromDir()).stdout).toContain(
      "'p/Old-3': files of an experiment that neither index.json nor archive.json lists",
    )
    for (const flag of ['p/Old-3', 'p']) {
      const skipped = await fromDir('--skip', flag, '--json')
      expect(skipped.code, skipped.stdout).toBe(0)
      expect((skipped.json() as Summed).summary.unread).toEqual([])
    }
  })

  it('warns of a symbolic link, which it never follows', async () => {
    await h.write('elsewhere/a.json', '{}')
    await symlink(join(h.dir, 'elsewhere'), join(h.dir, 'old/p/Linked-4'))
    await rm(join(h.dir, 'old/p/archive.json'))
    await symlink(join(h.dir, 'elsewhere/a.json'), join(h.dir, 'old/p/archive.json'))
    await rm(join(h.dir, 'old/p/Gone-1'), { recursive: true })
    const outcome = await fromDir('--json')
    expect(outcome.code).toBe(1)
    expect((outcome.json() as Summed).summary.unread.map((one) => [one.path, one.kind])).toEqual([
      ['p/Linked-4', 'link'],
      ['p/archive.json', 'link'],
    ])
    const skipped = await fromDir('--skip', 'p/Linked-4', '--skip', 'p/archive.json')
    expect(skipped.code, skipped.stdout).toBe(0)
  })

  it('offers no flag for a path that is also an experiment', async () => {
    await rm(join(h.dir, 'old/p/Gone-1'), { recursive: true })
    await symlink(join(h.dir, 'old/p/Main-1'), join(h.dir, 'old/p/Gone-1'))
    const { summary } = (await fromDir('--json')).json() as Summed
    expect(summary.unread[0]?.do).toContain('no --skip names just this')
  })

  it('does not judge the folders of an instance whose archive it cannot read', async () => {
    await h.write('old/p/archive.json', '{')
    const { summary } = (await fromDir('--json')).json() as Summed
    expect(summary.unread).toEqual([])
  })
})

describe('import: a change the library refuses on the copy', () => {
  /** A payload length with which the created experiment fits one document and the live one does not. */
  async function lengthThatFitsOnlyUntilActivation(): Promise<number> {
    const store = scratchStore()
    const chameleon = await OpenChameleon.create({ storage: store })
    const instance = chameleon.getInstance<{ title: string }>('p', { default: { title: '' } })
    const size = async (): Promise<number> => {
      const read = await store.read(instanceKey('p') as string, { maxBytes: 4096 })
      if (!read.ok || read.status !== 'found') throw new Error('no document')
      return read.bytes.length
    }
    const arm = (name: string) => ({ name, data: { title: '' } })
    await instance.createExperiment(
      { name: 'test', label: 'Test' },
      arm('control'),
      [arm('b')],
      [50, 50],
    )
    const empty = await size()
    await chameleon.close()
    // Each character is stored once per arm, so this leaves at most one byte free before activation.
    return Math.floor((1_048_576 - empty) / 2)
  }

  it('is reported as DOCUMENT_TOO_LARGE: an activation can pass the limit the creation fitted', async () => {
    const data = { title: 'x'.repeat(await lengthThatFitsOnlyUntilActivation()) }
    await seed({
      p: {
        active: 'Test-1',
        experiments: [
          experiment('Test', {
            ...running,
            control: { name: 'Control', id: 1, data },
            variations: [{ name: 'B', id: 2, data }],
          }),
        ],
      },
    })
    const { blockers } = await json()
    expect(blockers.map((one) => one.code)).toEqual(['DOCUMENT_TOO_LARGE'])
    // The only flag offered is one that names the instance, and says what goes with it.
    expect(blockers[0]?.action).not.toContain('<old')
    expect(blockers[0]?.action.match(/--skip/g)).toHaveLength(1)
    expect(blockers[0]?.action).toContain("--skip 'p' (this also leaves out the live 'Test-1'")
  })
})
