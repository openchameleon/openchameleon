import { describe, expect, it } from 'vitest'
import { freezeJson, stringifyJson } from '@/core/json.js'
import type { JsonValue } from '@/core/json.js'

function deepObjectText(depth: number): string {
  return '{"a":'.repeat(depth) + '1' + '}'.repeat(depth)
}

function deepArrayText(depth: number): string {
  return '['.repeat(depth) + ']'.repeat(depth)
}

describe('freezeJson', () => {
  it('copies into frozen objects with no prototype and frozen arrays', () => {
    const result = freezeJson({ a: { b: [1, { c: 2 }] } })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const root = result.value as { a: { b: [number, { c: number }] } }
    expect(Object.getPrototypeOf(root)).toBeNull()
    expect(Object.isFrozen(root)).toBe(true)
    expect(Object.isFrozen(root.a.b)).toBe(true)
    expect(Object.getPrototypeOf(root.a.b[1])).toBeNull()
    expect(Object.isFrozen(root.a.b[1])).toBe(true)
  })

  it('keeps the key order JavaScript enumerates, integer-like keys first', () => {
    const result = freezeJson(JSON.parse('{"b":1,"2":2,"a":3,"1":4}'))
    expect(result.ok && Object.keys(result.value as object)).toEqual(['1', '2', 'b', 'a'])
  })

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses %s as a key at the top level',
    (key) => {
      const result = freezeJson(JSON.parse(`{"${key}":{"x":1}}`))
      expect(result).toMatchObject({ ok: false, failure: { reason: 'forbiddenKey' } })
    },
  )

  it('refuses a JSON-escaped __proto__ key', () => {
    const result = freezeJson(JSON.parse('{"\\u005f_proto__":1}'))
    expect(result).toMatchObject({ ok: false, failure: { reason: 'forbiddenKey' } })
  })

  it('refuses a forbidden key nested inside arrays and objects, and does not pollute', () => {
    const result = freezeJson(JSON.parse('{"a":[{"b":{"__proto__":{"polluted":true}}}]}'))
    expect(result).toMatchObject({ ok: false, failure: { reason: 'forbiddenKey' } })
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it('reports a path of indexes and known field names only', () => {
    const result = freezeJson({
      experiments: [{ control: { data: { secret: { constructor: 1 } } } }],
    })
    expect(result).toEqual({
      ok: false,
      failure: { reason: 'forbiddenKey', path: 'experiments[0].control.data.*' },
    })
    expect(JSON.stringify(result)).not.toContain('secret')
  })

  it('shows a path of exactly 5 segments whole and cuts a longer one to 5 with an ellipsis', () => {
    const nest = (depth: number): unknown => {
      let value: unknown = { constructor: 1 }
      for (let i = 0; i < depth; i++) value = { data: value }
      return value
    }
    expect(freezeJson(nest(5))).toMatchObject({ failure: { path: 'data.data.data.data.data' } })
    expect(freezeJson(nest(6))).toMatchObject({ failure: { path: 'data.data.data.data.data…' } })
  })

  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
    ['a bigint', 1n],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
    ['a class instance', new (class X {})()],
    ['a nested undefined', { a: [undefined] }],
  ])('refuses %s', (_label, value) => {
    expect(freezeJson(value)).toMatchObject({ ok: false, failure: { reason: 'notJson' } })
  })

  it('refuses a circular reference but accepts a value shared by two places', () => {
    const loop: Record<string, unknown> = {}
    loop.self = loop
    expect(freezeJson(loop)).toMatchObject({ ok: false, failure: { reason: 'notJson' } })
    const shared = { x: 1 }
    expect(freezeJson({ a: shared, b: shared }).ok).toBe(true)
  })

  it('walks 100,000 levels of nested objects without overflowing the stack', () => {
    const result = freezeJson(JSON.parse(deepObjectText(100_000)))
    expect(result.ok).toBe(true)
    expect(stringifyJson((result as { value: JsonValue }).value)).toBe(deepObjectText(100_000))
  })

  it('walks 100,000 levels of nested arrays', () => {
    const result = freezeJson(JSON.parse(deepArrayText(100_000)))
    expect(result.ok).toBe(true)
    expect(stringifyJson((result as { value: JsonValue }).value)).toBe(deepArrayText(100_000))
  })

  it('finds a forbidden key at the bottom of a 100,000-level object', () => {
    const text = '{"a":'.repeat(100_000) + '{"__proto__":1}' + '}'.repeat(100_000)
    expect(freezeJson(JSON.parse(text))).toMatchObject({
      ok: false,
      failure: { reason: 'forbiddenKey' },
    })
  })
})

describe('stringifyJson', () => {
  it('writes compact JSON equal to JSON.stringify for ordinary values', () => {
    const value = { b: [1, 'x', null, true, { c: 'é"\\\n' }], a: {}, e: [] } as JsonValue
    expect(stringifyJson(value)).toBe(JSON.stringify(value))
  })

  it('writes integer-like keys first, as JavaScript enumerates them', () => {
    expect(stringifyJson(JSON.parse('{"b":1,"10":2,"2":3}') as JsonValue)).toBe(
      '{"2":3,"10":2,"b":1}',
    )
  })

  it('writes -0 so that reading it back gives -0', () => {
    expect(stringifyJson([-0, 0])).toBe('[-0,0]')
    expect(Object.is((JSON.parse('[-0]') as number[])[0], -0)).toBe(true)
  })

  it('writes a lone surrogate as an escape', () => {
    expect(stringifyJson('\ud800')).toBe('"\\ud800"')
  })
})
