/**
 * "Moving one instance at a time" in the migration guide, followed from start to end: the commands
 * and the function that picks a library are taken from the page, and users keep their arms.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenChameleon, type Logger } from 'openchameleon'
import { oldArmIndex } from '@/import/old-assign.js'
import { createStorage } from '@/storage.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, oldFiles, seedOld } from '../helpers/old-bucket.js'

const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
const IDS = Array.from({ length: 1000 }, (_, i) => `person${i}@example.com`)
const INSTANCES = { paywall: 41, checkout: 299 } as const
type Name = keyof typeof INSTANCES

interface Libraries {
  readonly moved: Set<string>
  readonly fromLibraryOf: <T>(
    instance: string,
    library: { old: () => T; openchameleon: () => T },
  ) => T
}

async function section(): Promise<string> {
  const url = new URL('../../../../guide/migrating-from-aws-chameleon.md', import.meta.url)
  const page = await readFile(url, 'utf8')
  const start = page.indexOf('\n## Moving one instance at a time\n')
  expect(start, 'the guide has the section').toBeGreaterThan(-1)
  return page.slice(start + 1, page.indexOf('\n## ', start + 1))
}

const blocks = (text: string, language: string): string[] =>
  [...text.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, 'g'))].map(
    (found) => found[1] as string,
  )

const subsection = (text: string, heading: string): string => {
  const start = text.indexOf(`\n### ${heading}\n`)
  expect(start, heading).toBeGreaterThan(-1)
  const end = text.indexOf('\n### ', start + 1)
  return text.slice(start, end === -1 ? undefined : end)
}

/** The words of each `npx openchameleon` command under a heading, with the test's bucket for theirs. */
const commands = (text: string, heading: string): string[][] =>
  blocks(subsection(text, heading), 'sh')
    .map((block) => block.replaceAll('\\\n', ' ').trim().split(/\s+/))
    .filter((words) => words[0] === 'npx')
    .map((words) => words.slice(2).map((word) => (word === 'old-experiments' ? FAKE_BUCKET : word)))

let h: Harness
let folder: string
let libraries: Libraries
let text: string
let init: string[]
/** The dry run, the check, the write and the listing. */
let steps: string[][]

beforeEach(async () => {
  h = await harness()
  folder = await mkdtemp(join(tmpdir(), 'oc-one-at-a-time-'))
  text = await section()
  init = commands(text, 'Before the first instance')[0] as string[]
  steps = commands(text, 'The steps for one instance')
  const path = join(folder, 'libraries.ts')
  await writeFile(path, blocks(text, 'ts')[0] as string)
  libraries = (await import(/* @vite-ignore */ pathToFileURL(path).href)) as Libraries
  libraries.moved.clear()
  for (const [name, hashSeed] of Object.entries(INSTANCES)) {
    seedOld(h, '', name, {
      hashSeed,
      active: 'Test-1',
      experiments: [
        {
          name: 'Test',
          id: 1,
          control: { name: 'Control', id: 1, data: { layout: 'classic' } },
          variations: [{ name: 'New', id: 2, data: { layout: 'new' } }],
          splits: [50, 50],
          activations: { [String(T.activated)]: null },
          activatedAt: T.activated,
        },
      ],
    })
  }
  await h.config({ production: { bucket: FAKE_BUCKET } })
  seedOld(h, '', 'search', { experiments: [] })
  await h.write(
    'defaults.json',
    JSON.stringify({ paywall: { layout: 'classic' }, checkout: { layout: 'classic' } }),
  )
  await h.write('ids-paywall.txt', IDS.join('\n'))
})
afterEach(async () => {
  await h.cleanup()
  await rm(folder, { recursive: true, force: true })
})

const run = async (words: readonly string[], code = 0): Promise<string> => {
  const outcome = await h.run(...words)
  expect(outcome.code, `${words.join(' ')}\n${outcome.stdout}${outcome.stderr}`).toBe(code)
  return outcome.stdout
}

/** The page's command for `paywall`, or the same for another instance. */
const forInstance = (words: readonly string[], name: Name): string[] =>
  words.map((word) => word.replaceAll('paywall', name))

/** The steps of the page, then the switch. */
async function follow(name: Name): Promise<void> {
  await h.write(`ids-${name}.txt`, IDS.join('\n'))
  const [dry, check, apply, list] = steps.map((words) => forInstance(words, name))
  for (const words of [dry, check, apply]) await run(words as string[])
  // Just before the switch the page runs the check again.
  expect(await run(check as string[])).toContain('to be written: 0 experiments in 0 instances')
  expect(await run(list as string[])).toContain(name)
  libraries.moved.add(name)
}

/** What the old library serves, read from the old bucket. */
function oldServes(name: Name): (id: string) => string {
  const index = JSON.parse(new TextDecoder().decode(h.fake.stored(`${name}/index.json`))) as {
    activeExperiment: string
    hashSeed: number
    experiments: Record<
      string,
      {
        splits: number[]
        control: { data: { layout: string } }
        variations: { data: { layout: string } }[]
      }
    >
  }
  const live = index.experiments[index.activeExperiment]
  const arms = [live?.control, ...(live?.variations ?? [])].map((one) => one?.data.layout as string)
  return (id) =>
    arms[oldArmIndex(id, arms.length, live?.splits ?? [], index.hashSeed) as number] as string
}

/** The layout every id gets, from whichever library the page's function picks. */
async function served(name: Name): Promise<string[]> {
  const chameleon = await OpenChameleon.create({
    storage: createStorage({ bucket: FAKE_BUCKET, prefix: 'live/' }, { client: h.fake.client }),
    logger: SILENT,
    onExposure: () => undefined,
  })
  const old = oldServes(name)
  try {
    return IDS.map((id) =>
      libraries.fromLibraryOf(name, {
        old: () => old(id),
        openchameleon: () => {
          const instance = chameleon.getInstance<{ layout: string }>(name, {
            default: { layout: 'none' },
          })
          return instance.getVariation(id).data.layout
        },
      }),
    )
  } finally {
    await chameleon.close()
  }
}

/** The old library's owner changes the split of the running experiment. */
function changeSplit(name: Name): void {
  const index = new TextDecoder().decode(h.fake.stored(`${name}/index.json`))
  h.fake.seed(`${name}/index.json`, new TextEncoder().encode(index.replace('[50,50]', '[70,30]')))
}

/** The old library's owner starts another experiment in place of the running one. */
function changeOld(name: Name): void {
  const experiment = (title: string, splits: number[], more: object) => ({
    name: title,
    id: 1,
    control: { name: 'Control', id: 1, data: { layout: 'classic' } },
    variations: [{ name: 'New', id: 2, data: { layout: 'new' } }],
    splits,
    ...more,
  })
  const files = oldFiles(name, {
    hashSeed: INSTANCES[name],
    active: 'Next-1',
    experiments: [
      experiment('Test', [50, 50], { activations: { [String(T.activated)]: T.deactivated } }),
      experiment('Next', [20, 80], {
        activations: { [String(T.activatedAgain)]: null },
        activatedAt: T.activatedAgain,
      }),
    ],
  })
  for (const [key, content] of Object.entries(files)) {
    h.fake.seed(key, new TextEncoder().encode(content))
  }
}

const mapped = async (): Promise<string[]> => {
  const map = JSON.parse(await readFile(join(h.dir, 'migration.json'), 'utf8')) as {
    instances: { oldName: string; status: string }[]
  }
  return map.instances.map((one) => `${one.oldName}:${one.status}`)
}

describe('the guide: moving one instance at a time', () => {
  it('gives --map on every run of the import, and --apply on one', () => {
    const imports = steps.slice(0, 3)
    expect(imports.every((words) => words[0] === 'import' && words.includes('--map'))).toBe(true)
    expect(imports.map((words) => words.includes('--apply'))).toEqual([false, false, true])
  })

  it('keeps every user in their arm, whichever instance moves first', async () => {
    await run(init)
    const before = { paywall: await served('paywall'), checkout: await served('checkout') }
    expect(new Set(before.paywall).size).toBe(2)

    await follow('checkout')
    expect(await served('checkout')).toEqual(before.checkout)
    expect(h.fake.stored('live/paywall.json')).toBeUndefined()
    expect(await served('paywall')).toEqual(before.paywall)

    // The second instance adds to the map the first one made.
    await follow('paywall')
    expect(await served('paywall')).toEqual(before.paywall)
    expect(await mapped()).toEqual(['checkout:alreadyImported', 'paywall:alreadyImported'])
  })

  it('goes back, deletes the one document and moves the changed instance again', async () => {
    await run(init)
    await follow('checkout')
    await follow('paywall')
    const before = await served('paywall')

    libraries.moved.delete('paywall')
    changeOld('paywall')
    const old = await served('paywall')
    expect(old).not.toEqual(before)

    // The first document is in the way, and the report does not send the operator elsewhere.
    const stopped = await run(forInstance(steps[2] as string[], 'paywall'), 1)
    expect(stopped).not.toMatch(/new (empty )?prefix/i)
    await run(commands(text, 'To move it again')[0] as string[])
    h.fake.remove('live/paywall.json')

    const checkout = h.fake.stored('live/checkout.json')
    await follow('paywall')
    expect(await served('paywall')).toEqual(old)
    expect(h.fake.stored('live/checkout.json')).toEqual(checkout)
    expect(await mapped()).toEqual(['checkout:alreadyImported', 'paywall:alreadyImported'])
  })

  it('is refused after an edited split, as the page says of step 5', async () => {
    await run(init)
    await follow('checkout')
    changeSplit('checkout')
    const again = await run(forInstance(steps[2] as string[], 'checkout'), 1)
    expect(again).toContain('EXPERIMENT_EXISTS')
    expect(subsection(text, 'The steps for one instance')).toContain('EXPERIMENT_EXISTS')
    expect(subsection(text, 'The steps for one instance')).toContain('To move it again')
  })

  it('lists with its script every instance that has not moved', async () => {
    await run(init)
    await follow('checkout')
    await follow('paywall')
    // Gone back: the map still says `created`, and its document is deleted.
    h.fake.remove('live/paywall.json')
    expect(await notMoved(['checkout', 'paywall'])).toEqual(['paywall', 'search'])
  })

  it('lists an instance the application no longer serves from the new store', async () => {
    await run(init)
    await follow('checkout')
    await follow('paywall')
    expect(await notMoved(['checkout'])).toEqual(['paywall', 'search'])
  })

  it('lists an instance that was only tried', async () => {
    await run(init)
    await follow('checkout')
    await run(steps[0] as string[])
    expect(await notMoved(['checkout', 'paywall'])).toEqual(['paywall', 'search'])
  })
})

/** The script of "When the old library can go", with `app` for the list in the application. */
async function notMoved(app: readonly string[]): Promise<string[]> {
  const [dry, list] = commands(text, 'When the old library can go') as [string[], string[]]
  // The page redirects each command to a file.
  const saved = async (words: string[], file: string) => {
    const outcome = await h.run(...words.slice(0, words.indexOf('>')))
    await h.write(file, outcome.stdout)
  }
  await saved(dry, 'every-instance.json')
  await saved(list, 'new-store.json')
  const script = blocks(subsection(text, 'When the old library can go'), 'sh').at(-1) as string
  const program = /'([\s\S]*)' every-instance\.json/.exec(
    script.split('--argjson app')[1] as string,
  )
  const filter = (program?.[1] as string).split("' '").at(-1) as string
  const { stdout } = await promisify(execFile)(
    'jq',
    [
      '-r',
      ...['--slurpfile', 'map', 'migration.json'],
      ...['--slurpfile', 'new', 'new-store.json'],
      ...['--argjson', 'app', JSON.stringify(app)],
      filter,
      'every-instance.json',
    ],
    { cwd: h.dir },
  )
  return stdout.trim().split('\n').sort()
}
