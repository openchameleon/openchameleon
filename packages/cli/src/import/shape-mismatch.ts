import type { JsonValue } from 'openchameleon'
import { isTree } from './old-json.js'

/** Where a payload first differs from the default's shape, and the two kinds; never a value. */
export interface Mismatch {
  readonly path: string
  readonly expected: string
  readonly found: string
}

const kindOf = (value: unknown): string =>
  value === null
    ? 'null'
    : value === undefined
      ? 'nothing'
      : Array.isArray(value)
        ? 'an array'
        : typeof value === 'object'
          ? 'an object'
          : typeof value === 'string'
            ? 'text'
            : `a ${typeof value}`

/**
 * The first difference in the order of the default's keys, by the library's shape rules: kinds
 * agree, an object has every key of the default, every item of an array fits the default's first.
 */
export function firstMismatch(shape: JsonValue, value: unknown): Mismatch | undefined {
  const stack: [string, unknown, unknown][] = [['', shape, value]]
  while (stack.length > 0) {
    const [path, want, got] = stack.pop() as [string, unknown, unknown]
    const expected = kindOf(want)
    if (expected !== kindOf(got)) {
      return { path: path === '' ? '(the whole payload)' : path, expected, found: kindOf(got) }
    }
    const next: [string, unknown, unknown][] = []
    if (Array.isArray(want) && want.length > 0) {
      ;(got as unknown[]).forEach((item, i) => next.push([`${path}[${i}]`, want[0], item]))
    } else if (isTree(want)) {
      const held = got as Record<string, unknown>
      for (const key of Object.keys(want)) {
        const under = Object.hasOwn(held, key) ? held[key] : undefined
        next.push([path === '' ? key : `${path}.${key}`, want[key], under])
      }
    }
    for (let i = next.length - 1; i >= 0; i -= 1) stack.push(next[i] as [string, unknown, unknown])
  }
  return undefined
}
