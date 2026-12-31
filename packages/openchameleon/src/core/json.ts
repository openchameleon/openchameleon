/** Any value JSON can hold. Objects have no prototype and are frozen once checked. */
export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue }

/** Keys that are refused at any depth: the standard defence against prototype pollution. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

/** Why a value could not be taken as JSON. */
export type JsonFailureReason = 'forbiddenKey' | 'notJson'

/**
 * Where a value failed. `path` names only the structural part of the location (array indexes and
 * the document's own field names, at most {@link MAX_PATH_SEGMENTS} segments), never a key or a
 * value taken from the bytes.
 */
export interface JsonFailure {
  readonly reason: JsonFailureReason
  readonly path: string
}

export type JsonResult =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false; readonly failure: JsonFailure }

const MAX_PATH_SEGMENTS = 5

/** The only field names that may appear in a reported path. */
const PATH_FIELDS: ReadonlySet<string> = new Set([
  'experiments',
  'control',
  'variations',
  'data',
  'locales',
  'history',
  'splits',
])

interface Frame {
  readonly src: object
  readonly dst: unknown[] | Record<string, unknown>
  /** Own keys of an object source; `null` for an array source. */
  readonly keys: readonly string[] | null
  /** The key or index under which this frame's value sits in its parent. */
  readonly label: string | number | null
  next: number
}

function describePath(frames: readonly Frame[], leaf: string | number | null): string {
  const labels = [...frames.map((frame) => frame.label), leaf].filter((l) => l !== null)
  const shown = labels
    .slice(0, MAX_PATH_SEGMENTS)
    .map((label) =>
      typeof label === 'number' ? `[${label}]` : PATH_FIELDS.has(label) ? label : '*',
    )
  let path = ''
  for (const segment of shown)
    path += segment.startsWith('[') || path === '' ? segment : `.${segment}`
  return labels.length > MAX_PATH_SEGMENTS ? `${path}…` : path
}

/** True for an object made by a literal, `JSON.parse` or `Object.create(null)`, not a class instance. */
export function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Check that `root` is made of JSON values only and copy it into frozen objects with no prototype
 * and frozen arrays. Walks with an explicit stack, so no depth overflows it.
 *
 * Refused: the keys in {@link FORBIDDEN_KEYS} at any depth, `undefined`, functions, symbols,
 * bigints, non-finite numbers, circular references, and objects that are not plain (class
 * instances, `Map`, `Date`, ...). A value shared by two places that is not its own ancestor is
 * accepted and copied once per place. Key order is preserved as JavaScript enumerates it.
 */
export function freezeJson(root: unknown): JsonResult {
  const stack: Frame[] = []
  const ancestors = new Set<object>()
  const fail = (reason: JsonFailureReason, leaf: string | number | null): JsonResult => ({
    ok: false,
    failure: { reason, path: describePath(stack, leaf) },
  })

  /** Start a frame for an array or object; returns the new container, or a failure. */
  function open(
    value: object,
    label: string | number | null,
  ): { container: unknown[] | Record<string, unknown> } | JsonResult {
    if (ancestors.has(value)) return fail('notJson', label)
    let container: unknown[] | Record<string, unknown>
    let keys: readonly string[] | null
    if (Array.isArray(value)) {
      container = new Array<unknown>(value.length)
      keys = null
    } else {
      if (!isPlainObject(value)) return fail('notJson', label)
      keys = Object.keys(value)
      if (keys.some((key) => FORBIDDEN_KEYS.has(key))) return fail('forbiddenKey', label)
      container = Object.create(null) as Record<string, unknown>
    }
    ancestors.add(value)
    stack.push({ src: value, dst: container, keys, label, next: 0 })
    return { container }
  }

  /** Turn one value into its copy, opening a frame when it is a container. */
  function take(value: unknown, label: string | number | null): { copy: unknown } | JsonResult {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      return { copy: value }
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? { copy: value } : fail('notJson', label)
    }
    if (typeof value === 'object') {
      const opened = open(value, label)
      return 'container' in opened ? { copy: opened.container } : opened
    }
    return fail('notJson', label)
  }

  const first = take(root, null)
  if (!('copy' in first)) return first
  if (stack.length === 0) return { ok: true, value: first.copy as JsonValue }

  const rootCopy = first.copy
  for (;;) {
    const frame = stack[stack.length - 1]
    if (frame === undefined) break
    const size = frame.keys === null ? (frame.src as unknown[]).length : frame.keys.length
    if (frame.next >= size) {
      Object.freeze(frame.dst)
      ancestors.delete(frame.src)
      stack.pop()
      continue
    }
    const index = frame.next++
    if (frame.keys === null) {
      const item = take((frame.src as unknown[])[index], index)
      if (!('copy' in item)) return item
      ;(frame.dst as unknown[])[index] = item.copy
    } else {
      const key = frame.keys[index] as string
      const item = take((frame.src as Record<string, unknown>)[key], key)
      if (!('copy' in item)) return item
      ;(frame.dst as Record<string, unknown>)[key] = item.copy
    }
  }
  return { ok: true, value: rootCopy as JsonValue }
}

/**
 * How many values `root` holds: the members of its objects and the elements of its arrays, at every
 * depth. `root` itself is not counted. Walks with an explicit stack.
 */
export function countValues(root: JsonValue): number {
  let count = 0
  const stack: JsonValue[] = [root]
  while (stack.length > 0) {
    const value = stack.pop()
    if (value === null || typeof value !== 'object') continue
    for (const child of Object.values(value) as JsonValue[]) {
      count += 1
      stack.push(child)
    }
  }
  return count
}

type WriteFrame =
  | { readonly items: readonly JsonValue[]; keys: null; next: number; obj: null }
  | {
      readonly items: null
      keys: readonly string[]
      next: number
      obj: { readonly [k: string]: JsonValue }
    }

/**
 * Compact JSON text of a checked value, with objects' keys in the order JavaScript enumerates them.
 * Walks with an explicit stack, so no depth overflows it. `-0` is written as `-0` so reading the
 * text back gives the same value.
 */
export function stringifyJson(root: JsonValue): string {
  const out: string[] = []
  const stack: WriteFrame[] = []

  function emit(value: JsonValue): void {
    if (value === null || typeof value !== 'object') {
      out.push(Object.is(value, -0) ? '-0' : JSON.stringify(value))
    } else if (Array.isArray(value)) {
      out.push('[')
      stack.push({ items: value as readonly JsonValue[], keys: null, next: 0, obj: null })
    } else {
      out.push('{')
      const obj = value as { readonly [k: string]: JsonValue }
      stack.push({ items: null, keys: Object.keys(obj), next: 0, obj })
    }
  }

  emit(root)
  for (;;) {
    const frame = stack[stack.length - 1]
    if (frame === undefined) break
    const size = frame.keys === null ? frame.items.length : frame.keys.length
    if (frame.next >= size) {
      out.push(frame.keys === null ? ']' : '}')
      stack.pop()
      continue
    }
    if (frame.next > 0) out.push(',')
    const index = frame.next++
    if (frame.keys === null) {
      emit(frame.items[index] as JsonValue)
    } else {
      const key = frame.keys[index] as string
      out.push(JSON.stringify(key), ':')
      emit(frame.obj[key] as JsonValue)
    }
  }
  return out.join('')
}
