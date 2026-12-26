import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenChameleon } from 'openchameleon'
import { createStorage } from '@/storage.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
})
afterEach(() => h.cleanup())

const SECRET = 'PAYLOAD-NOT-FOR-PRINTING'
const NOT_CHECKED =
  "not checked: whether servers accept the arm's payload (the instance default or its validate lives in your code)"
const arm = (name: string) => ({
  name,
  data: { text: SECRET },
  locales: { es: { text: `${SECRET}-es` } },
})

async function seed(live = true) {
  const handle = await h.manage('paywall')
  await handle.createExperiment(
    { name: 'summer-price' },
    arm('control'),
    [arm('short'), arm('long')],
    [34, 33, 33],
  )
  if (live) await handle.activateExperiment({ name: 'summer-price' })
  return handle
}

/** The arm a server running the library puts each id in. */
async function served(ids: readonly string[]): Promise<(string | null)[]> {
  const chameleon = await OpenChameleon.create({
    storage: createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: h.fake.client }),
    onExposure: () => undefined,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  })
  const instance = chameleon.getInstance('paywall', { default: { text: '' } })
  const arms = ids.map((id) => instance.getVariation(id).variation)
  await chameleon.close()
  return arms
}

const IDS = Array.from({ length: 12 }, (_, i) => `user-${i}`)

interface Answer {
  readonly variation: string | null
  readonly reason: string
}

describe('explain says which arm an id gets', () => {
  it('answers with the arm the library serves, for every id', async () => {
    await seed()
    const answers: (string | null)[] = []
    for (const id of IDS) {
      const out = await h.run('explain', 'paywall', id, '--json')
      expect(out.code).toBe(0)
      answers.push((out.json() as Answer).variation)
    }
    expect(answers).toEqual(await served(IDS))
    expect(new Set(answers).size).toBeGreaterThan(1)
  })

  it('prints the experiment, since when, the split, the arm and that the payload was not checked', async () => {
    await seed()
    const since = (await h.manage('paywall')).getActiveExperiment()?.activatedAt as string
    const [variation] = await served(['user-42'])
    const out = await h.run('explain', 'paywall', 'user-42')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      [
        `experiment   summer-price, live since ${since.slice(0, 10)} ${since.slice(11, 16)} UTC`,
        'split        control 34 %, short 33 %, long 33 %',
        `arm          ${variation}`,
        NOT_CHECKED,
      ].join('\n') + '\n',
    )
    const json = await h.run('explain', 'paywall', 'user-42', '--json')
    expect(json.json()).toEqual({
      instance: 'paywall',
      experiment: { name: 'summer-price', since, splits: [34, 33, 33] },
      variation,
      reason: 'assigned',
    })
  })

  it('prints no id and no payload, and writes nothing to the store', async () => {
    await seed()
    h.fake.calls.length = 0
    for (const args of [[], ['--json']]) {
      const out = await h.run('explain', 'paywall', 'user-secret-7', ...args)
      expect(out.stdout + out.stderr).not.toContain('user-secret-7')
      expect(out.stdout + out.stderr).not.toContain(SECRET)
    }
    expect(new Set(h.fake.calls.map((call) => call.command))).toEqual(new Set(['GetObject']))
  })

  it('with no live experiment says so and that the user gets the default, exit 0', async () => {
    await seed(false)
    const out = await h.run('explain', 'paywall', 'user-1')
    expect(out.code).toBe(0)
    expect(out.stdout).toBe(
      ['experiment   none is live: the user gets the default', NOT_CHECKED].join('\n') + '\n',
    )
    expect((await h.run('explain', 'paywall', 'user-1', '--json')).json()).toEqual({
      instance: 'paywall',
      experiment: null,
      variation: null,
      reason: 'no-live-experiment',
    })
  })

  it('for an id the library refuses says so and that the user gets the default, exit 1', async () => {
    for (const live of [true, false]) {
      await h.cleanup()
      h = await harness()
      await h.config({ dev: { bucket: FAKE_BUCKET } })
      await seed(live)
      for (const id of ['', 'x'.repeat(257)]) {
        const out = await h.run('explain', 'paywall', id)
        expect(out.code).toBe(1)
        expect(out.stdout).toContain(
          'the library refuses this id (empty, over 256 bytes or not well-formed text), so the user gets the default',
        )
        expect(out.stdout).toContain(NOT_CHECKED)
        const json = await h.run('explain', 'paywall', id, '--json')
        expect(json.code).toBe(1)
        expect(json.json()).toMatchObject({ variation: null, reason: 'invalid-id' })
      }
    }
  })

  it('takes an id that starts with a hyphen after --', async () => {
    await seed()
    const out = await h.run('explain', 'paywall', '--json', '--', '-user')
    expect(out.json()).toMatchObject({ reason: 'assigned' })
  })

  it('exits 3 for an instance with no document, as show does', async () => {
    const out = await h.run('explain', 'nothing', 'user-1')
    expect(out.code).toBe(3)
    expect(out.stderr).toBe((await h.run('show', 'nothing')).stderr)
  })

  it('refuses a bad instance name and a document it cannot read, as show does', async () => {
    expect((await h.run('explain', 'No/Name', 'u')).code).toBe(1)
    h.fake.seed('bad.json', new TextEncoder().encode('nonsense'))
    expect((await h.run('explain', 'bad', 'u')).code).toBe(4)
  })
})
