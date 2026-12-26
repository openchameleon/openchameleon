import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  experimentFile,
  FAKE_BUCKET,
  harness,
  UNCHECKED,
  type Harness,
} from '../helpers/harness.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await h.write('default.json', JSON.stringify({ layout: 'the-default' }))
  await h.write('fits.json', experimentFile())
  await h.write('change-arm.json', change({ layout: 90210 }, { layout: 'presentación' }))
  await h.write('change-locale.json', change({ layout: 'slideshow' }, { layout: 90210 }))
  // The base of an arm has a number where the default has text.
  await h.write(
    'arm.json',
    experimentFile({
      variations: [arm('slideshow', { layout: 90210 }, { layout: 'presentación' })],
    }),
  )
  // The base fits; one language of an arm does not.
  await h.write(
    'locale.json',
    experimentFile({ variations: [arm('slideshow', { layout: 'slideshow' }, { layout: 90210 })] }),
  )
})
afterEach(() => h.cleanup())

function arm(name: string, data: unknown, es: unknown) {
  return { name, data, locales: { es } }
}

/** The file \`update\` takes, replacing one arm. */
function change(data: unknown, es: unknown): string {
  return JSON.stringify({ variations: [arm('slideshow', data, es)] })
}

const writes = () => h.fake.calls.filter((call) => call.command === 'PutObject').length

const MISMATCH = "does not match the shape of the default: at 'layout' the default has text"
const ARM = `arm 'slideshow' ${MISMATCH} and the payload has a number`
const LOCALE = `arm 'slideshow' locale es ${MISMATCH} and the payload has a number`

/** Create the fitting experiment with no check, as a draft. */
async function seed(): Promise<void> {
  expect((await h.run('create', 'paywall', 'fits.json', '--operator', 'alice')).code).toBe(0)
}

describe('a payload that fits the default passes', () => {
  it('validate, which then has nothing left unchecked', async () => {
    const out = await h.run('validate', 'fits.json', '--default', 'default.json', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toMatchObject({ notChecked: [] })
  })

  it('create and update, which then print no note', async () => {
    const created = await h.run(
      ...['create', 'paywall', 'fits.json', '--default', 'default.json', '--operator', 'alice'],
    )
    expect(created).toMatchObject({ code: 0, stderr: '' })
    await h.write('fix.json', JSON.stringify({ control: arm('control', { layout: 'b' }, {}) }))
    const updated = await h.run(
      ...['update', 'paywall', 'paywall-2026', 'fix.json', '--default', 'default.json'],
      ...['--operator', 'alice'],
    )
    expect(updated).toMatchObject({ code: 0, stderr: '' })
    expect(writes()).toBe(2)
  })
})

describe('the check itself', () => {
  it('runs on every command when the default is null, and names the control', async () => {
    await seed()
    await h.run('activate', 'paywall', 'paywall-2026', '--yes')
    await h.write('null.json', 'null')
    await h.write('control.json', JSON.stringify({ control: arm('control', { layout: 'b' }, {}) }))
    for (const args of [
      ['validate', 'fits.json'],
      ['create', 'other', 'fits.json'],
      ['update', 'paywall', 'paywall-2026', 'control.json', '--yes'],
      ['explain', 'paywall', 'user-1'],
    ]) {
      const out = await h.run(...args, '--default', 'null.json')
      expect(out.code, args[0]).toBe(1)
      expect(out.stdout + out.stderr, args[0]).toContain("arm 'control' does not match")
    }
  })

  it('create accepts a large file that continues an experiment, as the write does', async () => {
    await seed()
    const large = (layout: string) => ({ layout, text: 'x'.repeat(300_000) })
    await h.write('text.json', JSON.stringify({ layout: 'classic', text: '' }))
    await h.write(
      'large.json',
      experimentFile({
        name: 'paywall-next',
        control: { name: 'control', data: large('a') },
        variations: [{ name: 'slideshow', data: large('b') }],
        splits: undefined, // taken from the earlier experiment
        continueFrom: 'paywall-2026',
      }),
    )
    const out = await h.run(
      ...['create', 'paywall', 'large.json', '--default', 'text.json', '--operator', 'alice'],
    )
    expect(out).toMatchObject({ code: 0, stderr: '' })
  })
})

describe.each([
  ['an arm', 'arm.json', 'change-arm.json', ARM],
  ['a locale', 'locale.json', 'change-locale.json', LOCALE],
])('%s that does not fit the default is refused', (_what, file, changed, where) => {
  const refusal = `error: ${where}. Nothing was written (INVALID_PAYLOAD)\n`

  it('by validate, naming the place and no value', async () => {
    const out = await h.run('validate', file, '--default', 'default.json')
    expect(out).toMatchObject({ code: 1, stdout: '', stderr: refusal })
  })

  it('by create, writing nothing', async () => {
    const out = await h.run('create', 'paywall', file, '--default', 'default.json')
    expect(out).toMatchObject({ code: 1, stdout: '', stderr: refusal })
    expect(writes()).toBe(0)
  })

  it('by update, writing nothing', async () => {
    await seed()
    const before = writes()
    const out = await h.run(
      ...['update', 'paywall', 'paywall-2026', changed, '--default', 'default.json'],
    )
    expect(out).toMatchObject({ code: 1, stdout: '', stderr: refusal })
    expect(writes()).toBe(before)
  })
})

describe('update --default on a live experiment', () => {
  beforeEach(async () => {
    await seed()
    await h.run('activate', 'paywall', 'paywall-2026', '--yes', '--operator', 'alice')
    await h.write('bad.json', JSON.stringify({ control: arm('control', { layout: 90210 }, {}) }))
  })
  const update = (...more: string[]) =>
    h.run('update', 'paywall', 'paywall-2026', 'bad.json', '--default', 'default.json', ...more)

  it('refuses before it asks for a yes', async () => {
    const terminal = h.terminal('y')
    const out = await update()
    expect(out.code).toBe(1)
    expect(terminal.questions).toEqual([])
  })

  it('refuses with --yes too, writing nothing', async () => {
    const before = writes()
    const out = await update('--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain(`arm 'control' ${MISMATCH}`)
    expect(writes()).toBe(before)
  })
})

describe('without --default, a write says the payload was not checked', () => {
  it('create and update say it once, on standard error', async () => {
    const created = await h.run('create', 'paywall', 'fits.json', '--operator', 'alice')
    expect(created).toMatchObject({ code: 0, stderr: UNCHECKED })
    const updated = await h.run(
      ...['update', 'paywall', 'paywall-2026', 'change-arm.json', '--operator', 'alice'],
    )
    expect(updated).toMatchObject({ code: 0, stderr: UNCHECKED })
  })

  it('a change that writes no payload says nothing', async () => {
    await seed()
    const out = await h.run(
      ...['update', 'paywall', 'paywall-2026', '--label', 'new', '--operator', 'alice'],
    )
    expect(out).toMatchObject({ code: 0, stderr: '' })
    await h.write('splits.json', JSON.stringify({ splits: [40, 60] }))
    const splits = await h.run(
      ...['update', 'paywall', 'paywall-2026', 'splits.json', '--operator', 'alice'],
    )
    expect(splits).toMatchObject({ code: 0, stderr: '' })
  })
})

describe('explain --default says when a server refuses the payload', () => {
  async function live(file: string): Promise<void> {
    await h.run('create', 'paywall', file)
    await h.run('activate', 'paywall', 'paywall-2026', '--yes')
  }

  it('the user gets the default, and the arm and place are named', async () => {
    await live('arm.json')
    const out = await h.run('explain', 'paywall', 'user-1', '--default', 'default.json')
    expect(out.code).toBe(1)
    expect(out.stdout).toContain(
      `refused      a server does not serve this experiment, so the user gets the default: ${ARM}`,
    )
    expect(out.stdout).not.toContain('not checked')
    expect(out.stdout).not.toContain('90210')
    const json = await h.run('explain', 'paywall', 'user-1', '--default', 'default.json', '--json')
    expect(json.json()).toMatchObject({ variation: null, reason: 'INVALID_PAYLOAD' })
  })

  it('the arm that is refused is named, not a language of another arm that a server only drops', async () => {
    const control = arm('control', { layout: 'classic' }, { layout: 90210 })
    const slideshow = arm('slideshow', { layout: 90210 }, { layout: 'presentación' })
    await h.write('both.json', experimentFile({ control, variations: [slideshow] }))
    await live('both.json')
    const out = await h.run('explain', 'paywall', 'user-1', '--default', 'default.json')
    expect(out.stdout).toContain(ARM)
  })

  it('a payload a server accepts is said to be checked', async () => {
    await live('fits.json')
    const out = await h.run('explain', 'paywall', 'user-1', '--default', 'default.json')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain(
      'checked      a server serves this arm with this default (locales are not looked at)',
    )
    expect(out.stdout).not.toContain('not checked:')
  })
})

describe('the wrong flag is wrong usage that names the right one', () => {
  it('--defaults on a command that checks one instance', async () => {
    const out = await h.run('validate', 'fits.json', '--defaults', 'default.json')
    expect(out).toMatchObject({
      code: 64,
      stderr:
        'error: --defaults is only for import: validate takes --default <file.json>, the default of one instance (USAGE)\n',
    })
  })

  it('--default on import', async () => {
    const out = await h.run('import', '--from-dir', '.', '--default', 'default.json')
    expect(out).toMatchObject({
      code: 64,
      stderr:
        'error: import takes --defaults <file>, one file for every instance, not --default (USAGE)\n',
    })
  })

  it('--default on a command that checks nothing', async () => {
    const out = await h.run('list', '--default', 'default.json')
    expect(out.code).toBe(64)
    expect(out.stderr).toContain('--default is only for validate, create, update and explain')
  })

  it('--default on an update that changes no payload', async () => {
    await h.write('splits.json', JSON.stringify({ splits: [40, 60] }))
    for (const change of [['--label', 'new'], ['splits.json']]) {
      const out = await h.run('update', 'paywall', 'x', ...change, '--default', 'default.json')
      expect(out.code).toBe(64)
    }
  })
})
