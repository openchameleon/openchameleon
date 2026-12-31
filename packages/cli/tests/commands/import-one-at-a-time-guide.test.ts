/**
 * "Moving one instance at a time" in the migration guide, followed from start to end: the commands
 * and the function that picks a library are taken from the page, and users keep their arms.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenChameleon, type Logger } from 'openchameleon'
import { oldArmIndex } from '@/import/old-assign.js'
import { createStorage } from '@/storage.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld } from '../helpers/old-bucket.js'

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

/** The words of each `npx openchameleon` command of the page, with the test's bucket for theirs. */
const commands = (text: string): string[][] =>
  blocks(text, 'sh').map((block) => {
    const words = block.replaceAll('\\\n', ' ').trim().split(/\s+/)
    expect(words.slice(0, 2)).toEqual(['npx', 'openchameleon'])
    return words.slice(2).map((word) => (word === 'old-experiments' ? FAKE_BUCKET : word))
  })

let h: Harness
let folder: string
let libraries: Libraries
let steps: string[][]

beforeEach(async () => {
  h = await harness()
  folder = await mkdtemp(join(tmpdir(), 'oc-one-at-a-time-'))
  const text = await section()
  steps = commands(text)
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

/** The page's commands for `paywall`, or the same for another instance. */
async function follow(name: Name): Promise<void> {
  await h.write(`ids-${name}.txt`, IDS.join('\n'))
  for (const words of steps.slice(1)) {
    const outcome = await h.run(...words.map((word) => word.replaceAll('paywall', name)))
    expect(outcome.code, `${words.join(' ')}\n${outcome.stdout}${outcome.stderr}`).toBe(0)
  }
  libraries.moved.add(name)
}

const init = async (): Promise<void> => {
  const outcome = await h.run(...(steps[0] as string[]))
  expect(outcome.code, outcome.stderr).toBe(0)
}

/** The layout every id gets, from whichever library the page's function picks. */
async function served(name: Name): Promise<string[]> {
  const chameleon = await OpenChameleon.create({
    storage: createStorage({ bucket: FAKE_BUCKET, prefix: 'live/' }, { client: h.fake.client }),
    logger: SILENT,
    onExposure: () => undefined,
  })
  try {
    return IDS.map((id) =>
      libraries.fromLibraryOf(name, {
        old: () =>
          oldArmIndex(id, 2, [50, 50], INSTANCES[name]) === 0 ? 'classic' : ('new' as string),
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

describe('the guide: moving one instance at a time', () => {
  it('has a command for init, the dry run, the check and the write', () => {
    expect(steps.map((words) => words[0])).toEqual(['init', 'import', 'import', 'import'])
    expect(steps.slice(1).map((words) => words.includes('--apply'))).toEqual([false, false, true])
  })

  it('keeps every user in their arm, whichever instance moves first', async () => {
    await init()
    const before = { paywall: await served('paywall'), checkout: await served('checkout') }
    expect(new Set(before.paywall).size).toBe(2)

    await follow('checkout')
    expect(await served('checkout')).toEqual(before.checkout)
    expect(h.fake.stored('live/paywall.json')).toBeUndefined()
    expect(await served('paywall')).toEqual(before.paywall)

    // The second instance adds to the map the first one made.
    await follow('paywall')
    expect(await served('paywall')).toEqual(before.paywall)
    const map = JSON.parse(await readFile(join(h.dir, 'migration.json'), 'utf8')) as {
      instances: { oldName: string; status: string }[]
    }
    expect(map.instances.map((one) => `${one.oldName}:${one.status}`)).toEqual([
      'checkout:created',
      'paywall:created',
    ])
  })

  it('goes back for one instance and moves it again, leaving the other where it is', async () => {
    await init()
    await follow('checkout')
    await follow('paywall')
    const after = await served('paywall')

    libraries.moved.delete('paywall')
    expect(await served('paywall')).toEqual(after)
    expect([...libraries.moved]).toEqual(['checkout'])

    await follow('paywall')
    expect(await served('paywall')).toEqual(after)
  })
})
