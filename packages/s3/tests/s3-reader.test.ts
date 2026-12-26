import { describe, expect, it } from 'vitest'
import type { S3Client } from '@aws-sdk/client-s3'
import { s3Reader } from '@/index.js'
import { FAKE_BUCKET, FAKE_OWNER, fakeS3, sdkError } from './helpers/fake-s3-client.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const MAX = 1024 * 1024
const text = (value: Uint8Array): string => new TextDecoder().decode(value)

function setup(prefix = 'old', flaws = {}) {
  const fake = fakeS3(flaws)
  return { fake, reader: s3Reader({ bucket: FAKE_BUCKET, prefix, client: fake.client }) }
}

const failing = (thrown: unknown) =>
  s3Reader({
    bucket: FAKE_BUCKET,
    client: { send: () => Promise.reject(thrown) } as unknown as S3Client,
  })

describe('listing', () => {
  it('lists every key under the prefix, nested ones included, relative to it', async () => {
    const { fake, reader } = setup('old')
    fake.seed('old/a/index.json', bytes('1'))
    fake.seed('old/a/e-1/c-1.json', bytes('2'))
    fake.seed('old/top.json', bytes('3'))
    fake.seed('other/x.json', bytes('4'))
    fake.seed('older/y.json', bytes('5'))
    const result = await reader.list()
    expect(result).toEqual({ ok: true, keys: ['a/e-1/c-1.json', 'a/index.json', 'top.json'] })
  })

  it('drops a key outside the prefix that a store listed although it was not asked for', async () => {
    const reader = s3Reader({
      bucket: FAKE_BUCKET,
      prefix: 'old',
      client: {
        send: () =>
          Promise.resolve({
            IsTruncated: false,
            Contents: [
              { Key: 'old/a/index.json' },
              { Key: 'elsewhere/x/index.json' },
              { Key: 'older/y.json' },
              {},
            ],
          }),
      } as unknown as S3Client,
    })
    expect(await reader.list()).toEqual({ ok: true, keys: ['a/index.json'] })
  })

  it('lists the whole bucket when there is no prefix', async () => {
    const fake = fakeS3()
    fake.seed('a/index.json', bytes('1'))
    fake.seed('b.json', bytes('2'))
    const result = await s3Reader({ bucket: FAKE_BUCKET, client: fake.client }).list()
    expect(result).toEqual({ ok: true, keys: ['a/index.json', 'b.json'] })
  })

  it('follows every page of a long listing', async () => {
    const { fake, reader } = setup('old', { pageSize: 2 })
    for (let i = 0; i < 7; i += 1) fake.seed(`old/f${i}/index.json`, bytes('x'))
    const result = await reader.list()
    expect(result.ok && result.keys).toHaveLength(7)
    expect(fake.calls.filter((call) => call.command === 'ListObjectsV2').length).toBeGreaterThan(2)
  })

  it('answers failed for a page that is not a listing, and for a listing that cannot continue', async () => {
    const notListing = s3Reader({
      bucket: FAKE_BUCKET,
      client: { send: () => Promise.resolve({}) } as unknown as S3Client,
    })
    expect(await notListing.list()).toEqual({ ok: false, kind: 'failed' })
    const stuck = s3Reader({
      bucket: FAKE_BUCKET,
      client: {
        send: () => Promise.resolve({ IsTruncated: true, Contents: [] }),
      } as unknown as S3Client,
    })
    expect(await stuck.list()).toEqual({ ok: false, kind: 'failed' })
  })
})

describe('reading', () => {
  it('reads an object by its key under the prefix', async () => {
    const { fake, reader } = setup()
    fake.seed('old/a/index.json', bytes('{"x":1}'))
    const result = await reader.read('a/index.json', MAX)
    expect(result.ok && text(result.bytes)).toBe('{"x":1}')
  })

  it('answers notFound for a key that is not there', async () => {
    const { reader } = setup()
    expect(await reader.read('a/index.json', MAX)).toEqual({ ok: false, kind: 'notFound' })
  })

  it('answers tooLarge without reading the body when the declared length is over the limit', async () => {
    const { fake, reader } = setup('old', { declaredLength: 100 })
    fake.seed('old/big.json', bytes('{}'))
    expect(await reader.read('big.json', 50)).toEqual({ ok: false, kind: 'tooLarge' })
    expect(fake.bodies.every((body) => body.chunksPulled === 0)).toBe(true)
  })

  it('answers tooLarge when the bytes outgrow the limit and no length was declared', async () => {
    const { fake, reader } = setup('old', { omitContentLength: true })
    fake.seed('old/big.json', bytes('x'.repeat(100)))
    expect(await reader.read('big.json', 10)).toEqual({ ok: false, kind: 'tooLarge' })
    expect(fake.bodies.at(-1)?.destroyed).toBe(true)
  })

  it('answers failed for a body shorter than its Content-Length', async () => {
    const { fake, reader } = setup('old', { declaredLength: 11 })
    fake.seed('old/cut.json', bytes('0123456789'))
    expect(await reader.read('cut.json', MAX)).toEqual({ ok: false, kind: 'failed' })
  })

  it('answers failed for a limit that is not a positive whole number', async () => {
    const { fake, reader } = setup()
    fake.seed('old/a.json', bytes('{}'))
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await reader.read('a.json', bad), String(bad)).toEqual({ ok: false, kind: 'failed' })
    }
    expect(fake.calls).toEqual([])
  })
})

describe('what it can never do', () => {
  it('sends only list and get calls, whatever is asked of it', async () => {
    const { fake, reader } = setup()
    fake.seed('old/a/index.json', bytes('{}'))
    await reader.list()
    await reader.read('a/index.json', MAX)
    await reader.read('missing.json', MAX)
    await reader.read('a/index.json', 1)
    expect(fake.calls.length).toBeGreaterThan(0)
    expect(
      fake.calls
        .map((call) => call.command)
        .every((c) => c === 'ListObjectsV2' || c === 'GetObject'),
    ).toBe(true)
  })

  it('has no write: its surface is list and read', () => {
    expect(Object.keys(setup().reader).sort()).toEqual(['list', 'read'])
  })
})

describe('failures', () => {
  it('maps a refused call to accessDenied, a store that cannot be reached to unreachable, anything else to failed', async () => {
    const denied = failing(sdkError('AccessDenied', 403))
    expect(await denied.list()).toEqual({ ok: false, kind: 'accessDenied' })
    expect(await denied.read('a.json', MAX)).toEqual({ ok: false, kind: 'accessDenied' })
    const down = failing(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))
    expect(await down.list()).toEqual({ ok: false, kind: 'unreachable' })
    expect(await down.read('a.json', MAX)).toEqual({ ok: false, kind: 'unreachable' })
    const odd = failing(sdkError('InternalError', 500))
    expect(await odd.list()).toEqual({ ok: false, kind: 'failed' })
    expect(await odd.read('a.json', MAX)).toEqual({ ok: false, kind: 'failed' })
  })

  it('never throws what the store threw, and holds no key, bucket or message in the result', async () => {
    const result = await failing(new Error('secret-key in the message')).read('secret-key', MAX)
    expect(JSON.stringify(result)).toBe('{"ok":false,"kind":"failed"}')
  })

  it('sends the expected bucket owner on every call, so a bucket of another account is refused', async () => {
    const fake = fakeS3()
    fake.seed('a.json', bytes('{}'))
    const wrong = s3Reader({
      bucket: FAKE_BUCKET,
      client: fake.client,
      expectedBucketOwner: '999999999999',
    })
    expect(await wrong.list()).toEqual({ ok: false, kind: 'accessDenied' })
    expect(await wrong.read('a.json', MAX)).toEqual({ ok: false, kind: 'accessDenied' })
    const right = s3Reader({
      bucket: FAKE_BUCKET,
      client: fake.client,
      expectedBucketOwner: FAKE_OWNER,
    })
    expect((await right.list()).ok).toBe(true)
    expect((await right.read('a.json', MAX)).ok).toBe(true)
  })
})

describe('options', () => {
  it('refuses the options the adapter refuses, naming s3Reader and no value', () => {
    const { fake } = setup()
    expect(() => s3Reader({ bucket: '' })).toThrow(
      new TypeError('s3Reader(): `bucket` is required'),
    )
    expect(() =>
      s3Reader({ bucket: 'secret-bucket', region: 'us-east-1', client: fake.client }),
    ).toThrow(new TypeError('s3Reader(): pass either `region` or `client`, not both'))
    expect(() => s3Reader({ bucket: 'b', endpoint: '' })).toThrow(TypeError)
    expect(() => s3Reader({ bucket: 'b', expectedBucketOwner: '' })).toThrow(TypeError)
  })
})
