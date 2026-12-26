import { isDeepStrictEqual } from 'node:util'
import type { JsonValue } from 'openchameleon'

type Tree = { readonly [key: string]: JsonValue }

const isTree = (value: JsonValue): value is Tree =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The overlay that serves `base` as it is: nothing to merge into an object, else the value again. */
export function unchanged(base: JsonValue): JsonValue {
  return isTree(base) ? {} : base
}

/** `overlay` merged over `base` by the library's rule, for what has to be looked at here. */
export function mergedOver(base: JsonValue, overlay: JsonValue): JsonValue {
  if (!isTree(base) || !isTree(overlay)) return overlay
  const entries = new Map<string, JsonValue>(Object.entries(base))
  for (const [key, value] of Object.entries(overlay)) {
    const under = entries.get(key)
    entries.set(key, under === undefined ? value : mergedOver(under, value))
  }
  return Object.fromEntries(entries)
}

/**
 * The smallest overlay that, merged over `base` the way the library merges one (objects key by key,
 * arrays and plain values replaced whole), gives a payload deep-equal to `served`. `undefined` when
 * no overlay can: a merge never removes a key, so `served` lacks one that `base` has.
 */
export function overlayFor(base: JsonValue, served: JsonValue): JsonValue | undefined {
  const overlay = differenceOf(base, served)
  if (overlay === undefined) return undefined
  return isDeepStrictEqual(mergedOver(base, overlay), served) ? overlay : undefined
}

function differenceOf(base: JsonValue, served: JsonValue): JsonValue | undefined {
  if (!isTree(base) || !isTree(served)) return isTree(base) ? served : structuredClone(served)
  if (Object.keys(base).some((key) => !Object.hasOwn(served, key))) return undefined
  const overlay: [string, JsonValue][] = []
  for (const [key, value] of Object.entries(served)) {
    if (!Object.hasOwn(base, key)) {
      overlay.push([key, value])
      continue
    }
    const under = base[key] as JsonValue
    if (isDeepStrictEqual(under, value)) continue
    const inner = differenceOf(under, value)
    if (inner === undefined) return undefined
    overlay.push([key, inner])
  }
  // fromEntries defines each key as the object's own, so no key can reach a prototype.
  return Object.fromEntries(overlay)
}
