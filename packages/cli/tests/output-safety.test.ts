import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import {
  FAKE_BUCKET,
  experimentFile,
  harness,
  type Harness,
  type Outcome,
} from './helpers/harness.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
})
afterEach(() => h.cleanup())

/** A character a terminal or a reader can be driven by, other than the line break of indentation. */
/* eslint-disable no-control-regex */
const RAW_UNSAFE =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u
/* eslint-enable no-control-regex */

/** Nothing printed on either stream holds a raw character from the unsafe set. */
function expectClean(out: Outcome): void {
  expect(out.stdout).not.toMatch(RAW_UNSAFE)
  expect(out.stderr).not.toMatch(RAW_UNSAFE)
}

const arm = (name: string, data: unknown = { n: 1 }) => ({ name, data: data as never })

/** A payload with a CSI, a NEL and a line separator; a label and an operator with bidirectional controls. */
const PAYLOAD = 'a\u009b2Jb\u0085c\u2028d\u007fe\u200bf\u{e0041}'
const LABEL = 'x\u2029y\u202ez\u200f\u2066w'
const OPERATOR = 'op\u2029\u200f\u2066\ufeffx'

async function seedHostile(): Promise<void> {
  const handle = await h.manage('hostile')
  await handle.createExperiment(
    { name: 'exp', label: LABEL, unit: 'u\u202ev' },
    arm('control', { text: PAYLOAD }),
    [arm('b', { [PAYLOAD]: 1 })],
    [50, 50],
  )
  await handle.activateExperiment({ name: 'exp' }, { operator: OPERATOR })
  // A key the library ignores but `show --json` passes on.
  const stored = JSON.parse(new TextDecoder().decode(h.fake.stored('hostile.json'))) as Record<
    string,
    unknown
  >
  stored[`extra${PAYLOAD}`] = PAYLOAD
  h.fake.seed('hostile.json', new TextEncoder().encode(JSON.stringify(stored)))
}

describe('--json prints stored text as escapes, so the JSON is the same and drives nothing', () => {
  it('show --json: the output parses back to the stored document and holds no raw control', async () => {
    await seedHostile()
    const stored = JSON.parse(new TextDecoder().decode(h.fake.stored('hostile.json'))) as unknown
    const out = await h.run('show', 'hostile', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toEqual(stored)
    expect(out.stdout).toContain('\\u009b')
    expectClean(out)
  })

  it('list --json: the live label with bidirectional controls', async () => {
    await seedHostile()
    const out = await h.run('list', '--json')
    expect(out.json()).toEqual({
      instances: [
        {
          name: 'hostile',
          live: {
            name: 'exp',
            label: LABEL,
            arms: [
              { name: 'control', split: 50 },
              { name: 'b', split: 50 },
            ],
            activatedAt: expect.any(String),
            activatedBy: OPERATOR,
          },
        },
      ],
    })
    expectClean(out)
  })

  it('an error document: a message that carries stored text', async () => {
    await h.write(
      'e.json',
      experimentFile({ 'evil\u009b2J\u2029\u202e\u{e0041}': 1, ['control']: undefined }),
    )
    const out = await h.run('validate', 'e.json', '--json')
    expect(out.code).toBe(1)
    expect(out.json()).toMatchObject({
      error: { code: 'INVALID_FILE', message: expect.stringContaining('evil\u009b2J\u2029') },
    })
    expectClean(out)
  })

  it('help and version are JSON too, and say what the text says', async () => {
    const help = await h.run('--help', '--json')
    expect(help.code).toBe(0)
    expect(help.json()).toEqual({ usage: (await h.run('--help')).stdout })
    const version = await h.run('--version', '--json')
    expect(version.json()).toEqual({ version: pkg.version })
    expect((await h.run('-v', '--json')).json()).toEqual({ version: pkg.version })
  })
})

describe('error messages are printed without raw controls', () => {
  const evilKey = '\u001b[2Jevil\u202e'

  it('an unknown key of an experiment file', async () => {
    await h.write('e.json', experimentFile({ [evilKey]: 1 }))
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(1)
    expect(out.stderr).toBe("error: unknown field '?[2Jevil?' (INVALID_FILE)\n")
    expectClean(out)
  })

  it('an unknown key inside an arm', async () => {
    await h.write(
      'e.json',
      experimentFile({
        control: { name: 'control', data: {}, 'control.\u001b]0;pwn\u0007': 1 },
      }),
    )
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(1)
    expect(out.stderr).toBe("error: unknown field 'control.control.?]0;pwn?' (INVALID_FILE)\n")
    expectClean(out)
  })

  it('an unknown key, in JSON: escaped, and the value is unchanged', async () => {
    await h.write('e.json', experimentFile({ [evilKey]: 1 }))
    const out = await h.run('validate', 'e.json', '--json')
    expect(out.json()).toMatchObject({ error: { message: `unknown field '${evilKey}'` } })
    expectClean(out)
  })

  it('environment names in the --env listing', async () => {
    await h.config({ ['prod\u202e']: { bucket: 'a' }, ['b\u001b[2J']: { bucket: 'b' } })
    const out = await h.run('list')
    expect(out.code).toBe(64)
    expect(out.stderr).toContain('has 2 environments, so --env is required: prod?, b?[2J')
    expectClean(out)
  })

  it('an environment name given to --env, and one that is not an object', async () => {
    await h.config({ dev: { bucket: 'a' } })
    const missing = await h.run('list', '--env', 'x\u202ey')
    expect(missing.code).toBe(64)
    expect(missing.stderr).toContain("no environment 'x?y'")
    expectClean(missing)
    await h.write('openchameleon.config.json', JSON.stringify({ environments: { 'e\u009b': 1 } }))
    const bad = await h.run('list')
    expect(bad.stderr).toContain("environment 'e?' must be an object")
    expectClean(bad)
    expectClean(await h.run('list', '--json'))
  })

  it('a command-line option name', async () => {
    const out = await h.run('list', '--no\u202ee')
    expect(out.code).toBe(64)
    expectClean(out)
  })
})

describe('--yes', () => {
  it('is accepted by the read commands, which ignore it', async () => {
    await h.write('e.json', experimentFile())
    expect((await h.run('list', '--yes')).code).toBe(0)
    expect((await h.run('validate', 'e.json', '--yes')).code).toBe(0)
    const handle = await h.manage('x')
    await handle.createExperiment({ name: 'x' }, arm('control'), [arm('b')], [50, 50])
    expect((await h.run('show', 'x', '--yes')).code).toBe(0)
  })

  it('is listed in the help', async () => {
    expect((await h.run('--help')).stdout).toContain('--yes')
  })
})

describe('a word that may hold a credential is not printed back', () => {
  const words = ['token=hunter2', 'me@host', 'https://host/path']

  it.each(words)('as a command: %s', async (word) => {
    const out = await h.run(word)
    expect(out.code).toBe(64)
    expect(out.stderr).toContain('unknown command (not shown)')
    expect(out.stderr).not.toContain(word)
  })

  it.each(words)('as a config path: %s', async (word) => {
    const out = await h.run('list', '--config', word)
    expect(out.code).toBe(64)
    expect(out.stderr).toContain('cannot read the config file (not shown)')
    expect(out.stderr).not.toContain('hunter2')
    expect(out.stderr).not.toContain('host')
  })

  it.each(words)('as an experiment name: %s', async (word) => {
    await seedHostile()
    const out = await h.run('activate', 'hostile', word, '--yes')
    expect(out.code).toBe(3)
    expect(out.stderr).toContain('has no experiment named (not shown)')
    expect(out.stderr).not.toContain(word)
  })

  it('an ordinary mistyped word is still printed', async () => {
    expect((await h.run('lsit')).stderr).toContain("unknown command 'lsit'")
  })
})

describe('explain names no instance when it finds none', () => {
  it('prints neither argument when they are swapped', async () => {
    const out = await h.run('explain', 'user-42', 'paywall')
    expect(out.code).toBe(3)
    expect(out.stderr).toBe(
      'error: the instance has no document in this store: run openchameleon list (NOT_FOUND)\n',
    )
  })
})
