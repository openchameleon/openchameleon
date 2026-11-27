// The `openchameleon/adapter-kit` entry: everything someone writing a storage adapter needs.
export { STORAGE_FAILURE_KINDS, storageFailure } from './adapter.js'
export type {
  AdapterCapabilities,
  IStorageAdapter,
  ListEntry,
  ListOptions,
  ListResult,
  ListSucceeded,
  ReadFound,
  ReadOptions,
  ReadResult,
  ReadUnchanged,
  StorageFailure,
  StorageFailureKind,
  WriteResult,
  WriteSucceeded,
} from './adapter.js'
export { instanceKey, instanceNameFromKey, normalizePrefix, probeKey } from './instance-keys.js'
export { isValidName } from '../core/names.js'
