import { s3Reader, type S3AdapterOptions } from '@openchameleon/s3'
import { StartupError, StorageError } from 'openchameleon'
import type { Target } from '../config/load.js'
import { MOST_BYTES, OldFileTooLarge, type OldSource } from './source.js'

/** A ready S3 client, as the S3 package takes one; the type is its own, so the CLI needs no SDK. */
export type SourceClient = NonNullable<S3AdapterOptions['client']>

function failure(what: 'list' | 'read', kind: 'accessDenied' | 'unreachable' | 'failed'): Error {
  if (kind === 'accessDenied') {
    return new StartupError(
      'STORE_ACCESS_DENIED',
      `the old store refused the ${what}: the credentials need read and list on it`,
    )
  }
  if (kind === 'unreachable') {
    return new StartupError('STORE_UNREACHABLE', `the old store could not be reached (${what})`)
  }
  return new StorageError(
    'STORAGE_FAILED',
    `the old store could not be ${what === 'list' ? 'listed' : 'read'}`,
  )
}

/**
 * A read-only view of an old bucket, through the S3 package's reader. The adapter itself only
 * touches `<name>.json` keys at its root, which is the new layout; the old one keeps its files one
 * folder down, and the reader lists and reads any key and has no way to write. `client` is for
 * tests, which pass a mocked client.
 */
export function sourceOfBucket(target: Target, client?: SourceClient): OldSource {
  const reader = s3Reader({
    bucket: target.bucket,
    prefix: target.prefix,
    ...(client === undefined
      ? {
          ...(target.region === undefined ? {} : { region: target.region }),
          ...(target.endpoint === undefined ? {} : { endpoint: target.endpoint }),
        }
      : { client }),
  })
  return {
    async list() {
      const result = await reader.list()
      if (!result.ok) throw failure('list', result.kind)
      return result.keys
    },
    async read(key) {
      const result = await reader.read(key, MOST_BYTES)
      if (result.ok) return result.bytes
      if (result.kind === 'notFound') return undefined
      if (result.kind === 'tooLarge')
        throw new OldFileTooLarge('an old file is over the size limit')
      throw failure('read', result.kind)
    },
  }
}
