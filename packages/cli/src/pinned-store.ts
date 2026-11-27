import { storageFailure, type IStorageAdapter, type ReadResult } from 'openchameleon/adapter-kit'

/** The most bytes the one read of a pinned document accepts; the library applies its own limit on replay. */
const PINNED_MAX_BYTES = 8 * 1024 * 1024

/** One document as it was at one moment, and a store that keeps answering with it. */
export interface Pinned {
  /**
   * The store, except that every read of the pinned key answers with the document as it was when
   * `pin` read it (the same bytes, the same version, or the same failure). Writes and listings go
   * to the real store, so a write made from this copy carries the pinned version and loses to any
   * write that landed after it.
   */
  readonly adapter: IStorageAdapter
  /** The pinned document's version; `undefined` when there was no document. */
  readonly version: string | undefined
  /** The pinned bytes; `undefined` when there was no document. */
  readonly bytes: Uint8Array | undefined
  /** Whether the stored document is still the pinned one: asks the store, sends no bytes when it is. */
  readonly unchanged: () => Promise<boolean>
}

async function readOnce(
  inner: IStorageAdapter,
  key: string,
  ifNoneMatch?: string,
): Promise<ReadResult> {
  try {
    return await inner.read(key, {
      maxBytes: PINNED_MAX_BYTES,
      ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
    })
  } catch {
    return storageFailure('failed')
  }
}

/**
 * Read the document at `key` once and return a store that replays that read. The CLI works out what
 * a change will do from this copy, asks the person about exactly that, and makes the library's call
 * against the same copy, so the write is a compare-and-set on the version the person was shown.
 */
export async function pin(inner: IStorageAdapter, key: string): Promise<Pinned> {
  const first = await readOnce(inner, key)
  const found = first.ok && first.status === 'found' ? first : undefined
  const replay = (maxBytes: number, ifNoneMatch: string | undefined): ReadResult => {
    if (found === undefined) {
      return first.ok ? storageFailure('failed') : first
    }
    if (found.bytes.length > maxBytes) return storageFailure('tooLarge')
    if (found.version === ifNoneMatch) {
      return { ok: true, status: 'unchanged', version: found.version }
    }
    return { ok: true, status: 'found', bytes: found.bytes.slice(), version: found.version }
  }
  return {
    adapter: {
      capabilities: inner.capabilities,
      read: (readKey, options) =>
        readKey === key
          ? Promise.resolve(replay(options.maxBytes, options.ifNoneMatch))
          : inner.read(readKey, options),
      write: (writeKey, bytes, ifMatch) => inner.write(writeKey, bytes, ifMatch),
      list: (prefix, options) => inner.list(prefix, options),
    },
    version: found?.version,
    bytes: found?.bytes,
    async unchanged() {
      const now = await readOnce(inner, key, found?.version)
      if (found === undefined) return !now.ok && now.kind === 'notFound'
      return now.ok && now.version === found.version
    },
  }
}
