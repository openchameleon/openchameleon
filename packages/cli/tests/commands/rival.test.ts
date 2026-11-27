import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { createStorage } from '@/storage.js'
import { arm, seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
  await h.write(
    'fix.json',
    JSON.stringify({ variations: [{ name: 'slideshow', data: { layout: 'carousel' } }] }),
  )
})
afterEach(() => h.cleanup())

const puts = (): number => h.fake.calls.filter((call) => call.command === 'PutObject').length

/** Another writer adds an experiment to the instance. */
const otherWriter = async (): Promise<void> => {
  const handle = await h.manage('paywall')
  await handle.createExperiment({ name: 'rival' }, arm('control'), [arm('b')], [50, 50])
}

/** A store where the other writer's change lands right after the CLI first reads the document. */
function rivalAfterFirstRead(rival: () => Promise<unknown>): IStorageAdapter {
  const real = createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: h.fake.client })
  let rivalled = false
  return {
    ...real,
    async read(key, options) {
      const result = await real.read(key, options)
      if (!rivalled && key === 'paywall.json') {
        rivalled = true
        await rival()
      }
      return result
    },
  }
}

/** Every change that asks for a yes, as the arguments that make it. */
const NEEDS_A_YES: readonly (readonly string[])[] = [
  ['deactivate', 'paywall', 'live-one'],
  ['swap', 'paywall', 'live-one', 'old-one'],
  ['delete', 'paywall', 'gone-one'],
  ['update', 'paywall', 'live-one', 'fix.json'],
]

/** Whether the change a command makes is in the store. */
async function applied(command: string): Promise<boolean> {
  switch (command) {
    case 'deactivate':
      return (await stored(h, 'paywall', 'live-one'))?.state === 'stopped'
    case 'swap':
      return (await stored(h, 'paywall', 'old-one'))?.state === 'live'
    case 'delete':
      return (await stored(h, 'paywall', 'gone-one')) === undefined
    default:
      return (await stored(h, 'paywall', 'live-one'))?.revision === 2
  }
}

const CHANGED = 'the document changed while the question was open'

describe('a change that lands while the question is open', () => {
  it.each(NEEDS_A_YES)(
    '%s: the new diff is shown, asked again, and applied on yes',
    async (...args) => {
      const terminal = h.terminal('y', 'y')
      terminal.whileAsking((n) => (n === 1 ? otherWriter() : Promise.resolve()))
      const before = puts()
      const out = await h.run(...args)
      expect(out.code).toBe(0)
      expect(terminal.questions).toHaveLength(2)
      expect(out.stderr).toContain(`${CHANGED}; the change now is:`)
      expect(out.stderr.split(`${args[0]} `).length).toBeGreaterThan(2)
      // The other writer's put and the CLI's one.
      expect(puts()).toBe(before + 2)
      expect(await stored(h, 'paywall', 'rival')).toBeDefined()
      expect(await applied(args[0] as string)).toBe(true)
    },
  )

  it('a no to the second question writes nothing of the CLI', async () => {
    const terminal = h.terminal('y', 'n')
    terminal.whileAsking((n) => (n === 1 ? otherWriter() : Promise.resolve()))
    const before = puts()
    const out = await h.run('deactivate', 'paywall', 'live-one')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('(DECLINED)')
    expect(puts()).toBe(before + 1)
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('live')
    expect(await stored(h, 'paywall', 'rival')).toBeDefined()
  })

  it('the second diff is the one that was applied, not the first', async () => {
    const terminal = h.terminal('y', 'y')
    terminal.whileAsking(async (n) => {
      if (n !== 1) return
      const handle = await h.manage('paywall')
      await handle.updateExperiment(
        { name: 'live-one' },
        { variations: [{ name: 'slideshow', data: { layout: 'other' } }] },
      )
    })
    const out = await h.run('update', 'paywall', 'live-one', 'fix.json')
    expect(out.code).toBe(0)
    expect(out.stderr).toContain('"layout":"slideshow"')
    expect(out.stderr).toContain('"layout":"other"')
    expect(out.stderr.lastIndexOf('"layout":"other"')).toBeGreaterThan(out.stderr.indexOf(CHANGED))
    expect(await stored(h, 'paywall', 'live-one')).toMatchObject({
      revision: 3,
      variations: [{ data: { layout: 'carousel' } }],
    })
  })

  it('asks again even when the new document no longer needs a yes', async () => {
    const terminal = h.terminal('y', 'y')
    terminal.whileAsking(async (n) => {
      if (n === 1) await (await h.manage('paywall')).deactivateExperiment({ name: 'live-one' })
    })
    const out = await h.run('update', 'paywall', 'live-one', 'fix.json')
    expect(out.code).toBe(0)
    expect(terminal.questions).toHaveLength(2)
    expect(out.stderr).toContain(`  ${CHANGED}\n`)
    expect(await stored(h, 'paywall', 'live-one')).toMatchObject({ state: 'stopped', revision: 2 })
  })

  it('stops asking when the experiment is gone (exit 3)', async () => {
    const terminal = h.terminal('y', 'y')
    terminal.whileAsking(async (n) => {
      if (n !== 1) return
      const handle = await h.manage('paywall')
      await handle.deleteExperiment({ name: 'gone-one' })
    })
    const out = await h.run('delete', 'paywall', 'gone-one')
    expect(out.code).toBe(3)
    expect(terminal.questions).toHaveLength(1)
  })
})

describe('a change that lands after the document was read, with no one to ask', () => {
  it.each(NEEDS_A_YES)('%s --yes loses with CONFLICT and writes nothing', async (...args) => {
    const before = puts()
    const out = await h.runWith(rivalAfterFirstRead(otherWriter), ...args, '--yes')
    expect(out.code).toBe(2)
    expect(out.stdout).toBe('')
    expect(out.stderr).toContain('(CONFLICT)')
    // The other writer's put, and the CLI's own attempt, which the store refused.
    expect(puts()).toBe(before + 2)
    expect(await stored(h, 'paywall', 'rival')).toBeDefined()
    expect(await applied(args[0] as string)).toBe(false)
  })

  it('--json --yes the same, as an error document', async () => {
    const out = await h.runWith(
      rivalAfterFirstRead(otherWriter),
      'deactivate',
      'paywall',
      'live-one',
      '--yes',
      '--json',
    )
    expect(out.code).toBe(2)
    expect(out.json()).toMatchObject({ error: { code: 'CONFLICT', exitCode: 2 } })
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('live')
  })

  it('an update that needs no yes cannot reach an experiment that went live meanwhile', async () => {
    // old-one is stopped, so the update asks nothing; the other writer makes it live right after the read.
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    await h.write('old.json', JSON.stringify({ control: { name: 'control', data: { n: 9 } } }))
    const live = async (): Promise<void> => {
      await (await h.manage('paywall')).activateExperiment({ name: 'old-one' })
    }
    const out = await h.runWith(
      rivalAfterFirstRead(live),
      'update',
      'paywall',
      'old-one',
      'old.json',
    )
    expect(out.code).toBe(2)
    expect(out.stderr).toContain('(CONFLICT)')
    expect(await stored(h, 'paywall', 'old-one')).toMatchObject({
      state: 'live',
      revision: 1,
      control: { data: { n: 1 } },
    })
  })

  it('create loses the same way', async () => {
    await h.write(
      'e.json',
      JSON.stringify({
        name: 'brand-new',
        control: { name: 'control', data: 1 },
        variations: [{ name: 'v', data: 2 }],
        splits: [50, 50],
      }),
    )
    const out = await h.runWith(rivalAfterFirstRead(otherWriter), 'create', 'paywall', 'e.json')
    expect(out.code).toBe(2)
    expect(await stored(h, 'paywall', 'brand-new')).toBeUndefined()
  })
})
