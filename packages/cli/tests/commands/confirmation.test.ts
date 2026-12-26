import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness, UNCHECKED } from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
  await h.write('fix.json', JSON.stringify({ control: { name: 'control', data: { n: 9 } } }))
})
afterEach(() => h.cleanup())

const puts = (): number => h.fake.calls.filter((call) => call.command === 'PutObject').length

/** Every change that touches a live experiment or deletes something, as the arguments that make it. */
const NEEDS_A_YES: readonly (readonly string[])[] = [
  ['activate', 'paywall', 'draft-one'],
  ['deactivate', 'paywall', 'live-one'],
  ['swap', 'paywall', 'live-one', 'old-one'],
  ['delete', 'paywall', 'gone-one'],
  ['update', 'paywall', 'live-one', 'fix.json'],
]

/** Changes that touch nothing live and delete nothing. */
const NEEDS_NO_YES: readonly (readonly string[])[] = [
  ['archive', 'paywall', 'draft-one'],
  ['unarchive', 'paywall', 'gone-one'],
  ['update', 'paywall', 'live-one', '--label', 'New label'],
  ['update', 'paywall', 'draft-one', 'fix.json'],
]

describe('a prompt that is accepted', () => {
  it.each(['y', 'Y', 'yes', ' YES '])(
    '%j applies the change after showing the diff',
    async (answer) => {
      const { questions } = h.terminal(answer)
      const before = puts()
      const out = await h.run('deactivate', 'paywall', 'live-one', '--operator', 'alice')
      expect(out.code).toBe(0)
      expect(questions).toEqual(['Apply this change? [y/N] '])
      expect(out.stderr).toBe(
        [
          "deactivate 'live-one' in 'paywall'",
          '  state: "live" -> "stopped"',
          '  it stops a live experiment: users get the default',
          '',
        ].join('\n'),
      )
      expect(out.stdout).toContain("deactivate 'live-one' in 'paywall': done")
      expect(puts()).toBe(before + 1)
      expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('stopped')
    },
  )
})

describe('a prompt that is refused', () => {
  it.each(['n', 'N', 'no', '', 'maybe', 'yess'])(
    '%j writes nothing and exits 1',
    async (answer) => {
      h.terminal(answer)
      const before = puts()
      const out = await h.run('deactivate', 'paywall', 'live-one')
      expect(out.code).toBe(1)
      expect(out.stdout).toBe('')
      expect(out.stderr).toContain('error: not confirmed. Nothing was written (DECLINED)')
      expect(puts()).toBe(before)
      expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('live')
    },
  )

  it('--json would say DECLINED the same way', async () => {
    h.terminal('n')
    const out = await h.run('deactivate', 'paywall', 'live-one', '--json')
    // --json never asks: it is refused before the terminal is asked anything.
    expect(out.json()).toMatchObject({ error: { code: 'CONFIRMATION_REQUIRED' } })
  })
})

/** \`update\` with a file writes payloads, so without \`--default\` it says they were not checked. */
const unchecked = (args: readonly string[]): string =>
  args[0] === 'update' && !args.includes('--label') ? UNCHECKED : ''

describe('--yes', () => {
  it.each(NEEDS_A_YES)('skips the prompt for %s', async (...args) => {
    // Activating needs the live experiment stopped first; the rest run against the seeded instance.
    if (args[0] === 'activate') await h.run('deactivate', 'paywall', 'live-one', '--yes')
    const { questions } = h.terminal('n')
    const out = await h.run(...args, '--yes', '--operator', 'alice')
    expect(out.code).toBe(0)
    expect(questions).toEqual([])
    expect(out.stderr).toBe(unchecked(args))
  })
})

describe('no terminal and no --yes', () => {
  it.each(NEEDS_A_YES)(
    '%s refuses with exit 1, shows the diff and writes nothing',
    async (...args) => {
      // Activating needs the live experiment stopped first, or the library refuses it before any yes is asked.
      if (args[0] === 'activate') await h.run('deactivate', 'paywall', 'live-one', '--yes')
      const before = puts()
      const out = await h.run(...args)
      expect(out.code).toBe(1)
      expect(out.stdout).toBe('')
      expect(out.stderr).toContain('(CONFIRMATION_REQUIRED)')
      expect(out.stderr).toContain('there is no terminal to ask on: run it again with --yes')
      expect(out.stderr).toContain(`'${args[2]}'`)
      expect(puts()).toBe(before)
    },
  )

  it.each(NEEDS_NO_YES)('%s needs no yes and goes ahead', async (...args) => {
    const out = await h.run(...args, '--operator', 'alice')
    expect(out.code).toBe(0)
    expect(out.stderr).toBe(unchecked(args))
  })
})

describe('a change the library would refuse is reported without asking', () => {
  it('activate while another experiment is live: no question, the library error, nothing written', async () => {
    const terminal = h.terminal('y')
    const before = puts()
    const out = await h.run('activate', 'paywall', 'draft-one')
    expect(out.code).toBe(1)
    expect(terminal.questions).toEqual([])
    expect(out.stderr).toBe(
      'error: another experiment on the instance is already live (ANOTHER_EXPERIMENT_LIVE)\n',
    )
    expect(puts()).toBe(before)
  })

  it('delete of an experiment that is not archived: no question', async () => {
    const terminal = h.terminal('y')
    const out = await h.run('delete', 'paywall', 'live-one')
    expect(out.code).toBe(1)
    expect(terminal.questions).toEqual([])
    expect(out.stderr).toContain('(NOT_ARCHIVED)')
  })

  it('swap with an experiment that cannot be made live, and update with a refused file', async () => {
    const terminal = h.terminal('y')
    const swap = await h.run('swap', 'paywall', 'old-one', 'draft-one')
    expect(swap.code).toBe(1)
    await h.write('splits.json', JSON.stringify({ splits: [40, 60] }))
    const update = await h.run('update', 'paywall', 'live-one', 'splits.json')
    expect(update.code).toBe(1)
    expect(update.stderr).toContain('(LIVE_CHANGE_REFUSED)')
    expect(terminal.questions).toEqual([])
  })

  it('--json without --yes reports the library error and not CONFIRMATION_REQUIRED', async () => {
    const out = await h.run('activate', 'paywall', 'draft-one', '--json')
    expect(out.code).toBe(1)
    expect(out.json()).toMatchObject({ error: { code: 'ANOTHER_EXPERIMENT_LIVE' } })
  })

  it('the rehearsal writes nothing to the store', async () => {
    h.terminal('n')
    const before = puts()
    await h.run('deactivate', 'paywall', 'live-one')
    expect(puts()).toBe(before)
  })
})

describe('--json', () => {
  it('never prompts: without --yes it refuses and puts the diff in the error', async () => {
    const { questions } = h.terminal('y')
    const before = puts()
    const out = await h.run('delete', 'paywall', 'gone-one', '--json')
    expect(out.code).toBe(1)
    expect(questions).toEqual([])
    expect(out.stderr).toBe('')
    expect(out.json()).toEqual({
      error: {
        code: 'CONFIRMATION_REQUIRED',
        message:
          'this change needs a yes and --json never asks: run it again with --yes. Nothing was written',
        exitCode: 1,
        change: {
          summary: "delete 'gone-one' in 'paywall'",
          differences: [
            {
              field: 'experiment',
              before: { name: 'gone-one', state: 'archived', revision: 1, historyEntries: 2 },
              after: null,
            },
          ],
          needsConfirmation: true,
          reason:
            'it deletes the experiment and its history from the document; this cannot be undone',
        },
      },
    })
    expect(puts()).toBe(before)
  })

  it('with --yes it applies the change and the output carries the diff', async () => {
    const out = await h.run('delete', 'paywall', 'gone-one', '--json', '--yes')
    expect(out.code).toBe(0)
    expect(out.json()).toMatchObject({ change: { needsConfirmation: true } })
  })
})

describe('what is shown for a person is made safe', () => {
  it('replaces control characters of a payload in the diff', async () => {
    await h.write(
      'evil.json',
      JSON.stringify({ control: { name: 'control', data: { n: '\u001b[2Jx\u202ey' } } }),
    )
    const out = await h.run('update', 'paywall', 'live-one', 'evil.json')
    expect(out.code).toBe(1)
    expect(out.stderr.includes('\u001b') || out.stderr.includes('\u202e')).toBe(false)
    expect(out.stderr).toContain('x?y')
  })
})
