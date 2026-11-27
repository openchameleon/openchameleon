import type { JsonValue } from 'openchameleon'

type Step = string | number
type Tree = Record<string, unknown>

/** Keys that must never be walked or set, whatever an old file says. */
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])

/** `cta[0].label` as `['cta', 0, 'label']`; `null` for a path this reader cannot take apart. */
export function parsePath(path: string): Step[] | null {
  const steps: Step[] = []
  for (const part of path.split('.')) {
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part)
    if (match === null) return null
    const key = match[1] as string
    if (key !== '') {
      if (FORBIDDEN.has(key)) return null
      steps.push(key)
    }
    for (const index of (match[2] as string).matchAll(/\[(\d+)\]/g)) steps.push(Number(index[1]))
  }
  return steps.length === 0 ? null : steps
}

function isTree(value: unknown): value is Tree {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The child of `node` at `step`, only when it is one of the node's own entries. */
function child(node: unknown, step: Step): unknown {
  if (typeof step === 'number') {
    return Array.isArray(node) && step < node.length ? (node as unknown[])[step] : undefined
  }
  return isTree(node) && Object.hasOwn(node, step) ? node[step] : undefined
}

/** A translated value is a string or an array of strings, as the old library stored them. */
function isTranslation(value: unknown): value is string | string[] {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  )
}

/** What one locale's old path map became. */
export interface Overlay {
  readonly overlay: JsonValue
  /** How many paths could not be applied to the payload and were left out. */
  readonly unresolved: number
}

/**
 * One locale's old `{ path: translated text }` map as an overlay on `base`, in the payload's own
 * shape. Objects down to the first array are kept as objects; an array in an overlay replaces the
 * base's array whole, so a path through an array becomes the whole translated array. A path that
 * cannot be read or does not lead to a place in `base` is counted in `unresolved` and left out.
 */
export function pathsToOverlay(base: JsonValue, paths: Readonly<Record<string, unknown>>): Overlay {
  const translated = structuredClone(base) as unknown
  const overlay: Tree = {}
  let wholeRoot = false
  let unresolved = 0
  for (const [path, text] of Object.entries(paths)) {
    const steps = parsePath(path)
    if (steps === null || !isTranslation(text)) {
      unresolved += 1
      continue
    }
    let node: unknown = translated
    for (const step of steps.slice(0, -1)) node = child(node, step)
    const last = steps[steps.length - 1] as Step
    if (typeof last === 'number') {
      if (!Array.isArray(node) || last >= node.length) {
        unresolved += 1
        continue
      }
      node[last] = text
    } else if (isTree(node)) {
      node[last] = text
    } else {
      unresolved += 1
      continue
    }
    const firstIndex = steps.findIndex((step) => typeof step === 'number')
    const keys = (firstIndex === -1 ? steps : steps.slice(0, firstIndex)) as string[]
    if (keys.length === 0) {
      wholeRoot = true
      continue
    }
    let into = overlay
    let fits = true
    for (const key of keys.slice(0, -1)) {
      const next: unknown = Object.hasOwn(into, key) ? into[key] : (into[key] = {})
      if (!isTree(next)) {
        fits = false
        break
      }
      into = next
    }
    if (!fits) {
      unresolved += 1
      continue
    }
    let value: unknown = translated
    for (const key of keys) value = child(value, key)
    into[keys[keys.length - 1] as string] = value
  }
  return { overlay: (wholeRoot ? translated : overlay) as JsonValue, unresolved }
}
