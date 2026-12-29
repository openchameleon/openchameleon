/**
 * The adapter interface: what a store must offer so the library can read, write and list its
 * documents. Every outcome is a typed result, never a thrown error. Anything an adapter does throw
 * is treated by the runtime as a `failed` outcome.
 *
 * Every key is relative to the adapter's own root, which the adapter owns: the library asks for
 * `paywall.json` and lists `''`, and an adapter that keeps its documents under a prefix in a shared
 * store prepends it on the way in and strips it from the keys it lists. The library and the
 * conformance kit list only `''`; an adapter may support a non-empty `list(p)` (the keys starting
 * with `p`, relative to its root) or answer `failed` for it. The S3 adapter supports it, the file
 * adapter does not.
 *
 *   library key        adapter                                    stored key
 *   paywall.json  ──►  s3({ bucket, prefix: 'prod/' })       ──►  prod/paywall.json
 *   list('')      ──►  lists 'prod/', strips it from each key ──►  a.json  b.json
 *
 * A version is an opaque string. The library only compares two versions for equality: it may be an
 * ETag, a generation number or, for the file adapter, the SHA-256 of the file's bytes.
 */

/** Why a store call did not succeed. */
export type StorageFailureKind =
  'notFound' | 'conflict' | 'accessDenied' | 'unreachable' | 'tooLarge' | 'failed'

/** Every {@link StorageFailureKind}, for code that must handle or enumerate them all. */
export const STORAGE_FAILURE_KINDS = [
  'notFound',
  'conflict',
  'accessDenied',
  'unreachable',
  'tooLarge',
  'failed',
] as const satisfies readonly StorageFailureKind[]

/** A call that did not succeed, with the one kind that says why. */
export interface StorageFailure<K extends StorageFailureKind = StorageFailureKind> {
  readonly ok: false
  readonly kind: K
}

/** Build a {@link StorageFailure} of the given kind. */
export function storageFailure<K extends StorageFailureKind>(kind: K): StorageFailure<K> {
  return { ok: false, kind }
}

/** Options for {@link IStorageAdapter.read}. */
export interface ReadOptions {
  /**
   * When the stored version equals this, answer `unchanged` and send no bytes. This comes before
   * the size rule: an object over `maxBytes` whose version equals it is `unchanged`, not
   * `tooLarge`, because no bytes are sent. For an object over `maxBytes`, the version that counts
   * is the one `list` reports for it under the same `maxBytes`; any other value is `tooLarge`.
   */
  readonly ifNoneMatch?: string
  /**
   * The most bytes to accept: a positive whole number. Past it, stop reading and answer `tooLarge`.
   * A value that is not one (`NaN`, `Infinity`, zero, a negative, a fraction), or no options at
   * all (or `null`), is a defect in the caller: answer `failed`, without reading.
   */
  readonly maxBytes: number
}

/** A read that found the object: its bytes and its current version. */
export interface ReadFound {
  readonly ok: true
  readonly status: 'found'
  readonly bytes: Uint8Array
  readonly version: string
}

/** A read whose `ifNoneMatch` equals the stored version: nothing changed, so no bytes. */
export interface ReadUnchanged {
  readonly ok: true
  readonly status: 'unchanged'
  readonly version: string
}

/** What {@link IStorageAdapter.read} answers. */
export type ReadResult =
  | ReadFound
  | ReadUnchanged
  | StorageFailure<'notFound' | 'tooLarge' | 'accessDenied' | 'unreachable' | 'failed'>

/** A write that landed: the object's new version. */
export interface WriteSucceeded {
  readonly ok: true
  readonly version: string
}

/** What {@link IStorageAdapter.write} answers. */
export type WriteResult =
  | WriteSucceeded
  | StorageFailure<'conflict' | 'accessDenied' | 'unreachable' | 'tooLarge' | 'failed'>

/** One object in a listing: its key, relative to the adapter's root, and its current version. */
export interface ListEntry {
  readonly key: string
  readonly version: string
}

/** A complete listing of everything under a prefix. */
export interface ListSucceeded {
  readonly ok: true
  readonly entries: readonly ListEntry[]
  /**
   * Keys the adapter saw under the prefix that are named like instance documents but that it will
   * not serve, for a reason the key alone does not show (the file adapter lists a symbolic link or
   * a folder named `<name>.json` here). `create` rejects for one; a running server logs it as a refused
   * document. Optional: an adapter that never sets it stays valid.
   */
  readonly skipped?: readonly string[]
}

/** What {@link IStorageAdapter.list} answers. */
export type ListResult = ListSucceeded | StorageFailure<'accessDenied' | 'unreachable' | 'failed'>

/** What an adapter can guarantee. */
export interface AdapterCapabilities {
  /**
   * True when `write` is a real compare-and-set. When false, management writes through the adapter
   * are refused rather than degraded to last-write-wins.
   */
  readonly conditionalWrites: boolean
}

/** Options for {@link IStorageAdapter.list}. */
export interface ListOptions {
  /**
   * The most bytes the caller accepts for one document, the same limit it passes to `read`. An
   * adapter that must read a document to fingerprint it never reads past it: for a larger document
   * it lists a version that no hash of the content can equal. A `read` under the same cap that
   * passes that version as `ifNoneMatch` answers `unchanged`; any other `read` of that document
   * answers `tooLarge`.
   * An adapter whose store supplies the version itself (an ETag) ignores it. Left out or `Infinity`,
   * there is no limit; any other value that is not a positive whole number is a defect in the
   * caller, and an adapter that reads documents answers `failed`. An adapter that wraps another
   * passes the options it is given through to the adapter it wraps, whole: passing only `prefix`
   * drops the cap without any error, and the conformance kit cannot see it.
   */
  readonly maxBytes?: number
}

/** What every storage adapter implements. */
export interface IStorageAdapter {
  readonly capabilities: AdapterCapabilities

  /**
   * Read the object at `key`. Check the declared length and stop reading past `maxBytes`, so an
   * oversized object never fills memory.
   */
  read(key: string, options: ReadOptions): Promise<ReadResult>

  /**
   * Write `bytes` at `key`. With `ifMatch`, write only if the stored version equals it. Without
   * it, write only if the object is missing. Otherwise answer `conflict`.
   */
  write(key: string, bytes: Uint8Array, ifMatch?: string): Promise<WriteResult>

  /**
   * List every object whose key starts with `prefix` (relative to the adapter's root), in one
   * listing, each with its version and its key relative to the root too. The library and the
   * conformance kit pass only `''`; an adapter may support a non-empty `prefix` or answer `failed`
   * for it (the S3 adapter supports it, the file adapter does not).
   */
  list(prefix: string, options?: ListOptions): Promise<ListResult>
}
