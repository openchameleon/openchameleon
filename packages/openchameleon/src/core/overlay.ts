import type { JsonValue } from './json.js'

type Obj = { readonly [key: string]: JsonValue }

function isObject(value: JsonValue | undefined): value is Obj {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
}

function hasNoKeys(value: Obj): boolean {
  return Object.keys(value).length === 0
}

/** True when merging this overlay over an object copies nothing: it is an object with no keys. */
export function isEmptyOverlay(overlay: JsonValue): boolean {
  return isObject(overlay) && hasNoKeys(overlay)
}

/**
 * How many values a merge over this payload can copy: the members of its objects, at every depth
 * reached through objects. An array counts as one, because a merge shares or replaces it whole.
 * Walks with an explicit stack.
 */
export function copiedValues(payload: JsonValue): number {
  let count = 0
  const stack: JsonValue[] = [payload]
  while (stack.length > 0) {
    const value = stack.pop()
    if (!isObject(value)) continue
    for (const key of Object.keys(value)) {
      count += 1
      stack.push(value[key] as JsonValue)
    }
  }
  return count
}

interface Frame {
  readonly base: Obj
  readonly overlay: Obj
  readonly out: Record<string, JsonValue>
}

/**
 * A locale overlay merged over its arm's base payload. Objects merge key by key into new objects
 * with no prototype; arrays and plain values in the overlay replace the base's whole. Only own keys
 * are copied, so a merge can never reach a shared prototype. An overlay with no keys copies
 * nothing: the base itself is the result. The inputs are not changed; the result
 * is frozen and shares the inputs' (already frozen) untouched parts. Walks with an explicit stack.
 */
export function mergeOverlay(base: JsonValue, overlay: JsonValue): JsonValue {
  if (!isObject(base) || !isObject(overlay)) return overlay
  if (hasNoKeys(overlay)) return base
  const root = Object.create(null) as Record<string, JsonValue>
  const made: object[] = [root]
  const stack: Frame[] = [{ base, overlay, out: root }]
  while (stack.length > 0) {
    const frame = stack.pop() as Frame
    for (const key of Object.keys(frame.base)) frame.out[key] = frame.base[key] as JsonValue
    for (const key of Object.keys(frame.overlay)) {
      const next = frame.overlay[key] as JsonValue
      const under = Object.hasOwn(frame.base, key) ? frame.base[key] : undefined
      if (isObject(next) && isObject(under)) {
        // Nothing to change: `under`, copied with its parent above, is shared as it is.
        if (hasNoKeys(next)) continue
        const child = Object.create(null) as Record<string, JsonValue>
        made.push(child)
        frame.out[key] = child
        stack.push({ base: under, overlay: next, out: child })
      } else {
        frame.out[key] = next
      }
    }
  }
  for (const object of made) Object.freeze(object)
  return root
}
