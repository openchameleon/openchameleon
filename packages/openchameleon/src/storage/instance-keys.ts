import { isValidName } from '../core/names.js'

const DOCUMENT_SUFFIX = '.json'
const PROBE_FILE = '.openchameleon-init'

/**
 * The prefix as an adapter that keeps its documents under one in a shared store must prepend it:
 * empty stays empty (the store's root), and any other prefix gets a trailing `/` if it has none.
 * `docs` and `docs/` both give `docs/`. The prefix is otherwise used exactly as written. It is the
 * adapter's own configuration: no key the library or the conformance suite passes carries it.
 */
export function normalizePrefix(prefix: string): string {
  return prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`
}

/**
 * The key of an instance's document, relative to the adapter's root: the name and `.json`. Returns
 * `null` when `name` breaks the name rule, so a bad name never becomes part of a key.
 */
export function instanceKey(name: string): string | null {
  return isValidName(name) ? `${name}${DOCUMENT_SUFFIX}` : null
}

/**
 * The key of the probe file that proves a store enforces conditional writes, relative to the
 * adapter's root: `.openchameleon-init`. It is not an instance document, so a listing drops it, but
 * an adapter must accept reads and writes of it.
 */
export function probeKey(): string {
  return PROBE_FILE
}

/**
 * The instance name a listed key stands for, or `null` when the key is not an instance document:
 * nested deeper, not ending in `.json` (so the `.openchameleon-init` probe file and `.lock` files),
 * or holding a name that breaks the name rule (including uppercase). The key is relative to the
 * adapter's root, as every key the library and an adapter exchange is.
 */
export function instanceNameFromKey(key: string): string | null {
  if (!key.endsWith(DOCUMENT_SUFFIX)) return null
  const name = key.slice(0, key.length - DOCUMENT_SUFFIX.length)
  return isValidName(name) ? name : null
}
