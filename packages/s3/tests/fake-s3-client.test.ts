import { describe, expect, it } from 'vitest'
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { FAKE_BUCKET, FAKE_OWNER, fakeS3 } from './helpers/fake-s3-client.js'

// The fake stands in for S3 in every other test, so each rule it enforces is proved here: it must
// refuse what S3 refuses, or a passing suite would prove nothing.

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

async function failure(client: S3Client, command: GetObjectCommand | PutObjectCommand) {
  try {
    await client.send(command as never)
  } catch (error) {
    const { name, $metadata } = error as { name: string; $metadata: { httpStatusCode: number } }
    return { name, status: $metadata.httpStatusCode }
  }
  return null
}

const put = (key: string, extra: Record<string, unknown> = {}) =>
  new PutObjectCommand({ Bucket: FAKE_BUCKET, Key: key, Body: bytes('x'), ...extra })

describe('the fake S3 client refuses what S3 refuses', () => {
  it('IfNoneMatch: * on an existing key is a 412', async () => {
    const fake = fakeS3()
    fake.seed('k', bytes('one'))
    expect(await failure(fake.client, put('k', { IfNoneMatch: '*' }))).toEqual({
      name: 'PreconditionFailed',
      status: 412,
    })
  })

  it('IfNoneMatch: * on a missing key succeeds', async () => {
    const fake = fakeS3()
    expect(await failure(fake.client, put('k', { IfNoneMatch: '*' }))).toBeNull()
    expect(fake.stored('k')).toEqual(bytes('x'))
  })

  it('IfMatch with a stale ETag is a 412 and leaves the bytes', async () => {
    const fake = fakeS3()
    fake.seed('k', bytes('one'))
    expect(await failure(fake.client, put('k', { IfMatch: '"stale"' }))).toEqual({
      name: 'PreconditionFailed',
      status: 412,
    })
    expect(fake.stored('k')).toEqual(bytes('one'))
  })

  it('IfMatch with the current ETag succeeds', async () => {
    const fake = fakeS3()
    const etag = fake.seed('k', bytes('one'))
    expect(await failure(fake.client, put('k', { IfMatch: etag }))).toBeNull()
    expect(fake.stored('k')).toEqual(bytes('x'))
  })

  it('IfMatch on a missing key is a 404', async () => {
    const fake = fakeS3()
    expect(await failure(fake.client, put('k', { IfMatch: '"any"' }))).toEqual({
      name: 'NoSuchKey',
      status: 404,
    })
  })

  it('a read whose IfNoneMatch equals the ETag is a 304, and a different one reads the body', async () => {
    const fake = fakeS3()
    const etag = fake.seed('k', bytes('one'))
    const get = (match: string) =>
      new GetObjectCommand({ Bucket: FAKE_BUCKET, Key: 'k', IfNoneMatch: match })
    expect(await failure(fake.client, get(etag))).toEqual({ name: 'NotModified', status: 304 })
    expect(await failure(fake.client, get('"other"'))).toBeNull()
  })

  it('a missing key is a 404, a wrong bucket is NoSuchBucket, a wrong owner is a 403', async () => {
    const fake = fakeS3()
    expect(
      await failure(fake.client, new GetObjectCommand({ Bucket: FAKE_BUCKET, Key: 'none' })),
    ).toEqual({ name: 'NoSuchKey', status: 404 })
    expect(
      await failure(fake.client, new GetObjectCommand({ Bucket: 'other', Key: 'none' })),
    ).toEqual({ name: 'NoSuchBucket', status: 404 })
    expect(
      await failure(
        fake.client,
        new GetObjectCommand({ Bucket: FAKE_BUCKET, Key: 'none', ExpectedBucketOwner: '1' }),
      ),
    ).toEqual({ name: 'AccessDenied', status: 403 })
    expect(
      await failure(
        fake.client,
        new GetObjectCommand({ Bucket: FAKE_BUCKET, Key: 'none', ExpectedBucketOwner: FAKE_OWNER }),
      ),
    ).toEqual({ name: 'NoSuchKey', status: 404 })
  })

  it('a listing is paged by continuation token and filtered by prefix', async () => {
    const fake = fakeS3({ pageSize: 2 })
    for (const key of ['p/a', 'p/b', 'p/c', 'p/d', 'p/e', 'q/z']) fake.seed(key, bytes(key))
    const seen: string[] = []
    let token: string | undefined
    let pages = 0
    do {
      const page = (await fake.client.send(
        new ListObjectsV2Command({
          Bucket: FAKE_BUCKET,
          Prefix: 'p/',
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
      )) as { Contents: { Key: string }[]; NextContinuationToken?: string }
      pages += 1
      seen.push(...page.Contents.map((entry) => entry.Key))
      token = page.NextContinuationToken
    } while (token !== undefined)
    expect(seen).toEqual(['p/a', 'p/b', 'p/c', 'p/d', 'p/e'])
    expect(pages).toBe(3)
  })

  it('two conditional writes started together: exactly one lands', async () => {
    const fake = fakeS3()
    const etag = fake.seed('k', bytes('base'))
    const results = await Promise.all([
      failure(fake.client, put('k', { IfMatch: etag })),
      failure(fake.client, put('k', { IfMatch: etag })),
    ])
    expect(results.filter((r) => r === null)).toHaveLength(1)
    expect(results.filter((r) => r?.status === 412)).toHaveLength(1)
  })

  it('with ignoreConditions it accepts everything (so the suite has something to fail against)', async () => {
    const fake = fakeS3({ ignoreConditions: true })
    fake.seed('k', bytes('one'))
    expect(await failure(fake.client, put('k', { IfNoneMatch: '*' }))).toBeNull()
    expect(await failure(fake.client, put('k', { IfMatch: '"stale"' }))).toBeNull()
  })
})
