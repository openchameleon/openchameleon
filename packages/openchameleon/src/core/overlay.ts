import type { JsonValue } from './json.js'

type Obj = { readonly [key: string]: JsonValue }

function isObject(value: JsonValue | undefined): value is Obj {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
}

interface Frame {
  readonly base: Obj
  readonly overlay: Obj
  readonly out: Record<string, JsonValue>
}

/**
 * A locale overlay merged over its arm's base payload. Objects merge key by key into new objects
 * with no prototype; arrays and plain values in the overlay replace the base's whole. Only own keys
 * are copied, so a merge can never reach a shared prototype. The inputs are not changed; the result
 * is frozen and shares the inputs' (already frozen) untouched parts. Walks with an explicit stack.
 */
export function mergeOverlay(base: JsonValue, overlay: JsonValue): JsonValue {
  if (!isObject(base) || !isObject(overlay)) return overlay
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
