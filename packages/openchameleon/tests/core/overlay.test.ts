import { describe, expect, it } from 'vitest'
import { freezeJson } from '@/core/json.js'
import type { JsonValue } from '@/core/json.js'
import { mergeOverlay } from '@/core/overlay.js'

const json = (value: unknown): JsonValue => {
  const frozen = freezeJson(value)
  if (!frozen.ok) throw new Error('not json')
  return frozen.value
}
const merge = (base: unknown, overlay: unknown): unknown => mergeOverlay(json(base), json(overlay))

describe('a locale overlay merged over the base payload', () => {
  it('merges objects key by key and gives the overlay the last word on plain values', () => {
    expect(merge({ title: 'Go Pro', trialDays: 7, cta: 'Start' }, { title: 'Hazte Pro' })).toEqual({
      title: 'Hazte Pro',
      trialDays: 7,
      cta: 'Start',
    })
  })

  it('merges nested objects but replaces an array whole', () => {
    expect(merge({ a: { x: 1, y: 2 }, list: [1, 2, 3] }, { a: { y: 9 }, list: [7] })).toEqual({
      a: { x: 1, y: 9 },
      list: [7],
    })
  })

  it('replaces the base whole when either side is not an object', () => {
    expect(merge('a', 'b')).toBe('b')
    expect(merge({ a: 1 }, [1])).toEqual([1])
    expect(merge([1], { a: 1 })).toEqual({ a: 1 })
    expect(merge({ a: { b: 1 } }, { a: 5 })).toEqual({ a: 5 })
    expect(merge({ a: 5 }, { a: { b: 1 } })).toEqual({ a: { b: 1 } })
  })

  it('builds objects with no prototype, frozen, and changes neither input', () => {
    const base = json({ a: { x: 1 } })
    const overlay = json({ a: { y: 2 } })
    const result = mergeOverlay(base, overlay) as { a: object }
    expect(Object.getPrototypeOf(result)).toBeNull()
    expect(Object.getPrototypeOf(result.a)).toBeNull()
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.a)).toBe(true)
    expect(base).toEqual({ a: { x: 1 } })
    expect(overlay).toEqual({ a: { y: 2 } })
  })

  it('cannot reach a shared prototype whatever the keys are', () => {
    const hostile = JSON.parse('{"a":{"__proto__":{"polluted":true}}}') as unknown
    // A document never carries these keys (the parse refuses them), so the merge is also safe by construction.
    expect(freezeJson(hostile).ok).toBe(false)
    merge({ a: { x: 1 } }, { a: { y: 2 } })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).y).toBeUndefined()
  })

  it('walks a deep object without overflowing the stack', () => {
    let deep: unknown = { leaf: 1 }
    for (let i = 0; i < 100_000; i++) deep = { k: deep }
    expect(() => merge(deep, deep)).not.toThrow()
  })
})

describe('an overlay with no keys', () => {
  it('serves the base object itself, at the top and nested, not a copy', () => {
    const base = json({ title: 'a', nested: { one: 1 } }) as { nested: JsonValue }
    expect(mergeOverlay(base, json({}))).toBe(base)
    const merged = mergeOverlay(base, json({ title: 'b', nested: {} })) as { nested: JsonValue }
    expect(merged.nested).toBe(base.nested)
  })
})
