import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'
import { normalizePrefix, storageFailure, type StorageFailure } from 'openchameleon/adapter-kit'
import { failureKindOf } from './failure.js'
import {
  checkOptions,
  newClient,
  readBounded,
  type BodyStream,
  type S3AdapterOptions,
} from './s3-adapter.js'

/** Options for {@link s3Reader}: the same as the adapter's. */
export type S3ReaderOptions = S3AdapterOptions

/** What {@link S3Reader.list} answers: every key under the prefix, relative to it, or why not. */
export type ReaderListResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | StorageFailure<'accessDenied' | 'unreachable' | 'failed'>

/** What {@link S3Reader.read} answers: the object's bytes, or why not. */
export type ReaderReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | StorageFailure<'notFound' | 'tooLarge' | 'accessDenied' | 'unreachable' | 'failed'>

/** Read-only access to the objects under a prefix. It has no write and no delete. */
export interface S3Reader {
  /** Every key under the prefix, nested ones included, relative to the prefix, in one complete listing. */
  list(): Promise<ReaderListResult>
  /** The object at `key` (relative to the prefix), refusing one over `maxBytes` without reading it all. */
  read(key: string, maxBytes: number): Promise<ReaderReadResult>
}

/**
 * Read-only access to every object under a prefix, whatever its key. The adapter from {@link s3}
 * only touches the keys of OpenChameleon's own documents; this is for a tool that must look at
 * a layout the adapter does not own, such as the bucket of another library that is being moved
 * over. It sends only `ListObjectsV2` and `GetObject`, so it cannot change the bucket, and it
 * answers with typed results as the adapter does: nothing it returns is thrown.
 *
 * @throws TypeError for the same options the adapter refuses.
 */
export function s3Reader(options: S3ReaderOptions): S3Reader {
  checkOptions(options, 's3Reader()')
  const bucket = options.bucket
  const prefix = normalizePrefix(options.prefix ?? '')
  const owner =
    options.expectedBucketOwner === undefined
      ? {}
      : { ExpectedBucketOwner: options.expectedBucketOwner }
  const client = options.client ?? newClient(options)

  return {
    async list(): Promise<ReaderListResult> {
      try {
        const keys: string[] = []
        let token: string | undefined
        do {
          const response = await client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              ...(prefix === '' ? {} : { Prefix: prefix }),
              ...(token === undefined ? {} : { ContinuationToken: token }),
              ...owner,
            }),
          )
          // A real listing always says whether it is truncated: an answer without that is not one.
          if (typeof response.IsTruncated !== 'boolean') return storageFailure('failed')
          for (const object of response.Contents ?? []) {
            if (object.Key !== undefined && object.Key.startsWith(prefix)) {
              keys.push(object.Key.slice(prefix.length))
            }
          }
          const next = response.IsTruncated ? response.NextContinuationToken : undefined
          if (response.IsTruncated && (next === undefined || next === token)) {
            return storageFailure('failed')
          }
          token = next
        } while (token !== undefined)
        return { ok: true, keys }
      } catch (error) {
        return storageFailure(failureKindOf(error, 'list'))
      }
    },

    async read(key, maxBytes): Promise<ReaderReadResult> {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return storageFailure('failed')
      try {
        const response = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: prefix + key, ...owner }),
        )
        if (response.ContentLength !== undefined && response.ContentLength > maxBytes) {
          ;(response.Body as BodyStream | undefined)?.destroy?.()
          return storageFailure('tooLarge')
        }
        const bytes = await readBounded(response.Body, maxBytes, response.ContentLength)
        return bytes === null ? storageFailure('tooLarge') : { ok: true, bytes }
      } catch (error) {
        return storageFailure(failureKindOf(error, 'read'))
      }
    },
  }
}
