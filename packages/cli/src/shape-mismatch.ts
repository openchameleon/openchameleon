import type { JsonValue } from 'openchameleon'
import { isTree } from './import/old-json.js'
import { mergedOver } from './import/translations.js'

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

/** An arm as a file gives it: its payload and one overlay per locale. */
export interface CheckedArm {
  readonly name: string
  readonly data: unknown
  readonly locales?: object
}

/** Which arm, and which locale if any, first differs from the default, in words that hold no value. */
export function shapeMessage(
  arms: readonly CheckedArm[],
  defaultValue: JsonValue,
): string | undefined {
  for (const arm of arms) {
    const payloads: [string, unknown][] = [['', arm.data]]
    for (const [tag, overlay] of Object.entries(arm.locales ?? {})) {
      payloads.push([` locale ${tag}`, mergedOver(arm.data as JsonValue, overlay as JsonValue)])
    }
    for (const [locale, payload] of payloads) {
      const found = firstMismatch(defaultValue, payload)
      if (found === undefined) continue
      return `arm '${arm.name}'${locale} does not match the shape of the default: at '${found.path}' the default has ${found.expected} and the payload has ${found.found}`
    }
  }
  return undefined
}
