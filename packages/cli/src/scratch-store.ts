import { storageFailure, type IStorageAdapter } from 'openchameleon/adapter-kit'

/**
 * A store that lives in memory for one command and is thrown away: `validate` runs the library's own
 * create against it, so the checks are the library's and nothing reaches a real store. It follows the
 * adapter interface, compare-and-set included. `seed` is one object it starts with, so a change can be
 * rehearsed on a copy of a real document.
 */
export function scratchStore(seed?: {
  readonly key: string
  readonly bytes: Uint8Array
}): IStorageAdapter {
  const objects = new Map<string, { bytes: Uint8Array; version: string }>()
  if (seed !== undefined) objects.set(seed.key, { bytes: seed.bytes.slice(), version: '0' })
  let writes = 0
  return {
    capabilities: { conditionalWrites: true },
    read(key, { ifNoneMatch, maxBytes }) {
      const object = objects.get(key)
      if (object === undefined) return Promise.resolve(storageFailure('notFound'))
      if (object.bytes.length > maxBytes) return Promise.resolve(storageFailure('tooLarge'))
      if (object.version === ifNoneMatch) {
        return Promise.resolve({ ok: true, status: 'unchanged', version: object.version })
      }
      return Promise.resolve({
        ok: true,
        status: 'found',
        bytes: object.bytes,
        version: object.version,
      })
    },
    write(key, bytes, ifMatch) {
      const current = objects.get(key)
      if (ifMatch === undefined ? current !== undefined : current?.version !== ifMatch) {
        return Promise.resolve(storageFailure('conflict'))
      }
      writes += 1
      const version = String(writes)
      objects.set(key, { bytes: bytes.slice(), version })
      return Promise.resolve({ ok: true, version })
    },
    list() {
      return Promise.resolve({
        ok: true,
        entries: [...objects].map(([key, { version }]) => ({ key, version })),
      })
    },
  }
}
