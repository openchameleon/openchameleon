import {
  instanceNameFromKey,
  storageFailure,
  type IStorageAdapter,
  type ReadOptions,
} from '@/storage/adapter-kit.js'

/** How a test can vary a correct reference adapter. */
export interface MemoryAdapterOptions {
  /**
   * How versions are numbered. `shared` (the default) counts every write in the store; `perKey`
   * counts each key's writes from 1, so two keys can hold the same version. Both are correct: a
   * version is an opaque string compared only for equality.
   */
  readonly versions?: 'shared' | 'perKey'
}

/** What a test can change to make a reference adapter misbehave in one named way. */
export interface MemoryAdapterFlaws {
  /** Write without looking at `ifMatch` or whether the key exists (last-write-wins). */
  readonly ignoreIfMatch?: boolean
  /** Declare `conditionalWrites: false`, as an adapter that cannot compare-and-set must. */
  readonly declareNoConditionalWrites?: boolean
  /** List every entry with a version that is not the one a read returns. */
  readonly staleListVersions?: boolean
  /** Never answer `tooLarge`. */
  readonly ignoreMaxBytes?: boolean
  /** Never answer `unchanged`. */
  readonly ignoreIfNoneMatch?: boolean
  /** Accept a `maxBytes` that is not a positive whole number, and a read with no options. */
  readonly acceptBadMaxBytes?: boolean
  /** Throw for a read with no options or `null`, instead of answering `failed`. */
  readonly throwWithoutOptions?: boolean
  /** Answer `failed`, not `tooLarge`, for an object more than one byte over `maxBytes`. */
  readonly failFarOverMaxBytes?: boolean
  /** Check the size before the version, so an oversized object never answers `unchanged`. */
  readonly sizeBeforeVersion?: boolean
  /** Answer `unchanged` for any `ifNoneMatch` on an object over `maxBytes`, not only its version. */
  readonly unchangedForAnyVersionOverCap?: boolean
  /** Check the version, yield, then store: two writes started together can both succeed. */
  readonly nonAtomicCompareAndSet?: boolean
}

/**
 * An in-memory adapter for tests only (it is never shipped): it follows the adapter contract, and
 * each flaw switches one rule off so the conformance suite can be shown to catch it.
 */
export function memoryAdapter(
  flaws: MemoryAdapterFlaws = {},
  options: MemoryAdapterOptions = {},
): IStorageAdapter {
  const objects = new Map<string, { bytes: Uint8Array; version: number }>()
  let counter = 0
  return {
    capabilities: { conditionalWrites: flaws.declareNoConditionalWrites !== true },
    async read(key, options?: ReadOptions) {
      if (flaws.throwWithoutOptions === true && options == null) throw new TypeError('no options')
      const { ifNoneMatch, maxBytes } = options ?? ({} as Partial<ReadOptions>)
      if (flaws.acceptBadMaxBytes !== true && (!Number.isSafeInteger(maxBytes) || maxBytes! < 1)) {
        return storageFailure('failed')
      }
      const found = objects.get(key)
      if (found === undefined) return storageFailure('notFound')
      const version = String(found.version)
      const over = found.bytes.length > (maxBytes ?? Infinity) && flaws.ignoreMaxBytes !== true
      if (over && flaws.sizeBeforeVersion === true) return storageFailure('tooLarge')
      const anyVersion = over && flaws.unchangedForAnyVersionOverCap === true
      if (
        (version === ifNoneMatch || (anyVersion && ifNoneMatch !== undefined)) &&
        flaws.ignoreIfNoneMatch !== true
      ) {
        return { ok: true, status: 'unchanged', version }
      }
      if (over) {
        return found.bytes.length > (maxBytes ?? 0) + 1 && flaws.failFarOverMaxBytes === true
          ? storageFailure('failed')
          : storageFailure('tooLarge')
      }
      return { ok: true, status: 'found', bytes: found.bytes, version }
    },
    async write(key, bytes, ifMatch) {
      const found = objects.get(key)
      const matches =
        flaws.ignoreIfMatch === true
          ? true
          : ifMatch === undefined
            ? found === undefined
            : String(found?.version) === ifMatch
      if (!matches) return storageFailure('conflict')
      if (flaws.nonAtomicCompareAndSet === true) await Promise.resolve()
      const next = options.versions === 'perKey' ? (found?.version ?? 0) + 1 : ++counter
      objects.set(key, { bytes, version: next })
      return { ok: true, version: String(next) }
    },
    async list(prefix) {
      const entries = [...objects]
        .filter(([key]) => key.startsWith(prefix) && instanceNameFromKey(key) !== null)
        .map(([key, { version }]) => ({
          key,
          version: flaws.staleListVersions === true ? `old-${version}` : String(version),
        }))
      return { ok: true, entries }
    },
  }
}
