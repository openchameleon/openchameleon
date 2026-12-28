import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import {
  instanceNameFromKey,
  normalizePrefix,
  probeKey,
  storageFailure,
  type IStorageAdapter,
  type ListEntry,
  type ListResult,
  type ReadOptions,
  type ReadResult,
  type WriteResult,
} from 'openchameleon/adapter-kit'
import { failureKindOf, isNotModified } from './failure.js'

/** Options for {@link s3}. */
export interface S3AdapterOptions {
  /** The bucket that holds the configuration. The adapter never creates it. */
  readonly bucket: string
  /**
   * Where under the bucket the documents live. `docs` and `docs/` mean the same. Default: the root.
   * The adapter owns it: the library gives it keys such as `paywall.json` and it stores them under
   * this prefix, and a listing it answers has the prefix taken off.
   */
  readonly prefix?: string
  /** The region for a client the adapter creates. Cannot be combined with `client`. */
  readonly region?: string
  /**
   * The URL of an S3-compatible store (R2, MinIO, a local store) for a client the adapter creates; it
   * uses path-style addressing, and the region is `us-east-1` unless `region` is given. Cannot be
   * combined with `client`.
   */
  readonly endpoint?: string
  /** A ready client, for credentials, a proxy or other settings. Cannot be combined with `region` or `endpoint`. */
  readonly client?: S3Client
  /** The account id that must own the bucket; sent as `ExpectedBucketOwner` on every call. */
  readonly expectedBucketOwner?: string
}

/** A response body as the SDK gives it in Node: a stream of chunks that can be destroyed. */
export interface BodyStream extends AsyncIterable<Uint8Array> {
  destroy?: (error?: Error) => unknown
}

/**
 * Read a body, giving up (and destroying it) as soon as it holds more than `limit` bytes. Throws for
 * a body that ends before the `declared` length: the transfer was cut short, so the read failed.
 */
export async function readBounded(
  body: unknown,
  limit: number,
  declared?: number,
): Promise<Uint8Array | null> {
  const stream = body as BodyStream | undefined
  if (stream === undefined || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('the response body is not a stream')
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of stream) {
    total += chunk.length
    if (total > limit) {
      stream.destroy?.()
      return null
    }
    chunks.push(chunk)
  }
  if (declared !== undefined && total < declared) {
    throw new Error('the response body ended before its declared length')
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

/** How long the client the adapter creates waits, in milliseconds. */
export interface ClientTimeouts {
  /** To open the connection to the store. */
  readonly connectionTimeout: number
  /** For the store's whole answer to start, and for an open connection to stay silent, per attempt. */
  readonly requestTimeout: number
}

/** The timeouts of the client the adapter creates; the SDK sets none, so a silent store would hang a call. */
export const DEFAULT_TIMEOUTS: ClientTimeouts = { connectionTimeout: 3_000, requestTimeout: 10_000 }

/** The client the adapter creates when it is not given one. */
export function newClient(
  { region, endpoint }: S3AdapterOptions,
  timeouts: ClientTimeouts = DEFAULT_TIMEOUTS,
): S3Client {
  // The SDK only logs a warning for a request over `requestTimeout` unless told to throw, and
  // `requestTimeout` ends when the headers arrive, so a body that stalls needs the idle limit too.
  const requestHandler = {
    connectionTimeout: timeouts.connectionTimeout,
    requestTimeout: timeouts.requestTimeout,
    socketTimeout: timeouts.requestTimeout,
    throwOnRequestTimeout: true,
  }
  if (endpoint !== undefined) {
    return new S3Client({
      endpoint,
      forcePathStyle: true,
      region: region ?? 'us-east-1',
      requestHandler,
    })
  }
  return new S3Client({ ...(region === undefined ? {} : { region }), requestHandler })
}

/**
 * Refuse options that cannot work, the same way for every function of this package that takes them.
 *
 * @throws TypeError when `bucket`, `region`, `endpoint` or `expectedBucketOwner` is empty, or
 * `client` is given with `region` or `endpoint`.
 */
export function checkOptions(options: S3AdapterOptions, caller: string): void {
  if (typeof options?.bucket !== 'string' || options.bucket === '') {
    throw new TypeError(`${caller}: \`bucket\` is required`)
  }
  if (options.region === '') throw new TypeError(`${caller}: \`region\` must not be empty`)
  if (options.expectedBucketOwner === '') {
    throw new TypeError(`${caller}: \`expectedBucketOwner\` must not be empty`)
  }
  if (options.endpoint === '') throw new TypeError(`${caller}: \`endpoint\` must not be empty`)
  if (options.region !== undefined && options.client !== undefined) {
    throw new TypeError(`${caller}: pass either \`region\` or \`client\`, not both`)
  }
  if (options.endpoint !== undefined && options.client !== undefined) {
    throw new TypeError(`${caller}: pass either \`endpoint\` or \`client\`, not both`)
  }
}

/**
 * An S3 storage adapter. Every key it is given is relative to its prefix (`paywall.json` is stored
 * at `<prefix>paywall.json`), and every key it lists is relative too. It writes only with a
 * condition (`If-Match` with the version it read, or `If-None-Match: *` for a new document), so a
 * write never overwrites a change it has not seen, and it never deletes. Nothing is sent until a
 * method is called.
 *
 * @throws TypeError when `bucket`, `region`, `endpoint` or `expectedBucketOwner` is empty, or
 * `client` is given with `region` or `endpoint`.
 */
export function s3(options: S3AdapterOptions): IStorageAdapter {
  checkOptions(options, 's3()')
  const bucket = options.bucket
  const prefix = normalizePrefix(options.prefix ?? '')
  const owner =
    options.expectedBucketOwner === undefined
      ? {}
      : { ExpectedBucketOwner: options.expectedBucketOwner }
  const client = options.client ?? newClient(options)

  /** A key is the adapter's to touch only if it is an instance document or the probe. */
  const ownsKey = (key: string): boolean =>
    typeof key === 'string' && (key === probeKey() || instanceNameFromKey(key) !== null)

  return {
    capabilities: { conditionalWrites: true },

    async read(key, readOptions?: ReadOptions): Promise<ReadResult> {
      // A caller that passes no options gets the same `failed` as one that passes a bad limit.
      const { ifNoneMatch, maxBytes } = readOptions ?? {}
      if (!ownsKey(key)) return storageFailure('failed')
      // A limit that is not a positive whole number would let the bounded read run unbounded.
      if (maxBytes === undefined || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        return storageFailure('failed')
      }
      try {
        const response = await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: prefix + key,
            ...(ifNoneMatch === undefined ? {} : { IfNoneMatch: ifNoneMatch }),
            ...owner,
          }),
        )
        const version = response.ETag
        if (version === undefined) {
          ;(response.Body as BodyStream | undefined)?.destroy?.()
          return storageFailure('failed')
        }
        // The declared length is checked before any byte is read.
        if (response.ContentLength !== undefined && response.ContentLength > maxBytes) {
          ;(response.Body as BodyStream | undefined)?.destroy?.()
          return storageFailure('tooLarge')
        }
        // The length can be absent or wrong, so the bytes are counted as they arrive too.
        const bytes = await readBounded(response.Body, maxBytes, response.ContentLength)
        if (bytes === null) return storageFailure('tooLarge')
        return { ok: true, status: 'found', bytes, version }
      } catch (error) {
        if (ifNoneMatch !== undefined && isNotModified(error)) {
          return { ok: true, status: 'unchanged', version: ifNoneMatch }
        }
        return storageFailure(failureKindOf(error, 'read'))
      }
    },

    async write(key, bytes, ifMatch): Promise<WriteResult> {
      if (!ownsKey(key)) return storageFailure('failed')
      try {
        const response = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: prefix + key,
            Body: bytes,
            ContentLength: bytes.length,
            ...(ifMatch === undefined ? { IfNoneMatch: '*' } : { IfMatch: ifMatch }),
            ...owner,
          }),
        )
        if (response.ETag === undefined) return storageFailure('failed')
        return { ok: true, version: response.ETag }
      } catch (error) {
        return storageFailure(failureKindOf(error, 'write'))
      }
    },

    async list(listPrefix): Promise<ListResult> {
      const stored = prefix + listPrefix
      try {
        const entries: ListEntry[] = []
        let token: string | undefined
        do {
          const response = await client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              ...(stored === '' ? {} : { Prefix: stored }),
              ...(token === undefined ? {} : { ContinuationToken: token }),
              ...owner,
            }),
          )
          // A real listing always says whether it is truncated: an answer without that is not one
          // (a page from a proxy or a wrong endpoint that replies 200 to anything).
          if (typeof response.IsTruncated !== 'boolean') return storageFailure('failed')
          for (const object of response.Contents ?? []) {
            // A key outside what was asked for is not ours (a store may ignore Prefix); the rest
            // are made relative to the adapter's prefix.
            if (object.Key === undefined || !object.Key.startsWith(stored)) continue
            const key = object.Key.slice(prefix.length)
            if (instanceNameFromKey(key) === null) continue
            if (object.ETag === undefined) return storageFailure('failed')
            entries.push({ key, version: object.ETag })
          }
          const next = response.IsTruncated === true ? response.NextContinuationToken : undefined
          // A truncated listing with no way to continue, or a token that did not move, must not loop.
          if (response.IsTruncated === true && (next === undefined || next === token)) {
            return storageFailure('failed')
          }
          token = next
        } while (token !== undefined)
        return { ok: true, entries }
      } catch (error) {
        return storageFailure(failureKindOf(error, 'list'))
      }
    },
  }
}
