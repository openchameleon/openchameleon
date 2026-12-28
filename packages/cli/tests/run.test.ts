import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COMMANDS } from '@/commands/index.js'
import pkg from '../package.json' with { type: 'json' }
import { FAKE_BUCKET, experimentFile, harness, type Harness } from './helpers/harness.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
})
afterEach(() => h.cleanup())

describe('help and version (exit 0)', () => {
  it('--help prints the commands, the options and the exit codes', async () => {
    const out = await h.run('--help')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    for (const text of [
      'openchameleon list',
      'openchameleon show <instance>',
      'openchameleon validate <file>',
      '--config <path>',
      '--env <name>',
      '--json',
      '64 wrong usage',
    ]) {
      expect(out.stdout).toContain(text)
    }
    for (const name of [
      'init',
      'create <instance> <file>',
      'update <instance> <experiment> [file]',
      'activate <instance> <experiment>',
      'deactivate <instance> <experiment>',
      'archive <instance> <experiment>',
      'unarchive <instance> <experiment>',
      'delete <instance> <experiment>',
      'swap <instance> <from> <to>',
    ]) {
      expect(out.stdout).toContain(`openchameleon ${name}`)
    }
    expect(out.stdout).not.toContain('coming in a later version')
    expect(out.stdout).not.toContain('delete-instance')
  })

  it('--help works after a command too, and touches no store', async () => {
    expect((await h.run('show', '--help')).code).toBe(0)
    expect(h.targets).toEqual([])
  })

  it('--version prints the package version', async () => {
    expect(await h.run('--version')).toMatchObject({ code: 0, stdout: `${pkg.version}\n` })
    expect((await h.run('-v')).stdout).toBe(`${pkg.version}\n`)
  })
})

describe('wrong usage (exit 64)', () => {
  it('no command', async () => {
    const out = await h.run()
    expect(out).toMatchObject({ code: 64, stdout: '' })
    expect(out.stderr).toBe(
      'error: no command given: run openchameleon --help for the list (USAGE)\n',
    )
  })

  it('an unknown command', async () => {
    const out = await h.run('frobnicate')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe(
      "error: unknown command 'frobnicate': run openchameleon --help for the list (USAGE)\n",
    )
  })

  it('an unknown flag', async () => {
    const out = await h.run('list', '--nope')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe("error: unknown option '--nope' (USAGE)\n")
  })

  it('delete-instance does not exist: no command deletes a file (exit 64, nothing touched)', async () => {
    const out = await h.run('delete-instance', 'paywall')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe(
      "error: unknown command 'delete-instance': run openchameleon --help for the list (USAGE)\n",
    )
    expect(h.targets).toEqual([])
    expect(h.fake.calls).toEqual([])
  })

  it('no command in the table deletes a file or an instance', () => {
    expect(
      COMMANDS.map((command) => command.name).filter((name) => /instance|rm|remove/.test(name)),
    ).toEqual([])
  })

  it('a missing config file with no --bucket', async () => {
    const out = await h.run('list')
    expect(out.code).toBe(64)
    expect(out.stderr).toContain('no config file found')
  })

  it('many environments and no --env', async () => {
    await h.config({ a: { bucket: FAKE_BUCKET }, b: { bucket: FAKE_BUCKET } })
    const out = await h.run('list')
    expect(out.code).toBe(64)
    expect(out.stderr).toContain('2 environments, so --env is required: a, b')
  })

  it('a config file that holds credentials', async () => {
    await h.config({ a: { bucket: FAKE_BUCKET, secretAccessKey: 'x' } })
    const out = await h.run('list')
    expect(out.code).toBe(64)
    expect(out.stderr).toContain("remove the field 'environments.a.secretAccessKey'")
  })
})

describe('--json also covers errors', () => {
  it('a usage error is an error document on stdout', async () => {
    const out = await h.run('frobnicate', '--json')
    expect(out).toMatchObject({ code: 64, stderr: '' })
    expect(out.json()).toEqual({
      error: {
        code: 'USAGE',
        message: "unknown command 'frobnicate': run openchameleon --help for the list",
        exitCode: 64,
      },
    })
  })

  it('a bad flag is an error document even though the line could not be parsed', async () => {
    const out = await h.run('list', '--nope', '--json')
    expect(out.code).toBe(64)
    expect(out.json()).toMatchObject({ error: { code: 'USAGE' } })
  })
})

describe('the config and the flags reach the store', () => {
  it('a single environment is used without --env', async () => {
    await h.config({ only: { bucket: FAKE_BUCKET, prefix: 'app/' } })
    await h.run('list')
    expect(h.targets).toEqual([{ bucket: FAKE_BUCKET, prefix: 'app/' }])
  })

  it('--env picks one of several', async () => {
    await h.config({ a: { bucket: 'bucket-a' }, b: { bucket: FAKE_BUCKET } })
    expect((await h.run('list', '--env', 'b')).code).toBe(0)
    expect(h.targets).toEqual([{ bucket: FAKE_BUCKET, prefix: '' }])
  })

  it('--config points at another file', async () => {
    await h.write(
      'elsewhere/oc.json',
      JSON.stringify({ environments: { x: { bucket: FAKE_BUCKET } } }),
    )
    expect((await h.run('list', '--config', 'elsewhere/oc.json')).code).toBe(0)
  })

  it('flags alone work with no file', async () => {
    const out = await h.run(
      'list',
      '--bucket',
      FAKE_BUCKET,
      '--prefix',
      'p',
      '--endpoint',
      'http://localhost:9',
    )
    expect(out.code).toBe(0)
    expect(h.targets).toEqual([
      { bucket: FAKE_BUCKET, prefix: 'p', endpoint: 'http://localhost:9' },
    ])
  })

  it('a non-HTTPS endpoint warns on stderr and still runs', async () => {
    const out = await h.run(
      'list',
      '--bucket',
      FAKE_BUCKET,
      '--endpoint',
      'http://minio.example.com',
    )
    expect(out.code).toBe(0)
    expect(out.stderr).toBe(
      "warning: the endpoint 'http://minio.example.com' is not HTTPS: use https:// for any store that is not on this machine\n",
    )
    expect(out.stdout).toBe('no instances under this bucket and prefix\n')
  })

  it('--operator is accepted by every command and changes nothing on a read', async () => {
    await h.write('e.json', experimentFile())
    expect((await h.run('validate', 'e.json', '--operator', 'alice')).code).toBe(0)
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    expect((await h.run('list', '--operator', 'alice')).code).toBe(0)
  })
})

describe('an endpoint with a password', () => {
  const SECRET = 'hunter2'

  it.each([
    [
      '--endpoint over http',
      ['--bucket', FAKE_BUCKET, '--endpoint', `http://user:${SECRET}@example.com/`],
    ],
    [
      '--endpoint over https',
      ['--bucket', FAKE_BUCKET, '--endpoint', `https://user:${SECRET}@example.com/`],
    ],
    [
      '--endpoint that is malformed',
      ['--bucket', FAKE_BUCKET, '--endpoint', `http://user:${SECRET}@exa mple.com/`],
    ],
  ])('%s is refused (64) and the password is on no stream', async (_name, flags) => {
    for (const extra of [[], ['--json']]) {
      const out = await h.run('list', ...flags, ...extra)
      expect(out.code).toBe(64)
      expect(out.stdout + out.stderr).not.toContain(SECRET)
      expect(h.targets).toEqual([])
    }
  })

  it('in the config file is refused (64) and the password is on no stream', async () => {
    await h.config({ dev: { bucket: FAKE_BUCKET, endpoint: `https://u:${SECRET}@h.example/` } })
    const out = await h.run('list')
    expect(out.code).toBe(64)
    expect(out.stdout + out.stderr).not.toContain(SECRET)
    expect(out.stderr).not.toContain('h.example')
  })

  it('does not reach the store', async () => {
    await h.run('list', '--bucket', FAKE_BUCKET, '--endpoint', `https://u:${SECRET}@h.example/`)
    expect(h.fake.calls).toEqual([])
  })
})

describe('success (exit 0)', () => {
  it('a read command exits 0 and writes only to stdout', async () => {
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    expect(await h.run('list')).toMatchObject({ code: 0, stderr: '' })
  })
})
