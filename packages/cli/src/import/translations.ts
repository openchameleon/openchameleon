import { isDeepStrictEqual } from 'node:util'
import type { JsonValue } from 'openchameleon'
import { isTree } from './old-json.js'

type Tree = { readonly [key: string]: JsonValue }

/** The overlay that serves `base` as it is: nothing to merge into an object, else the value again. */
export function unchanged(base: JsonValue): JsonValue {
  return isTree(base) ? {} : base
}

/** `overlay` merged over `base` by the library's rule, for what has to be looked at here. */
export function mergedOver(base: JsonValue, overlay: JsonValue): JsonValue {
  if (!isTree(base) || !isTree(overlay)) return overlay
  if (Object.keys(overlay).length === 0) return base
  const entries = new Map<string, JsonValue>(Object.entries(base as Tree))
  for (const [key, value] of Object.entries(overlay as Tree)) {
    const under = entries.get(key)
    entries.set(key, under === undefined ? value : mergedOver(under, value))
  }
  return Object.fromEntries(entries)
}

const keysSeen = new WeakMap<object, readonly string[]>()

/** The keys of `base`, listed once however many locales are compared with it. */
function keysOf(base: object): readonly string[] {
  let keys = keysSeen.get(base)
  if (keys === undefined) keysSeen.set(base, (keys = Object.keys(base)))
  return keys
}

/**
 * The smallest overlay that, merged over `base` the way the library merges one (objects key by key,
 * arrays and plain values replaced whole), gives a payload deep-equal to `served`. `undefined` when
 * no overlay can: a merge never removes a key, so `served` lacks one that `base` has.
 */
export function overlayFor(base: JsonValue, served: JsonValue): JsonValue | undefined {
  if (!isTree(base) || !isTree(served)) return isTree(base) ? served : structuredClone(served)
  if (keysOf(base).some((key) => !Object.hasOwn(served, key))) return undefined
  const overlay: [string, JsonValue][] = []
  for (const [key, value] of Object.entries(served as Tree)) {
    if (!Object.hasOwn(base, key)) {
      overlay.push([key, value])
      continue
    }
    const under = (base as Tree)[key] as JsonValue
    if (isDeepStrictEqual(under, value)) continue
    const inner = overlayFor(under, value)
    if (inner === undefined) return undefined
    overlay.push([key, inner])
  }
  // fromEntries defines each key as the object's own, so no key can reach a prototype.
  return Object.fromEntries(overlay)
}
