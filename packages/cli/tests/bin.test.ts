import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildBin } from './helpers/build-bin.js'
import { fakeS3Server, type FakeS3Server } from './helpers/fake-s3-server.js'

/**
 * The executable run as a user runs it: a child `node` process, real argument parsing, real exit
 * codes. The store is a local server that speaks S3, so the real SDK client and the real adapter are
 * used; nothing leaves this machine.
 */
let bin = ''
let dir = ''
let server: FakeS3Server

const DOCUMENT = JSON.stringify({
  formatVersion: 2,
  experiments: [
    {
      name: 'paywall-2026',
      label: 'Paywall test, 2026',
      unit: 'user',
      seed: 17,
      algorithmVersion: 2,
      splits: [5000, 5000],
      control: { name: 'control', data: { layout: 'classic' } },
      variations: [{ name: 'slideshow', data: { layout: 'slideshow' } }],
      history: [
        { change: 'create', at: '2026-11-01T10:00:00.000Z', revision: 1 },
        { change: 'activate', at: '2026-11-02T10:00:00.000Z', revision: 1, operator: 'alice' },
      ],
    },
  ],
})

beforeAll(async () => {
  bin = await buildBin()
  dir = await mkdtemp(join(tmpdir(), 'openchameleon-e2e-'))
  server = await fakeS3Server({ 'paywall.json': DOCUMENT, 'prefixed/app/shop.json': DOCUMENT })
}, 120_000)

afterAll(async () => {
  await server.close()
  await rm(dir, { recursive: true, force: true })
  await rm(join(bin, '..'), { recursive: true, force: true })
})

interface Ran {
  code: number
  stdout: string
  stderr: string
}

/** Run the built bin in `dir` with a clean environment: dummy credentials, no profile, no metadata call. */
function openchameleon(...args: string[]): Promise<Ran> {
  return openchameleonWith({}, ...args)
}

/** The same, with these variables added to the environment. */
function openchameleonWith(extra: NodeJS.ProcessEnv, ...args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [bin, ...args],
      {
        cwd: dir,
        timeout: 30_000,
        env: {
          AWS_ACCESS_KEY_ID: 'test',
          AWS_SECRET_ACCESS_KEY: 'test',
          AWS_EC2_METADATA_DISABLED: 'true',
          AWS_CONFIG_FILE: join(dir, 'no-config'),
          AWS_SHARED_CREDENTIALS_FILE: join(dir, 'no-credentials'),
          ...extra,
        },
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1
        resolve({ code, stdout, stderr })
      },
    )
  })
}

const store = (): string[] => ['--bucket', 'the-bucket', '--endpoint', server.url]

// Each test starts Node, which a loaded machine can take seconds to do. The limit is past the child's own, so
// a hung command fails with its exit code and output, not as a bare test timeout.
describe('the executable, as a user runs it', { timeout: 45_000 }, () => {
  it('exit 0: --version prints the version', async () => {
    const out = await openchameleon('--version')
    expect(out.code).toBe(0)
    expect(out.stdout).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('exit 0: validate passes a good file', async () => {
    await writeFile(
      join(dir, 'e.json'),
      JSON.stringify({
        name: 'x',
        control: { name: 'control', data: 1 },
        variations: [{ name: 'v', data: 2 }],
        splits: [50, 50],
      }),
    )
    const out = await openchameleon('validate', 'e.json')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain("ok: 'x'")
  })

  it('exit 1: validate refuses a bad file, as a JSON error with --json', async () => {
    await writeFile(
      join(dir, 'bad.json'),
      JSON.stringify({
        name: 'x',
        control: { name: 'control', data: 1 },
        variations: [{ name: 'v', data: 2 }],
        splits: [50, 40],
      }),
    )
    const out = await openchameleon('validate', 'bad.json', '--json')
    expect(out.code).toBe(1)
    expect(JSON.parse(out.stdout)).toMatchObject({
      error: { code: 'INVALID_SPLIT_TABLE', exitCode: 1 },
    })
  })

  it('exit 0: list and show read through the real S3 client', async () => {
    const list = await openchameleon('list', ...store())
    expect(list.code).toBe(0)
    expect(list.stdout).toMatch(
      /paywall\s+paywall-2026\s+control 50 %, slideshow 50 %\s+2026-11-02 10:00 UTC\s+alice\s+Paywall test, 2026/,
    )
    const show = await openchameleon('show', 'paywall', ...store())
    expect(show.code).toBe(0)
    expect(show.stdout).toContain('paywall-2026  [live]  Paywall test, 2026')
    const json = await openchameleon('show', 'paywall', '--json', ...store())
    expect(JSON.parse(json.stdout)).toEqual(JSON.parse(DOCUMENT))
  })

  it('exit 0: a prefix from the config file is applied', async () => {
    await writeFile(
      join(dir, 'openchameleon.config.json'),
      JSON.stringify({
        environments: {
          local: { bucket: 'the-bucket', endpoint: server.url, prefix: 'prefixed/app' },
        },
      }),
    )
    const out = await openchameleon('list', '--json')
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual({
      instances: [
        {
          name: 'shop',
          live: {
            name: 'paywall-2026',
            label: 'Paywall test, 2026',
            arms: [
              { name: 'control', split: 50 },
              { name: 'slideshow', split: 50 },
            ],
            activatedAt: '2026-11-02T10:00:00.000Z',
            activatedBy: 'alice',
          },
        },
      ],
    })
    await rm(join(dir, 'openchameleon.config.json'))
  })

  it('exit 3: show of an instance with no document', async () => {
    const out = await openchameleon('show', 'missing', ...store())
    expect(out.code).toBe(3)
    expect(out.stderr).toContain('NOT_FOUND')
  })

  it('exit 4: the store refuses access', async () => {
    const out = await openchameleon(
      'list',
      '--bucket',
      'someone-elses',
      '--endpoint',
      server.url,
      '--json',
    )
    expect(out.code).toBe(4)
    expect(JSON.parse(out.stdout)).toMatchObject({ error: { code: 'STORE_ACCESS_DENIED' } })
  })

  it('exit 64: an unknown command and an unknown flag', async () => {
    expect((await openchameleon('frobnicate')).code).toBe(64)
    expect((await openchameleon('list', '--nope')).code).toBe(64)
    expect((await openchameleon()).code).toBe(64)
  })

  it('exit 64: delete-instance is not a command', async () => {
    const out = await openchameleon('delete-instance', 'paywall', ...store())
    expect(out.code).toBe(64)
    expect(out.stderr).toContain("unknown command 'delete-instance'")
  })
})

describe('the write commands through the real S3 client', { timeout: 30_000 }, () => {
  const experiment = JSON.stringify({
    name: 'fresh',
    control: { name: 'control', data: { layout: 'classic' } },
    variations: [{ name: 'slideshow', data: { layout: 'slideshow' } }],
    splits: [50, 50],
  })

  it('exit 0: init, create, activate and deactivate write conditionally and under the prefix', async () => {
    const own = await fakeS3Server({})
    try {
      const flags = ['--bucket', 'the-bucket', '--endpoint', own.url, '--prefix', 'team/app']
      await writeFile(join(dir, 'fresh.json'), experiment)

      const init = await openchameleon('init', ...flags)
      expect(init.code).toBe(0)
      expect(new Set(own.puts)).toEqual(new Set(['team/app/.openchameleon-init']))

      const created = await openchameleon(
        'create',
        'shop',
        'fresh.json',
        '--operator',
        'alice',
        ...flags,
      )
      expect(created.code).toBe(0)
      expect(created.stdout).toContain("create 'fresh' in 'shop': done")
      expect(own.stored('team/app/shop.json')).toContain('"fresh"')

      const activated = await openchameleon(
        'activate',
        'shop',
        'fresh',
        '--yes',
        '--json',
        ...flags,
      )
      expect(activated.code).toBe(0)
      expect(JSON.parse(activated.stdout)).toMatchObject({
        experiment: { name: 'fresh', state: 'live' },
      })

      const shown = await openchameleon('show', 'shop', '--json', ...flags)
      expect(JSON.stringify(JSON.parse(shown.stdout))).toContain('"operator":"alice"')
      expect(own.puts.filter((key) => key !== 'team/app/.openchameleon-init')).toEqual([
        'team/app/shop.json',
        'team/app/shop.json',
      ])
      expect(own.puts.every((key) => key.startsWith('team/app/'))).toBe(true)
    } finally {
      await own.close()
    }
  })

  it('OPENCHAMELEON_OPERATOR in the environment is recorded as the operator', async () => {
    const own = await fakeS3Server({ 'paywall.json': DOCUMENT })
    try {
      const flags = ['--bucket', 'the-bucket', '--endpoint', own.url]
      const env = { OPENCHAMELEON_OPERATOR: 'from-the-shell' }
      const out = await openchameleonWith(
        env,
        'deactivate',
        'paywall',
        'paywall-2026',
        '--yes',
        ...flags,
      )
      expect([out.code, out.stderr]).toEqual([0, ''])
      const shown = await openchameleon('show', 'paywall', '--json', ...flags)
      expect(JSON.stringify(JSON.parse(shown.stdout))).toContain('"operator":"from-the-shell"')
    } finally {
      await own.close()
    }
  })

  it('exit 1: a change to a live experiment with no terminal and no --yes writes nothing', async () => {
    const own = await fakeS3Server({ 'paywall.json': DOCUMENT })
    try {
      const out = await openchameleon(
        'deactivate',
        'paywall',
        'paywall-2026',
        '--bucket',
        'the-bucket',
        '--endpoint',
        own.url,
      )
      expect(out.code).toBe(1)
      expect(out.stderr).toContain('(CONFIRMATION_REQUIRED)')
      expect(out.stderr).toContain('state: "live" -> "stopped"')
      expect(own.puts).toEqual([])
    } finally {
      await own.close()
    }
  })

  it('exit 4: init on a store that ignores conditional writes says so', async () => {
    const lax = await fakeS3Server({}, { ignoreConditions: true })
    try {
      const out = await openchameleon('init', '--bucket', 'the-bucket', '--endpoint', lax.url)
      expect(out.code).toBe(4)
      expect(out.stderr).toContain('does not honour conditional writes')
      expect(new Set(lax.puts)).toEqual(new Set(['.openchameleon-init']))
    } finally {
      await lax.close()
    }
  })
})
