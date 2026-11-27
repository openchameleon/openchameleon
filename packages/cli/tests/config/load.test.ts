import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveTarget } from '@/config/load.js'
import { UsageError } from '@/errors.js'
import type { Flags } from '@/args.js'
import { harness, type Harness } from '../helpers/harness.js'

const NO_FLAGS: Flags = { json: false, yes: false, help: false, version: false, apply: false }
let h: Harness
beforeEach(async () => {
  h = await harness()
})
afterEach(() => h.cleanup())

const resolve = (flags: Partial<Flags> = {}) => resolveTarget({ ...NO_FLAGS, ...flags }, h.dir)
const usage = (message: string | RegExp) =>
  expect.objectContaining({ name: 'UsageError', message: expect.stringMatching(message) })

describe('one environment', () => {
  it('is used without --env', async () => {
    await h.config({ production: { bucket: 'exp-prod', region: 'us-east-1', prefix: 'app/' } })
    expect((await resolve()).target).toEqual({
      bucket: 'exp-prod',
      region: 'us-east-1',
      prefix: 'app/',
    })
  })

  it('may still be named with --env', async () => {
    await h.config({ dev: { bucket: 'exp-dev' } })
    expect((await resolve({ env: 'dev' })).target).toEqual({ bucket: 'exp-dev', prefix: '' })
  })

  it('refuses a name the file does not have, and lists the ones it has', async () => {
    await h.config({ dev: { bucket: 'exp-dev' } })
    await expect(resolve({ env: 'prod' })).rejects.toEqual(
      usage("no environment 'prod'.*it has dev"),
    )
  })
})

describe('several environments', () => {
  beforeEach(() =>
    h.config({
      dev: { bucket: 'exp-dev', region: 'us-east-1' },
      production: { bucket: 'exp-prod', prefix: 'app/' },
      local: { bucket: 'exp', endpoint: 'http://localhost:9000' },
    }),
  )

  it('need --env, and the error lists them', async () => {
    await expect(resolve()).rejects.toEqual(
      usage('3 environments, so --env is required: dev, production, local'),
    )
  })

  it('pick the one --env names', async () => {
    expect((await resolve({ env: 'production' })).target).toEqual({
      bucket: 'exp-prod',
      prefix: 'app/',
    })
    expect((await resolve({ env: 'local' })).target).toEqual({
      bucket: 'exp',
      prefix: '',
      endpoint: 'http://localhost:9000',
    })
  })

  it('refuse an inherited property name as an environment', async () => {
    await expect(resolve({ env: 'constructor' })).rejects.toEqual(
      usage("no environment 'constructor'"),
    )
  })
})

describe('--config', () => {
  it('reads the file it points at, relative to the working folder', async () => {
    await h.write(
      'conf/other.json',
      JSON.stringify({ environments: { x: { bucket: 'from-other' } } }),
    )
    expect((await resolve({ config: 'conf/other.json' })).target.bucket).toBe('from-other')
  })

  it('wins over openchameleon.config.json in the folder', async () => {
    await h.config({ dev: { bucket: 'default-file' } })
    await h.write('other.json', JSON.stringify({ environments: { x: { bucket: 'from-other' } } }))
    expect((await resolve({ config: 'other.json' })).target.bucket).toBe('from-other')
  })

  it('is an error when the file is not there', async () => {
    await expect(resolve({ config: 'missing.json' })).rejects.toEqual(
      usage("cannot read the config file '.*missing.json'"),
    )
  })

  it('is an error when the file is not JSON', async () => {
    await h.write('bad.json', 'environments: {}')
    await expect(resolve({ config: 'bad.json' })).rejects.toEqual(usage('is not valid JSON'))
  })
})

describe('flags without a config file', () => {
  it('make a target from --bucket alone', async () => {
    expect((await resolve({ bucket: 'one-off' })).target).toEqual({ bucket: 'one-off', prefix: '' })
  })

  it('take --endpoint and --prefix too', async () => {
    const { target } = await resolve({
      bucket: 'b',
      endpoint: 'http://127.0.0.1:9000',
      prefix: 'p/',
    })
    expect(target).toEqual({ bucket: 'b', prefix: 'p/', endpoint: 'http://127.0.0.1:9000' })
  })

  it('need --bucket', async () => {
    await expect(resolve({ prefix: 'p' })).rejects.toEqual(usage('no config file found'))
  })

  it('cannot be combined with --env', async () => {
    await expect(resolve({ bucket: 'b', env: 'dev' })).rejects.toEqual(
      usage('--env needs a config file'),
    )
  })
})

describe('flags with a config file', () => {
  it('override the fields of the chosen environment', async () => {
    await h.config({ dev: { bucket: 'exp-dev', prefix: 'a/' } })
    const { target } = await resolve({
      bucket: 'other',
      prefix: '',
      endpoint: 'https://r2.example.com',
    })
    expect(target).toEqual({ bucket: 'other', prefix: '', endpoint: 'https://r2.example.com' })
  })
})

describe('a config file with credentials is refused, naming the field', () => {
  it.each([
    ['accessKeyId', { bucket: 'b', accessKeyId: 'x' }, 'environments.dev.accessKeyId'],
    ['secretAccessKey', { bucket: 'b', secretAccessKey: 'x' }, 'environments.dev.secretAccessKey'],
    [
      'aws_session_token',
      { bucket: 'b', aws_session_token: 'x' },
      'environments.dev.aws_session_token',
    ],
    [
      'credentials, nested',
      { bucket: 'b', options: { credentials: {} } },
      'environments.dev.options.credentials',
    ],
    ['password', { bucket: 'b', Password: 'x' }, 'environments.dev.Password'],
  ])('%s in an environment', async (_name, environment, field) => {
    await h.config({ dev: environment })
    await expect(resolve()).rejects.toEqual(
      usage(`must not hold credentials: remove the field '${field}'`),
    )
  })

  it('at the top of the file', async () => {
    await h.write(
      'openchameleon.config.json',
      JSON.stringify({ secret: 'x', environments: { dev: { bucket: 'b' } } }),
    )
    await expect(resolve()).rejects.toEqual(usage("remove the field 'secret'"))
  })

  it('and never prints the value', async () => {
    await h.config({ dev: { bucket: 'b', secretAccessKey: 'hunter2-value' } })
    const error = await resolve().catch((e: Error) => e)
    expect((error as Error).message).not.toContain('hunter2-value')
  })

  it('but an environment may be named after a credential word', async () => {
    await h.config({ 'secret-sandbox': { bucket: 'b' } })
    expect((await resolve()).target.bucket).toBe('b')
  })
})

describe('a malformed config file is a usage error', () => {
  it.each([
    ['not an object', '[]', 'must hold a JSON object'],
    ['no environments', '{}', "needs an 'environments' object"],
    ['empty environments', '{"environments":{}}', "needs an 'environments' object"],
    [
      'an unknown top-level field',
      '{"environments":{"d":{"bucket":"b"}},"extra":1}',
      "unknown field 'extra'",
    ],
    [
      'an unknown environment field',
      '{"environments":{"d":{"bucket":"b","bukket":"x"}}}',
      "unknown field 'bukket' in environment 'd'",
    ],
    [
      'a non-string field',
      '{"environments":{"d":{"bucket":5}}}',
      "field 'bucket' of environment 'd' must be a string",
    ],
    ['no bucket', '{"environments":{"d":{"region":"r"}}}', "environment 'd' needs a 'bucket'"],
    [
      'an environment that is not an object',
      '{"environments":{"d":"b"}}',
      "environment 'd' must be an object",
    ],
  ])('%s', async (_name, content, message) => {
    await h.write('openchameleon.config.json', content)
    await expect(resolve()).rejects.toEqual(usage(message))
  })
})

describe('the endpoint', () => {
  it.each([
    'http://localhost:9000',
    'http://127.0.0.1:9000',
    'http://[::1]:9000',
    'http://minio.localhost:9000',
    'https://r2.example.com',
  ])('gives no advice for %s', async (endpoint) => {
    expect((await resolve({ bucket: 'b', endpoint })).warnings).toEqual([])
  })

  it.each(['http://minio.example.com:9000', 'http://10.0.0.5:9000'])(
    'advises HTTPS for %s, as a warning that does not stop the command',
    async (endpoint) => {
      const { warnings, target } = await resolve({ bucket: 'b', endpoint })
      expect(warnings).toEqual([expect.stringContaining('is not HTTPS')])
      expect(target.endpoint).toBe(endpoint)
    },
  )

  it('refuses something that is not a URL', async () => {
    await expect(resolve({ bucket: 'b', endpoint: 'minio' })).rejects.toBeInstanceOf(UsageError)
  })

  it('refuses a scheme that is not http or https', async () => {
    await expect(resolve({ bucket: 'b', endpoint: 'ftp://example.com' })).rejects.toEqual(
      usage('must be an https:// or http:// URL'),
    )
  })

  it('names only the origin in the HTTPS advice, never the path, query or fragment', async () => {
    const { warnings } = await resolve({
      bucket: 'b',
      endpoint: 'http://minio.example.com:9000/base/path?token=abc123#frag',
    })
    expect(warnings).toEqual([
      "the endpoint 'http://minio.example.com:9000' is not HTTPS: use https:// for any store that is not on this machine",
    ])
  })
})

describe('an endpoint that holds a user name or password', () => {
  const SECRET = 'hunter2'
  const refused = usage('must not hold a user name or password')

  /** The message of the refusal, which must not hold the secret or the URL. */
  async function refusal(promise: Promise<unknown>): Promise<string> {
    const error = (await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    )) as Error | undefined
    expect(error).toBeInstanceOf(UsageError)
    return error?.message ?? ''
  }

  it.each([
    ['http, as --endpoint', `http://user:${SECRET}@example.com/`],
    ['https, as --endpoint', `https://user:${SECRET}@example.com/`],
    ['a user name alone', `https://${SECRET}@example.com/`],
    ['an empty user name and a password', `https://:${SECRET}@example.com/`],
    ['a local http store', `http://user:${SECRET}@localhost:9000`],
  ])('refuses %s, without printing it', async (_name, endpoint) => {
    await expect(resolve({ bucket: 'b', endpoint })).rejects.toEqual(refused)
    const message = await refusal(resolve({ bucket: 'b', endpoint }))
    expect(message).not.toContain(SECRET)
    expect(message).not.toContain('example.com')
  })

  it('refuses one in the chosen environment of a config file', async () => {
    await h.config({ dev: { bucket: 'b', endpoint: `https://u:${SECRET}@h.example/` } })
    await expect(resolve()).rejects.toEqual(refused)
    const message = await refusal(resolve())
    expect(message).not.toContain(SECRET)
    expect(message).toContain("environment 'dev'")
  })

  it('refuses one in an environment that is not chosen', async () => {
    await h.config({
      dev: { bucket: 'b' },
      other: { bucket: 'c', endpoint: `https://u:${SECRET}@h.example/` },
    })
    await expect(resolve({ env: 'dev' })).rejects.toEqual(refused)
  })

  it('refuses one that --endpoint puts over a clean environment', async () => {
    await h.config({ dev: { bucket: 'b', endpoint: 'https://clean.example' } })
    await expect(resolve({ endpoint: `https://u:${SECRET}@h.example/` })).rejects.toEqual(refused)
  })

  it('reports a malformed URL without repeating it, secret included', async () => {
    const malformed = await refusal(
      resolve({ bucket: 'b', endpoint: `http://user:${SECRET}@exa mple.com/` }),
    )
    expect(malformed).toBe('the endpoint is not a valid URL')
    // Read as a URL whose scheme is "user:", so it is refused for its scheme, still without echo.
    const schemeOnly = await refusal(resolve({ bucket: 'b', endpoint: `user:${SECRET}@minio` }))
    expect(schemeOnly).not.toContain(SECRET)
  })

  it('accepts an endpoint with no user name or password', async () => {
    expect((await resolve({ bucket: 'b', endpoint: 'https://r2.example.com/' })).warnings).toEqual(
      [],
    )
  })
})
