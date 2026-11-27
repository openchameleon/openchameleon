import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import { s3, type S3AdapterOptions } from '@openchameleon/s3'
import type { Target } from './config/load.js'

/**
 * The storage adapter for a target: the S3 adapter over the bucket and prefix, with credentials from
 * the AWS SDK's usual sources. The adapter owns the prefix, so every command asks it for bare keys
 * and the objects land under the prefix. `client` is for tests, which pass a mocked S3 client.
 */
export function createStorage(
  target: Target,
  extra: Pick<S3AdapterOptions, 'client'> = {},
): IStorageAdapter {
  return s3({
    bucket: target.bucket,
    prefix: target.prefix,
    ...(target.region === undefined ? {} : { region: target.region }),
    ...(target.endpoint === undefined ? {} : { endpoint: target.endpoint }),
    ...extra,
  })
}
