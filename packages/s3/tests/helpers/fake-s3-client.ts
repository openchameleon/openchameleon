import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'

/** What a test can change to make the fake misbehave in one named way. */
export interface FakeS3Flaws {
  /** Accept every write, ignoring `IfMatch` and `IfNoneMatch: *` (a store with no conditional writes). */
  readonly ignoreConditions?: boolean
  /** Answer reads with no `ContentLength`. */
  readonly omitContentLength?: boolean
  /** Answer reads with this `ContentLength` whatever the object's size. */
  readonly declaredLength?: number
  /** Keys per listing page. Default 1000, as S3. */
  readonly pageSize?: number
}

/** One call the adapter made, as the SDK would have been given it. */
export interface RecordedCall {
  readonly command: 'GetObject' | 'PutObject' | 'ListObjectsV2'
  readonly input: Record<string, unknown>
}

/** A response body the test can inspect: how many chunks were pulled, and whether it was destroyed. */
export interface TrackedBody {
  chunksPulled: number
  readonly destroyed: boolean
}

export interface FakeS3 {
  /** Pass this to the adapter. */
  readonly client: S3Client
  readonly calls: RecordedCall[]
  readonly bodies: TrackedBody[]
  /** Put an object in the store without going through a command. */
  seed(key: string, bytes: Uint8Array): string
  /** The stored bytes, or undefined. */
  stored(key: string): Uint8Array | undefined
  /** Take an object out of the store without going through a command. */
  remove(key: string): void
}

const BUCKET = 'the-bucket'
const OWNER = '111122223333'
const CHUNK = 4

/** An error shaped like the SDK's: a `name` and `$metadata.httpStatusCode`. */
export function sdkError(name: string, status: number): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })
}

const etagOf = (bytes: Uint8Array): string => `"${createHash('md5').update(bytes).digest('hex')}"`

/**
 * A hand-written S3 client that holds objects in memory and answers `GetObject`, `PutObject` and
 * `ListObjectsV2` the way S3 does: it refuses a write whose `IfMatch` is not the stored ETag
 * (412), one whose `IfMatch` names a missing key (404), and `IfNoneMatch: *` on an existing key
 * (412); it answers 304 when a read's `IfNoneMatch` equals the ETag; it pages listings with
 * continuation tokens. The bucket name is `the-bucket` and the owner `111122223333`.
 */
export function fakeS3(flaws: FakeS3Flaws = {}): FakeS3 {
  const objects = new Map<string, Uint8Array>()
  const calls: RecordedCall[] = []
  const bodies: TrackedBody[] = []

  const body = (bytes: Uint8Array): Readable => {
    const tracked = { chunksPulled: 0, destroyed: false }
    bodies.push(tracked)
    function* chunks(): Generator<Uint8Array> {
      for (let at = 0; at < bytes.length; at += CHUNK) {
        tracked.chunksPulled += 1
        yield bytes.subarray(at, at + CHUNK)
      }
    }
    const stream = Readable.from(chunks(), { objectMode: true })
    Object.defineProperty(tracked, 'destroyed', { get: () => stream.destroyed })
    return stream
  }

  const guard = (input: Record<string, unknown>): void => {
    if (input.Bucket !== BUCKET) throw sdkError('NoSuchBucket', 404)
    if (input.ExpectedBucketOwner !== undefined && input.ExpectedBucketOwner !== OWNER) {
      throw sdkError('AccessDenied', 403)
    }
  }

  const get = (input: Record<string, unknown>) => {
    guard(input)
    const bytes = objects.get(input.Key as string)
    if (bytes === undefined) throw sdkError('NoSuchKey', 404)
    const etag = etagOf(bytes)
    if (input.IfNoneMatch === etag) throw sdkError('NotModified', 304)
    return {
      ETag: etag,
      ...(flaws.omitContentLength === true
        ? {}
        : { ContentLength: flaws.declaredLength ?? bytes.length }),
      Body: body(bytes),
    }
  }

  // Check and store in one synchronous step, so two writes started together cannot both pass.
  const put = (input: Record<string, unknown>) => {
    guard(input)
    const key = input.Key as string
    const bytes = input.Body as Uint8Array
    if (flaws.ignoreConditions !== true) {
      const current = objects.get(key)
      if (input.IfNoneMatch === '*' && current !== undefined)
        throw sdkError('PreconditionFailed', 412)
      if (input.IfMatch !== undefined) {
        if (current === undefined) throw sdkError('NoSuchKey', 404)
        if (input.IfMatch !== etagOf(current)) throw sdkError('PreconditionFailed', 412)
      }
    }
    objects.set(key, bytes.slice())
    return { ETag: etagOf(bytes) }
  }

  const list = (input: Record<string, unknown>) => {
    guard(input)
    const prefix = (input.Prefix as string | undefined) ?? ''
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort()
    const start = input.ContinuationToken === undefined ? 0 : Number(input.ContinuationToken)
    const size = flaws.pageSize ?? 1000
    const page = keys.slice(start, start + size)
    const truncated = start + size < keys.length
    return {
      Contents: page.map((key) => ({ Key: key, ETag: etagOf(objects.get(key) as Uint8Array) })),
      IsTruncated: truncated,
      ...(truncated ? { NextContinuationToken: String(start + size) } : {}),
      KeyCount: page.length,
    }
  }

  const client = {
    async send(command: unknown): Promise<unknown> {
      await Promise.resolve()
      if (command instanceof GetObjectCommand) {
        const input: Record<string, unknown> = { ...command.input }
        calls.push({ command: 'GetObject', input })
        return get(input)
      }
      if (command instanceof PutObjectCommand) {
        const input: Record<string, unknown> = { ...command.input }
        calls.push({ command: 'PutObject', input })
        return put(input)
      }
      if (command instanceof ListObjectsV2Command) {
        const input: Record<string, unknown> = { ...command.input }
        calls.push({ command: 'ListObjectsV2', input })
        return list(input)
      }
      throw new Error('the fake does not implement this command')
    },
  } as unknown as S3Client

  return {
    client,
    calls,
    bodies,
    seed(key, bytes) {
      objects.set(key, bytes.slice())
      return etagOf(bytes)
    },
    stored: (key) => objects.get(key),
    remove: (key) => {
      objects.delete(key)
    },
  }
}

export const FAKE_BUCKET = BUCKET
export const FAKE_OWNER = OWNER
