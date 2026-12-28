import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  FAKE_BUCKET,
  experimentFile,
  harness,
  type Harness,
  UNCHECKED,
} from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
  await h.write('new.json', experimentFile({ name: 'fresh' }))
  await h.write(
    'fix.json',
    JSON.stringify({ control: { name: 'control', data: { layout: 'new' } } }),
  )
})
afterEach(() => h.cleanup())

const NOTE =
  'note: the history will not name anybody: give --operator <name> or set OPENCHAMELEON_OPERATOR\n'

/** What a write says besides the operator: \`create\` and \`update\` with a file check no default here. */
const unchecked = (args: readonly string[]): string =>
  args[0] === 'create' || (args[0] === 'update' && !args.includes('--label')) ? UNCHECKED : ''

const lastOperator = async (name: string): Promise<string | undefined> =>
  (await stored(h, 'paywall', name))?.history.at(-1)?.operator

/** Every command whose write is recorded in a history, in an order each one is allowed. */
const WRITES: readonly (readonly [args: readonly string[], experiment: string])[] = [
  [['create', 'paywall', 'new.json'], 'fresh'],
  [['update', 'paywall', 'fresh', '--label', 'L'], 'fresh'],
  [['update', 'paywall', 'draft-one', 'fix.json'], 'draft-one'],
  [['archive', 'paywall', 'fresh'], 'fresh'],
  [['unarchive', 'paywall', 'fresh'], 'fresh'],
  [['swap', 'paywall', 'live-one', 'draft-one', '--yes'], 'draft-one'],
  [['deactivate', 'paywall', 'draft-one', '--yes'], 'draft-one'],
  [['activate', 'paywall', 'old-one', '--yes'], 'old-one'],
]

describe('OPENCHAMELEON_OPERATOR names the operator when --operator is not given', () => {
  it('is recorded by every command that writes a history, with no note about a name', async () => {
    h.env.OPENCHAMELEON_OPERATOR = 'from-env'
    for (const [args, experiment] of WRITES) {
      const out = await h.run(...args)
      expect([out.code, out.stderr], args.join(' ')).toEqual([0, unchecked(args)])
      expect(await lastOperator(experiment), args.join(' ')).toBe('from-env')
    }
  })

  it('loses to --operator', async () => {
    h.env.OPENCHAMELEON_OPERATOR = 'from-env'
    await h.run('archive', 'paywall', 'draft-one', '--operator', 'flag')
    expect(await lastOperator('draft-one')).toBe('flag')
  })

  it('counts as not set when empty or blank', async () => {
    for (const blank of ['', '   ', '\t']) {
      h.env.OPENCHAMELEON_OPERATOR = blank
      const out = await h.run('update', 'paywall', 'draft-one', '--label', `L${blank.length}`)
      expect([out.code, out.stderr]).toEqual([0, NOTE])
      expect(await lastOperator('draft-one')).toBeUndefined()
    }
  })

  it('follows the rules of the flag: a value the library refuses writes nothing', async () => {
    h.env.OPENCHAMELEON_OPERATOR = 'a\u0007b'
    const byEnv = await h.run('archive', 'paywall', 'draft-one')
    delete h.env.OPENCHAMELEON_OPERATOR
    const byFlag = await h.run('archive', 'paywall', 'draft-one', '--operator', 'a\u0007b')
    expect(byEnv.code).toBe(1)
    expect(byFlag.stderr).not.toContain('OPENCHAMELEON_OPERATOR')
    expect(byEnv.stderr).toBe(
      byFlag.stderr.replace(
        ' (INVALID_NAME)',
        ': it came from OPENCHAMELEON_OPERATOR (INVALID_NAME)',
      ),
    )
    expect((await stored(h, 'paywall', 'draft-one'))?.state).toBe('draft')
  })

  it('is not blamed for another refused value: a bad --operator, or a bad label', async () => {
    h.env.OPENCHAMELEON_OPERATOR = 'from-env'
    for (const args of [
      ['archive', 'paywall', 'draft-one', '--operator', 'a\u0007b'],
      ['update', 'paywall', 'draft-one', '--label', 'a\u0007b'],
    ]) {
      const refused = await h.run(...args)
      expect(refused.code).toBe(1)
      expect(refused.stderr).toContain('(INVALID_NAME)')
      expect(refused.stderr).not.toContain('OPENCHAMELEON_OPERATOR')
    }
  })
})

describe('a write that names nobody goes ahead and says so once', () => {
  it('but a write that was refused says nothing about a history', async () => {
    const first = await h.run('create', 'paywall', 'new.json')
    expect(first.stderr).toBe(NOTE + UNCHECKED)
    const again = await h.run('create', 'paywall', 'new.json')
    expect(again.code).not.toBe(0)
    expect(again.stderr).not.toContain('name anybody')
  })

  it('for every command that writes a history, on stderr, with --json too', async () => {
    for (const [args, experiment] of WRITES) {
      const out = await h.run(...args, '--json')
      expect([out.code, out.stderr], args.join(' ')).toEqual([0, NOTE + unchecked(args)])
      expect(await lastOperator(experiment), args.join(' ')).toBeUndefined()
      expect(() => out.json()).not.toThrow()
    }
  })

  it('after a change that was confirmed at the prompt too', async () => {
    const terminal = h.terminal('y')
    const out = await h.run('deactivate', 'paywall', 'live-one')
    expect(terminal.questions).toHaveLength(1)
    expect(out.code).toBe(0)
    // The diff of the change is on standard error too: the note is its last line, once.
    expect(out.stderr.endsWith(NOTE)).toBe(true)
    expect(out.stderr.split(NOTE)).toHaveLength(2)
    expect(await lastOperator('live-one')).toBeUndefined()
  })

  it('says nothing when nothing was written, or when no history keeps a name', async () => {
    const quiet = [
      ['list'],
      ['show', 'paywall'],
      ['update', 'paywall', 'live-one', '--label', 'Live one'],
      ['init'],
    ]
    for (const args of quiet) expect((await h.run(...args)).stderr, args.join(' ')).toBe('')
    const refused = await h.run('archive', 'paywall', 'live-one')
    expect(refused.stderr).not.toContain('note:')
    const declined = await h.run('deactivate', 'paywall', 'live-one')
    expect(declined.stderr).not.toContain('note:')
    await h.run('archive', 'paywall', 'draft-one', '--operator', 'x')
    expect((await h.run('delete', 'paywall', 'draft-one', '--yes')).stderr).toBe('')
  })
})
