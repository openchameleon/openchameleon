import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { S3Client } from '@aws-sdk/client-s3'
import { s3 } from '@/index.js'
import { FAKE_BUCKET, FAKE_OWNER, fakeS3, sdkError } from './helpers/fake-s3-client.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const MAX = 1024 * 1024

function setup(options: { prefix?: string; owner?: boolean } = {}, flaws = {}) {
  const fake = fakeS3(flaws)
  const adapter = s3({
    bucket: FAKE_BUCKET,
    prefix: options.prefix ?? 'docs',
    client: fake.client,
    ...(options.owner === true ? { expectedBucketOwner: FAKE_OWNER } : {}),
  })
  return { fake, adapter }
}

/** An adapter over a client whose every call throws what the test gives it. */
function throwing(thrown: unknown) {
  const client = { send: () => Promise.reject(thrown) } as unknown as S3Client
  return s3({ bucket: FAKE_BUCKET, prefix: 'docs', client })
}

describe('options', () => {
  it('rejects region and client together with a TypeError that names only the options', () => {
    const { fake } = setup()
    expect(() => s3({ bucket: 'secret-bucket', region: 'us-east-1', client: fake.client })).toThrow(
      new TypeError('s3(): pass either `region` or `client`, not both'),
    )
  })

  it('rejects an empty bucket, region, endpoint or expectedBucketOwner', () => {
    expect(() => s3({ bucket: '' })).toThrow(TypeError)
    expect(() => s3({ bucket: 'b', region: '' })).toThrow(TypeError)
    expect(() => s3({ bucket: 'b', endpoint: '' })).toThrow(TypeError)
    expect(() => s3({ bucket: 'b', expectedBucketOwner: '' })).toThrow(TypeError)
  })

  it('rejects endpoint and client together with a TypeError that names only the options', () => {
    const { fake } = setup()
    expect(() =>
      s3({ bucket: 'secret-bucket', endpoint: 'http://localhost:9000', client: fake.client }),
    ).toThrow(new TypeError('s3(): pass either `endpoint` or `client`, not both'))
  })

  it('accepts an endpoint, with or without a region, and sends nothing when built', () => {
    for (const options of [{}, { region: 'eu-west-1' }]) {
      const adapter = s3({ bucket: 'b', endpoint: 'http://localhost:9000', ...options })
      expect(adapter.capabilities).toEqual({ conditionalWrites: true })
    }
  })

  it('creates nothing and calls nothing until a method is called', () => {
    const { fake } = setup()
    expect(fake.calls).toEqual([])
  })

  it('accepts a region, and the default chain when neither is given', () => {
    expect(s3({ bucket: 'b', region: 'eu-west-1' }).capabilities).toEqual({
      conditionalWrites: true,
    })
    expect(s3({ bucket: 'b' }).capabilities).toEqual({ conditionalWrites: true })
  })
})

describe('a size limit that is not a positive integer', () => {
  it('read answers failed without a call for NaN, zero, a negative, a fraction or Infinity', async () => {
    const { fake, adapter } = setup()
    for (const maxBytes of [NaN, -1, 0, 1.5, Infinity, -Infinity]) {
      expect(await adapter.read('paywall.json', { maxBytes })).toEqual({
        ok: false,
        kind: 'failed',
      })
    }
    expect(fake.calls).toEqual([])
  })

  it('read answers failed without a call when no options are given', async () => {
    const { fake, adapter } = setup()
    const bare = adapter.read as unknown as (key: string, options?: null) => Promise<unknown>
    expect(await bare('paywall.json')).toEqual({ ok: false, kind: 'failed' })
    expect(await bare('paywall.json', undefined)).toEqual({ ok: false, kind: 'failed' })
    expect(await bare('paywall.json', null)).toEqual({ ok: false, kind: 'failed' })
    expect(fake.calls).toEqual([])
  })

  it('accepts the largest safe integer and refuses the first unsafe one', async () => {
    const { fake, adapter } = setup()
    fake.seed('docs/ok.json', bytes('0123456789'))
    expect(await adapter.read('ok.json', { maxBytes: Number.MAX_SAFE_INTEGER })).toMatchObject({
      ok: true,
      status: 'found',
    })
    const calls = fake.calls.length
    expect(await adapter.read('ok.json', { maxBytes: 2 ** 53 })).toEqual({
      ok: false,
      kind: 'failed',
    })
    expect(fake.calls).toHaveLength(calls)
  })
})

describe('keys outside the adapter', () => {
  it('a foreign key answers failed without a call, for read and write', async () => {
    const { fake, adapter } = setup()
    for (const key of ['docs/paywall.json', 'Paywall.json', 'a/b.json', 'x.lock', '../x.json']) {
      expect(await adapter.read(key, { maxBytes: MAX })).toEqual({ ok: false, kind: 'failed' })
      expect(await adapter.write(key, bytes('x'))).toEqual({ ok: false, kind: 'failed' })
    }
    expect(fake.calls).toEqual([])
  })

  it('a key that is not a string answers failed without a call, and never throws', async () => {
    const { fake, adapter } = setup()
    for (const key of [undefined, null, 7, {}] as unknown as string[]) {
      expect(await adapter.read(key, { maxBytes: MAX })).toEqual({ ok: false, kind: 'failed' })
      expect(await adapter.write(key, bytes('x'))).toEqual({ ok: false, kind: 'failed' })
    }
    expect(fake.calls).toEqual([])
  })

  it('a listing under a relative prefix asks the store for the adapter prefix plus it', async () => {
    const { fake, adapter } = setup()
    fake.seed('docs/alpha.json', bytes('1'))
    fake.seed('docs/beta.json', bytes('2'))
    const result = await adapter.list('a')
    expect(result.ok && result.entries.map((entry) => entry.key)).toEqual(['alpha.json'])
    expect(fake.calls[0]?.input.Prefix).toBe('docs/a')
  })

  it('the probe key is accepted for read and write, and stored under the prefix', async () => {
    const { fake, adapter } = setup()
    const key = '.openchameleon-init'
    const written = await adapter.write(key, bytes('probe'))
    expect(written.ok).toBe(true)
    expect((await adapter.read(key, { maxBytes: MAX })).ok).toBe(true)
    expect(fake.stored('docs/.openchameleon-init')).toBeDefined()
  })
})

describe('the adapter owns its prefix: keys are relative to it', () => {
  it('reads, writes and lists under the prefix, whatever way it is spelled', async () => {
    for (const prefix of ['app', 'app/', 'a/b']) {
      const { fake, adapter } = setup({ prefix })
      const root = prefix.endsWith('/') ? prefix : `${prefix}/`
      const created = await adapter.write('paywall.json', bytes('{}'))
      expect(created.ok).toBe(true)
      expect(fake.stored(`${root}paywall.json`)).toBeDefined()
      expect(await adapter.read('paywall.json', { maxBytes: MAX })).toMatchObject({ ok: true })
      const listing = await adapter.list('')
      expect(listing.ok && listing.entries.map((entry) => entry.key)).toEqual(['paywall.json'])
      const sent = fake.calls.map((call) => call.input.Key ?? call.input.Prefix)
      expect(sent).toEqual([`${root}paywall.json`, `${root}paywall.json`, root])
    }
  })

  it('does not see objects outside its prefix, even ones that look like instance documents', async () => {
    const { fake, adapter } = setup({ prefix: 'app' })
    fake.seed('paywall.json', bytes('root'))
    fake.seed('application/paywall.json', bytes('sibling'))
    fake.seed('app/paywall.json', bytes('mine'))
    expect(await adapter.read('paywall.json', { maxBytes: MAX })).toMatchObject({
      ok: true,
      bytes: bytes('mine'),
    })
    const listing = await adapter.list('')
    expect(listing.ok && listing.entries.map((entry) => entry.key)).toEqual(['paywall.json'])
  })

  it('skips a listed object whose key is outside the prefix, as a store that ignores Prefix would return it', async () => {
    // `zzzzb.json` would become the valid name `b.json` if only the prefix length were sliced off.
    const client = {
      send: () =>
        Promise.resolve({
          IsTruncated: false,
          Contents: [
            { Key: 'zzzzb.json', ETag: '"1"' },
            { Key: 'app/b.json', ETag: '"2"' },
          ],
        }),
    } as unknown as S3Client
    const adapter = s3({ bucket: 'b', prefix: 'app', client })
    expect(await adapter.list('')).toEqual({
      ok: true,
      entries: [{ key: 'b.json', version: '"2"' }],
    })
  })

  it('skips outside keys on every page of a listing from a store that ignores Prefix', async () => {
    const pages = [
      {
        IsTruncated: true,
        NextContinuationToken: 'page2',
        Contents: [
          { Key: 'zzzzb.json', ETag: '"1"' },
          { Key: 'app/a.json', ETag: '"2"' },
        ],
      },
      {
        IsTruncated: false,
        Contents: [
          { Key: 'app/c.json', ETag: '"3"' },
          { Key: 'zzzzd.json', ETag: '"4"' },
        ],
      },
    ]
    let call = 0
    const client = { send: () => Promise.resolve(pages[call++]) } as unknown as S3Client
    const adapter = s3({ bucket: 'b', prefix: 'app', client })
    expect(await adapter.list('')).toEqual({
      ok: true,
      entries: [
        { key: 'a.json', version: '"2"' },
        { key: 'c.json', version: '"3"' },
      ],
    })
    expect(call).toBe(2)
  })

  it('filters by the whole stored prefix, so list(p) from a store that ignores Prefix returns only keys starting with p', async () => {
    const client = {
      send: () =>
        Promise.resolve({
          IsTruncated: false,
          Contents: [
            { Key: 'app/x1.json', ETag: '"1"' },
            { Key: 'app/y1.json', ETag: '"2"' },
            { Key: 'zzzzx2.json', ETag: '"3"' },
          ],
        }),
    } as unknown as S3Client
    const adapter = s3({ bucket: 'b', prefix: 'app', client })
    expect(await adapter.list('x')).toEqual({
      ok: true,
      entries: [{ key: 'x1.json', version: '"1"' }],
    })
  })
})

describe('listing', () => {
  it('keeps only top-level instance documents with a valid name', async () => {
    const { fake, adapter } = setup()
    const kept = fake.seed('docs/paywall.json', bytes('1'))
    fake.seed('docs/nested/deep.json', bytes('2'))
    fake.seed('docs/paywall.json.lock', bytes('3'))
    fake.seed('docs/notes.txt', bytes('4'))
    fake.seed('docs/Upper.json', bytes('5'))
    fake.seed('docs/.openchameleon-init', bytes('6'))
    fake.seed('docs-other/sibling.json', bytes('7'))
    fake.seed('docs/.json', bytes('8'))
    fake.seed('other/paywall.json', bytes('9'))
    expect(await adapter.list('')).toEqual({
      ok: true,
      entries: [{ key: 'paywall.json', version: kept }],
    })
  })

  it('follows every continuation token across three pages', async () => {
    const { fake, adapter } = setup({}, { pageSize: 2 })
    for (const name of ['a', 'b', 'c', 'd', 'e']) fake.seed(`docs/${name}.json`, bytes(name))
    const result = await adapter.list('')
    expect(result.ok && result.entries.map((e) => e.key)).toEqual([
      'a.json',
      'b.json',
      'c.json',
      'd.json',
      'e.json',
    ])
    const lists = fake.calls.filter((call) => call.command === 'ListObjectsV2')
    expect(lists.map((call) => call.input.ContinuationToken)).toEqual([undefined, '2', '4'])
    expect(lists.every((call) => call.input.Prefix === 'docs/')).toBe(true)
  })

  it('an empty prefix lists from the bucket root, sending no Prefix', async () => {
    const { fake, adapter } = setup({ prefix: '' })
    fake.seed('a.json', bytes('a'))
    expect(await adapter.list('')).toMatchObject({ ok: true, entries: [{ key: 'a.json' }] })
    expect(fake.calls[0]?.input).not.toHaveProperty('Prefix')
  })

  it('answers failed instead of looping when a truncated page gives no way on, or repeats a token', async () => {
    // The stub gives up after a few calls, so a missing guard fails the test fast instead of hanging.
    const stuck = (page: object) => {
      const state = { calls: 0 }
      const client = {
        send: () => {
          state.calls += 1
          if (state.calls > 5) throw new Error('listing did not stop')
          return Promise.resolve(page)
        },
      } as unknown as S3Client
      return { adapter: s3({ bucket: 'b', client }), state }
    }
    const noToken = stuck({ Contents: [], IsTruncated: true })
    expect(await noToken.adapter.list('')).toEqual({ ok: false, kind: 'failed' })
    expect(noToken.state.calls).toBe(1)
    const repeated = stuck({ Contents: [], IsTruncated: true, NextContinuationToken: 't' })
    expect(await repeated.adapter.list('')).toEqual({ ok: false, kind: 'failed' })
    expect(repeated.state.calls).toBe(2)
  })
})

describe('reading', () => {
  it('answers tooLarge from the declared length and destroys the body unread', async () => {
    const { fake, adapter } = setup()
    fake.seed('docs/big.json', bytes('0123456789'))
    expect(await adapter.read('big.json', { maxBytes: 9 })).toEqual({
      ok: false,
      kind: 'tooLarge',
    })
    expect(fake.bodies).toHaveLength(1)
    expect(fake.bodies[0]?.chunksPulled).toBe(0)
    expect(fake.bodies[0]?.destroyed).toBe(true)
  })

  it('answers found at exactly maxBytes', async () => {
    const { fake, adapter } = setup()
    fake.seed('docs/ok.json', bytes('0123456789'))
    expect(await adapter.read('ok.json', { maxBytes: 10 })).toMatchObject({
      ok: true,
      status: 'found',
    })
  })

  it('stops reading at maxBytes + 1 when the declared length is smaller than the body', async () => {
    const { fake, adapter } = setup({}, { declaredLength: 3 })
    fake.seed('docs/liar.json', bytes('0123456789abcdef0123456789abcdef'))
    expect(await adapter.read('liar.json', { maxBytes: 5 })).toEqual({
      ok: false,
      kind: 'tooLarge',
    })
    // Four-byte chunks: the second one crosses the cap, the remaining six are never pulled.
    expect(fake.bodies[0]?.chunksPulled).toBeLessThanOrEqual(2)
    expect(fake.bodies[0]?.destroyed).toBe(true)
  })

  it('counts the bytes when the length is absent', async () => {
    const { fake, adapter } = setup({}, { omitContentLength: true })
    fake.seed('docs/nolen.json', bytes('0123456789'))
    expect(await adapter.read('nolen.json', { maxBytes: 9 })).toEqual({
      ok: false,
      kind: 'tooLarge',
    })
    expect(await adapter.read('nolen.json', { maxBytes: 10 })).toMatchObject({ ok: true })
  })

  it('a body shorter than its Content-Length is a failed read, not a shorter document', async () => {
    const { fake, adapter } = setup({}, { declaredLength: 11 })
    fake.seed('docs/cut.json', bytes('0123456789'))
    expect(await adapter.read('cut.json', { maxBytes: MAX })).toEqual({ ok: false, kind: 'failed' })
  })

  it('returns the ETag as the version and sends IfNoneMatch when given', async () => {
    const { fake, adapter } = setup()
    const etag = fake.seed('docs/a.json', bytes('a'))
    expect(await adapter.read('a.json', { maxBytes: MAX, ifNoneMatch: etag })).toEqual({
      ok: true,
      status: 'unchanged',
      version: etag,
    })
    expect(fake.calls[0]?.input.IfNoneMatch).toBe(etag)
  })

  it('does not send IfNoneMatch when none is given', async () => {
    const { fake, adapter } = setup()
    fake.seed('docs/a.json', bytes('a'))
    await adapter.read('a.json', { maxBytes: MAX })
    expect(fake.calls[0]?.input).not.toHaveProperty('IfNoneMatch')
  })

  it('answers failed for a response with no ETag, and for a body that is not a stream', async () => {
    const reply = (response: object) =>
      s3({ bucket: 'b', client: { send: () => Promise.resolve(response) } as unknown as S3Client })
    const key = 'a.json'
    expect(await reply({ Body: Readable.from([]) }).read(key, { maxBytes: 9 })).toEqual({
      ok: false,
      kind: 'failed',
    })
    expect(await reply({ ETag: '"e"', Body: 'text' }).read(key, { maxBytes: 9 })).toEqual({
      ok: false,
      kind: 'failed',
    })
  })
})

describe('writing', () => {
  it('sends IfNoneMatch: * for a new document and IfMatch for an update, never both or neither', async () => {
    const { fake, adapter } = setup()
    const created = await adapter.write('a.json', bytes('1'))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    await adapter.write('a.json', bytes('2'), created.version)
    const puts = fake.calls.filter((call) => call.command === 'PutObject')
    expect(puts[0]?.input).toMatchObject({ IfNoneMatch: '*' })
    expect(puts[0]?.input).not.toHaveProperty('IfMatch')
    expect(puts[1]?.input).toMatchObject({ IfMatch: created.version })
    expect(puts[1]?.input).not.toHaveProperty('IfNoneMatch')
  })

  it('answers conflict for a 412 and for a 409', async () => {
    expect(await throwing(sdkError('PreconditionFailed', 412)).write('a.json', bytes('x'))).toEqual(
      { ok: false, kind: 'conflict' },
    )
    expect(
      await throwing(sdkError('ConditionalRequestConflict', 409)).write('a.json', bytes('x')),
    ).toEqual({ ok: false, kind: 'conflict' })
  })

  it('answers failed for a response with no ETag', async () => {
    const adapter = s3({
      bucket: 'b',
      client: { send: () => Promise.resolve({}) } as unknown as S3Client,
    })
    expect(await adapter.write('a.json', bytes('x'))).toEqual({ ok: false, kind: 'failed' })
  })
})

describe('ExpectedBucketOwner', () => {
  it('is sent on every call when set: read, write and list', async () => {
    const { fake, adapter } = setup({ owner: true })
    const key = 'a.json'
    const written = await adapter.write(key, bytes('a'))
    await adapter.read(key, { maxBytes: MAX })
    await adapter.read('missing.json', { maxBytes: MAX })
    await adapter.list('')
    if (written.ok) await adapter.write(key, bytes('b'), written.version)
    expect(fake.calls.map((call) => call.command)).toEqual([
      'PutObject',
      'GetObject',
      'GetObject',
      'ListObjectsV2',
      'PutObject',
    ])
    for (const call of fake.calls) expect(call.input.ExpectedBucketOwner).toBe(FAKE_OWNER)
  })

  it('is not sent when unset', async () => {
    const { fake, adapter } = setup()
    await adapter.list('')
    expect(fake.calls[0]?.input).not.toHaveProperty('ExpectedBucketOwner')
  })

  it('a bucket owned by someone else answers accessDenied', async () => {
    const fake = fakeS3()
    const adapter = s3({
      bucket: FAKE_BUCKET,
      prefix: 'docs',
      client: fake.client,
      expectedBucketOwner: '999999999999',
    })
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'accessDenied' })
  })
})

describe('never throws', () => {
  it('maps anything thrown inside to failed', async () => {
    for (const thrown of ['a string', null, undefined, 42, new Error('boom'), { weird: true }]) {
      const adapter = throwing(thrown)
      expect(await adapter.read('a.json', { maxBytes: MAX })).toEqual({
        ok: false,
        kind: 'failed',
      })
      expect(await adapter.write('a.json', bytes('x'))).toEqual({ ok: false, kind: 'failed' })
      expect(await adapter.list('')).toEqual({ ok: false, kind: 'failed' })
    }
  })

  it('surfaces nothing of the error: no key, bucket or message', async () => {
    const error = sdkError('AccessDenied', 403)
    error.message = 'secret-bucket docs/a.json "etag"'
    const result = await throwing(error).read('a.json', { maxBytes: MAX })
    expect(JSON.stringify(result)).toBe('{"ok":false,"kind":"accessDenied"}')
  })
})
