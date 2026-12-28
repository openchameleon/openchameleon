import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StartupError, StorageError } from 'openchameleon'
import { sourceOfBucket, type SourceClient } from '@/import/s3-source.js'
import { MOST_BYTES, OldFileTooLarge, sourceOfDirectory } from '@/import/source.js'
import { fakeS3, FAKE_BUCKET, sdkError } from '../../../s3/tests/helpers/fake-s3-client.js'

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (value: Uint8Array | undefined) =>
  value === undefined ? undefined : new TextDecoder().decode(value)

describe('the old store as a read-only source', () => {
  it('has no way to write: its surface is a list, a read and, for a folder, its links', () => {
    const fake = fakeS3()
    expect(
      Object.keys(sourceOfBucket({ bucket: FAKE_BUCKET, prefix: '' }, fake.client)).sort(),
    ).toEqual(['list', 'read'])
    expect(Object.keys(sourceOfDirectory('.')).sort()).toEqual(['links', 'list', 'read'])
  })
})

describe('an old bucket as a source', () => {
  it('lists every key under the prefix, nested ones included, relative to it, across pages', async () => {
    const fake = fakeS3({ pageSize: 2 })
    fake.seed('old/a/index.json', bytes('1'))
    fake.seed('old/a/e-1/c-1.json', bytes('2'))
    fake.seed('old/b/index.json', bytes('3'))
    fake.seed('old/index.json', bytes('4'))
    fake.seed('elsewhere/x/index.json', bytes('5'))
    const source = sourceOfBucket({ bucket: FAKE_BUCKET, prefix: 'old' }, fake.client)
    expect([...(await source.list())].sort()).toEqual([
      'a/e-1/c-1.json',
      'a/index.json',
      'b/index.json',
      'index.json',
    ])
  })

  it('reads an object, and answers undefined for one that is not there', async () => {
    const fake = fakeS3()
    fake.seed('old/a/index.json', bytes('{"x":1}'))
    const source = sourceOfBucket({ bucket: FAKE_BUCKET, prefix: 'old/' }, fake.client)
    expect(text(await source.read('a/index.json'))).toBe('{"x":1}')
    expect(await source.read('a/archive.json')).toBeUndefined()
  })

  it('sends only list and read calls to the old bucket: no write reaches it', async () => {
    const fake = fakeS3()
    fake.seed('old/a/index.json', bytes('{}'))
    const source = sourceOfBucket({ bucket: FAKE_BUCKET, prefix: 'old/' }, fake.client)
    await source.list()
    await source.read('a/index.json')
    await source.read('missing.json')
    expect(fake.calls.length).toBeGreaterThan(0)
    expect(fake.calls.every((call) => call.command !== 'PutObject')).toBe(true)
  })

  it('refuses a file over the size limit before reading it', async () => {
    const fake = fakeS3({ declaredLength: MOST_BYTES + 1 })
    fake.seed('old/a/index.json', bytes('{}'))
    const source = sourceOfBucket({ bucket: FAKE_BUCKET, prefix: 'old/' }, fake.client)
    await expect(source.read('a/index.json')).rejects.toBeInstanceOf(OldFileTooLarge)
  })

  const failing = (error: unknown): SourceClient =>
    ({
      send: () => Promise.reject(error),
    }) as unknown as SourceClient

  it('says a refused listing is a store problem (access denied)', async () => {
    const source = sourceOfBucket(
      { bucket: FAKE_BUCKET, prefix: '' },
      failing(sdkError('AccessDenied', 403)),
    )
    const error = await source.list().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(StartupError)
    expect(error).toMatchObject({ code: 'STORE_ACCESS_DENIED' })
  })

  it('says a store that cannot be reached is a store problem (unreachable)', async () => {
    const source = sourceOfBucket(
      { bucket: FAKE_BUCKET, prefix: '' },
      failing(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })),
    )
    const error = await source.read('a/index.json').catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'STORE_UNREACHABLE' })
  })

  it('says a bucket that does not exist is a store problem (unreachable)', async () => {
    const source = sourceOfBucket({ bucket: 'no-such-bucket', prefix: '' }, fakeS3().client)
    const error = await source.list().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(StartupError)
    expect(error).toMatchObject({ code: 'STORE_UNREACHABLE' })
  })

  it('says any other failure is a storage failure', async () => {
    const source = sourceOfBucket(
      { bucket: FAKE_BUCKET, prefix: '' },
      failing(sdkError('InternalError', 500)),
    )
    const error = await source.read('a/index.json').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(StorageError)
    expect(error).toMatchObject({ code: 'STORAGE_FAILED' })
  })

  it('does not take a page that is not a listing for an empty bucket', async () => {
    const source = sourceOfBucket({ bucket: FAKE_BUCKET, prefix: '' }, {
      send: () => Promise.resolve({}),
    } as unknown as SourceClient)
    await expect(source.list()).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  })
})

describe('a local copy of the old bucket as a source', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openchameleon-old-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('lists regular files recursively, with / between parts and in a fixed order', async () => {
    await mkdir(join(dir, 'a', 'e-1'), { recursive: true })
    await mkdir(join(dir, 'empty-folder'))
    await writeFile(join(dir, 'a', 'index.json'), '1')
    await writeFile(join(dir, 'a', 'e-1', 'c-1.json'), '2')
    await writeFile(join(dir, 'index.json'), '3')
    expect(await sourceOfDirectory(dir).list()).toEqual([
      'a/e-1/c-1.json',
      'a/index.json',
      'index.json',
    ])
  })

  it('reads a file, and answers undefined for one that is not there or is not a file', async () => {
    await mkdir(join(dir, 'a'))
    await writeFile(join(dir, 'a', 'index.json'), '{"x":1}')
    const source = sourceOfDirectory(dir)
    expect(text(await source.read('a/index.json'))).toBe('{"x":1}')
    expect(await source.read('a/archive.json')).toBeUndefined()
    expect(await source.read('a')).toBeUndefined()
  })

  it('does not follow a symbolic link, so the view never leaves the folder', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'openchameleon-outside-'))
    try {
      await writeFile(join(outside, 'secret.json'), 'outside')
      await symlink(join(outside, 'secret.json'), join(dir, 'link.json'))
      const source = sourceOfDirectory(dir)
      expect(await source.list()).toEqual([])
      expect(await source.read('link.json')).toBeUndefined()
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('says a folder that is not there is a store problem', async () => {
    const error = await sourceOfDirectory(join(dir, 'nope'))
      .list()
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'STORE_UNREACHABLE' })
  })

  it('refuses a file over the size limit', async () => {
    await writeFile(join(dir, 'big.json'), Buffer.alloc(MOST_BYTES + 1))
    await expect(sourceOfDirectory(dir).read('big.json')).rejects.toBeInstanceOf(OldFileTooLarge)
  })
})
