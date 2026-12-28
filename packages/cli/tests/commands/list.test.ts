import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { s3, type S3AdapterOptions } from '@openchameleon/s3'
import { sdkError } from '../../../s3/tests/helpers/fake-s3-client.js'
import { cellsOf, mostSevere, problemLine } from '@/commands/list.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
})
afterEach(() => h.cleanup())

const arm = (name: string) => ({ name, data: { n: 1 } })

/** The minute the library recorded for an activation made just now, as the table shows it. */
const MINUTE = /\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g

async function seed(
  instance: string,
  live: { name: string; label?: string } | null,
  prefix = '',
): Promise<void> {
  const handle = await h.manage(instance, prefix)
  await handle.createExperiment(
    { name: live?.name ?? 'idle', ...(live?.label === undefined ? {} : { label: live.label }) },
    arm('control'),
    [arm('b')],
    [50, 50],
  )
  if (live !== null) await handle.activateExperiment({ name: live.name })
}

describe('list, for a person', () => {
  it('shows each instance with its live experiment and label, sorted by instance', async () => {
    await seed('paywall', { name: 'paywall-2026', label: 'Paywall test, 2026' })
    await seed('onboarding', { name: 'steps' })
    await seed('checkout', null)
    const out = await h.run('list')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout.replace(MINUTE, 'YYYY-MM-DD HH:MM UTC')).toBe(
      [
        'instance    live experiment  split               live since            by  label',
        'checkout    -',
        'onboarding  steps            control 50%, b 50%  YYYY-MM-DD HH:MM UTC  -',
        'paywall     paywall-2026     control 50%, b 50%  YYYY-MM-DD HH:MM UTC  -   Paywall test, 2026',
      ].join('\n') + '\n',
    )
  })

  it('says so when there are no instances', async () => {
    expect(await h.run('list')).toMatchObject({
      code: 0,
      stdout: 'no instances under this bucket and prefix\n',
    })
  })

  it('lists with one listing and one read per instance, writing nothing', async () => {
    await seed('a', null)
    await seed('b', null)
    h.fake.calls.length = 0
    await h.run('list')
    const calls = h.fake.calls.map((c) => c.command).sort()
    expect(calls).toEqual(['GetObject', 'GetObject', 'ListObjectsV2'])
  })

  it('ignores keys that are not instance documents', async () => {
    await seed('paywall', null)
    h.fake.seed('.openchameleon-init', new Uint8Array(1))
    h.fake.seed('notes.txt', new Uint8Array(1))
    h.fake.seed('Upper.json', new Uint8Array(1))
    const out = await h.run('list', '--json')
    expect((out.json() as { instances: { name: string }[] }).instances.map((i) => i.name)).toEqual([
      'paywall',
    ])
  })

  it('stays under the environment prefix', async () => {
    await h.config({ dev: { bucket: FAKE_BUCKET, prefix: 'app' } })
    await seed('inside', null, 'app')
    await seed('outside', null)
    const out = await h.run('list', '--json')
    expect((out.json() as { instances: { name: string }[] }).instances.map((i) => i.name)).toEqual([
      'inside',
    ])
  })

  it('reads more instances than one batch', async () => {
    for (let i = 0; i < 11; i += 1) await seed(`inst-${String(i).padStart(2, '0')}`, null)
    const out = await h.run('list', '--json')
    expect((out.json() as { instances: unknown[] }).instances).toHaveLength(11)
  })
})

describe('list says since when a live experiment is live, and who made it so', () => {
  const liveOf = async (): Promise<Record<string, unknown>> => {
    const json = (await h.run('list', '--json')).json() as {
      instances: { live: Record<string, unknown> }[]
    }
    return json.instances[0]?.live as Record<string, unknown>
  }

  it('takes both from the last activation, not from an earlier one or a later change', async () => {
    const handle = await h.manage('paywall')
    await handle.createExperiment({ name: 'one' }, arm('control'), [arm('b')], [90, 10])
    await handle.activateExperiment({ name: 'one' }, { operator: 'first' })
    await handle.deactivateExperiment({ name: 'one' }, { operator: 'stopper' })
    await handle.activateExperiment({ name: 'one' }, { operator: 'alice' })
    const labelled = await handle.updateExperiment(
      { name: 'one' },
      { label: 'L' },
      { operator: 'editor' },
    )
    expect(await liveOf()).toEqual({
      name: 'one',
      label: 'L',
      arms: [
        { name: 'control', split: 90 },
        { name: 'b', split: 10 },
      ],
      activatedAt: labelled.activatedAt,
      activatedBy: 'alice',
    })
    expect((await h.run('list')).stdout).toContain('control 90%, b 10%')
  })

  it('counts a swap that made it live as its activation', async () => {
    const handle = await h.manage('paywall')
    await handle.createExperiment({ name: 'one' }, arm('control'), [arm('b')], [50, 50])
    await handle.createExperiment({ name: 'two' }, arm('control'), [arm('b')], [50, 50])
    await handle.activateExperiment({ name: 'one' }, { operator: 'alice' })
    const { to } = await handle.swapExperiment({ name: 'one' }, { name: 'two' }, { operator: 'bo' })
    expect(await liveOf()).toMatchObject({
      name: 'two',
      activatedAt: to.activatedAt,
      activatedBy: 'bo',
    })
  })

  it('leaves activatedBy out when nobody was recorded', async () => {
    await seed('paywall', { name: 'paywall-2026' })
    expect(await liveOf()).not.toHaveProperty('activatedBy')
  })
})

describe('list --json', () => {
  it('prints the instances with their live experiment', async () => {
    await seed('paywall', { name: 'paywall-2026', label: 'Paywall test, 2026' })
    await seed('checkout', null)
    expect((await h.run('list', '--json')).json()).toEqual({
      instances: [
        { name: 'checkout', live: null },
        {
          name: 'paywall',
          live: {
            name: 'paywall-2026',
            label: 'Paywall test, 2026',
            arms: [
              { name: 'control', split: 50 },
              { name: 'b', split: 50 },
            ],
            activatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
          },
        },
      ],
    })
  })

  it('prints an empty list as JSON', async () => {
    expect((await h.run('list', '--json')).json()).toEqual({ instances: [] })
  })
})

describe('list fails with the documented exit code', () => {
  it('4 when the store cannot be reached', async () => {
    await h.config({ dev: { bucket: 'no-such-bucket' } })
    const out = await h.run('list', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toMatchObject({
      error: {
        code: 'STORE_UNREACHABLE',
        message: 'the store could not be reached: check the bucket name and region',
      },
    })
  })

  it('4, after printing every instance, when one document cannot be used', async () => {
    await seed('good', { name: 'x' })
    h.fake.seed('bad.json', new TextEncoder().encode('nonsense'))
    const out = await h.run('list')
    expect(out.code).toBe(4)
    expect(out.stdout).toMatch(/good\s+x/)
    expect(out.stdout).toMatch(/bad\s+! INVALID_DOCUMENT/)
    const json = await h.run('list', '--json')
    expect(json.code).toBe(4)
    expect(json.json()).toMatchObject({
      instances: [
        { name: 'bad', error: { code: 'INVALID_DOCUMENT' } },
        { name: 'good', live: { name: 'x' } },
      ],
    })
  })

  it('64 when given an argument', async () => {
    expect((await h.run('list', 'extra')).code).toBe(64)
  })
})

describe('list prints a stored label and a failing row without raw controls', () => {
  it('the live label, read from a document', async () => {
    await seed('paywall', { name: 'paywall-2026', label: 'Paywall\u202e test\u2029' })
    const out = await h.run('list')
    expect(out.stdout).toContain('Paywall? test?')
    expect(out.stdout).not.toMatch(/[\u2029\u202e]/)
  })

  it('every cell of a row: instance name, live name, split, operator and label', () => {
    const live = {
      name: 'c\u009bd',
      label: 'e\u2029f',
      arms: [
        { name: 'g\u202eh', split: 50.01 },
        { name: 'i', split: 49.99 },
      ],
      activatedAt: '2026-12-20T14:03:59.999Z',
      activatedBy: 'j\u202ek',
    }
    expect(cellsOf({ name: 'a\u202eb', live })).toEqual([
      'a?b',
      'c?d',
      'g?h 50.01%, i 49.99%',
      '2026-12-20 14:03 UTC',
      'j?k',
      'e?f',
    ])
    expect(cellsOf({ name: 'a\u202eb', live: null })).toEqual(['a?b', '-'])
  })

  it('the code of an error row and the message beneath the table', () => {
    const row = {
      name: 'a\u202eb',
      live: null,
      error: { code: 'X\u009bY', message: 'bad \u001b[2J thing\u202e' },
    }
    expect(cellsOf(row)).toEqual(['a?b', '! X?Y'])
    expect(problemLine(row)).toBe('  a?b: bad ?[2J thing?')
  })

  it('a long message is cut, and the cut message still ends the line', () => {
    const line = problemLine({
      name: 'a',
      live: null,
      error: { code: 'X', message: 'm'.repeat(500) },
    })
    expect(line.length).toBeLessThan(340)
    expect(line.endsWith('\u2026')).toBe(true)
  })

  it('the advice for a document of an earlier release is printed whole', async () => {
    // The longest instance name there is leaves the least room.
    const name = 'o'.repeat(64)
    h.fake.seed(`${name}.json`, new TextEncoder().encode('{"formatVersion":1,"experiments":[]}'))
    const out = await h.run('list')
    expect(out.code).toBe(4)
    expect(out.stdout).toMatch(/create its experiments again under new names .*aws-chameleon\)\n/)
  })
})

describe('list keeps its table to its columns when a row fails', () => {
  it('prints the code in the table and the message beneath it', async () => {
    await seed('good', { name: 'live-experiment', label: 'A label' })
    h.fake.seed('bad.json', new TextEncoder().encode('nonsense'))
    h.fake.seed('worse.json', new TextEncoder().encode('{"formatVersion":2,"experiments":"no"}'))
    const out = await h.run('list')
    expect(out.code).toBe(4)
    const [header, ...rows] = out.stdout.split('\n')
    const messageAt = rows.indexOf('could not be read:')
    expect(messageAt).toBeGreaterThan(0)
    // A failing row ends with its code.
    for (const name of ['bad', 'worse']) {
      expect(rows.find((line) => line.startsWith(`${name} `))).toMatch(/ ! [A-Z_]+$/)
    }
    // Every table line is as wide as the header's columns plus one code, not a message.
    for (const line of [header, ...rows.slice(0, messageAt - 1)]) {
      expect((line ?? '').length).toBeLessThan(120)
    }
    expect(rows.slice(messageAt + 1).filter((line) => line.startsWith('  bad: '))).toHaveLength(1)
    expect(rows.slice(messageAt + 1).filter((line) => line.startsWith('  worse: '))).toHaveLength(1)
  })

  it('has no block of messages when every row is fine', async () => {
    await seed('good', null)
    expect((await h.run('list')).stdout).not.toContain('could not be read')
  })

  it('exits with the most severe code of the failing rows: the highest', () => {
    expect(mostSevere([])).toBe(0)
    expect(mostSevere([{ exitCode: 0 }, { exitCode: 0 }])).toBe(0)
    expect(mostSevere([{ exitCode: 1 }, { exitCode: 4 }])).toBe(4)
    expect(mostSevere([{ exitCode: 4 }, { exitCode: 1 }, { exitCode: 3 }])).toBe(4)
    expect(mostSevere([{ exitCode: 1 }, { exitCode: 3 }, { exitCode: 2 }])).toBe(3)
  })

  it('--json keeps one row per instance, with the error beside its name', async () => {
    h.fake.seed('bad.json', new TextEncoder().encode('nonsense'))
    const out = await h.run('list', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toEqual({
      instances: [
        {
          name: 'bad',
          live: null,
          error: { code: 'INVALID_DOCUMENT', message: expect.any(String) },
        },
      ],
    })
  })
})

describe('list against an endpoint that is not a store', () => {
  let server: Server
  beforeEach(() => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test')
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  /** A server that answers every request 200 with a web page. */
  async function pageServer(): Promise<string> {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<html><body>Welcome to nginx</body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('exits 4, never "no instances" with exit 0', async () => {
    const endpoint = await pageServer()
    const adapter = s3({ bucket: 'b', endpoint })
    const out = await h.runWith(adapter, 'list')
    expect(out).toMatchObject({ code: 4, stdout: '' })
    expect(out.stderr).toBe('error: the store could not be listed (STORAGE_FAILED)\n')
    const json = await h.runWith(adapter, 'list', '--json')
    expect(json.code).toBe(4)
    expect(json.json()).toMatchObject({ error: { code: 'STORAGE_FAILED', exitCode: 4 } })
  })
})

describe('list when access is refused', () => {
  it('says the credentials may be missing or lack permission', async () => {
    const client = {
      send: () => Promise.reject(sdkError('AccessDenied', 403)),
    } as unknown as NonNullable<S3AdapterOptions['client']>
    const out = await h.runWith(s3({ bucket: FAKE_BUCKET, client }), 'list')
    expect(out.code).toBe(4)
    expect(out.stderr).toBe(
      'error: the store refused access: the credentials may be missing, or may lack permission to list the prefix (STORE_ACCESS_DENIED)\n',
    )
  })
})
