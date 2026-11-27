import type { JsonValue } from './json.js'

function isObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * True when `value` has the shape of `shape`, the instance's default. The rules, applied all the
 * way down: the JSON kinds agree (null, boolean, number, string, array, object); an object has
 * every key the default has, each value in the default's shape, and may have more keys (so a default
 * `{}` accepts any object); null matches only null; every element of an array has the shape of the
 * default array's first element (a default empty array accepts any array); numbers, strings and
 * booleans match on kind alone. Walks with an explicit stack, so no depth overflows it.
 */
export function matchesShape(shape: JsonValue, value: JsonValue): boolean {
  const stack: [JsonValue, JsonValue][] = [[shape, value]]
  while (stack.length > 0) {
    const [want, got] = stack.pop() as [JsonValue, JsonValue]
    if (want === null) {
      if (got !== null) return false
    } else if (Array.isArray(want)) {
      if (!Array.isArray(got)) return false
      const first = want[0]
      if (first !== undefined)
        for (const item of got as readonly JsonValue[]) stack.push([first, item])
    } else if (isObject(want)) {
      if (!isObject(got)) return false
      for (const key of Object.keys(want)) {
        // The kind check would also refuse a missing key (it reads as undefined); this says it outright.
        if (!Object.hasOwn(got, key)) return false
        stack.push([want[key] as JsonValue, got[key] as JsonValue])
      }
    } else if (typeof want !== typeof got || got === null) {
      return false
    }
  }
  return true
}
