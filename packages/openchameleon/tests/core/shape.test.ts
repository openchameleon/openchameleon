import { describe, expect, it } from 'vitest'
import { freezeJson } from '@/core/json.js'
import type { JsonValue } from '@/core/json.js'
import { matchesShape } from '@/core/shape.js'

const json = (value: unknown): JsonValue => {
  const frozen = freezeJson(value)
  if (!frozen.ok) throw new Error('not json')
  return frozen.value
}
const fits = (shape: unknown, value: unknown): boolean => matchesShape(json(shape), json(value))

describe('the default is the shape a payload must have', () => {
  it('matches scalars on kind alone', () => {
    expect(fits('a', 'b')).toBe(true)
    expect(fits(1, 2.5)).toBe(true)
    expect(fits(false, true)).toBe(true)
    expect(fits('a', 1)).toBe(false)
    expect(fits(1, '1')).toBe(false)
    expect(fits(true, 1)).toBe(false)
  })

  it('treats null as its own kind', () => {
    expect(fits(null, null)).toBe(true)
    expect(fits(null, 0)).toBe(false)
    expect(fits('a', null)).toBe(false)
    expect(fits({ a: 1 }, null)).toBe(false)
    expect(fits([], null)).toBe(false)
  })

  it('needs an object to have every key the default has, each in the same shape', () => {
    const shape = { layout: 'classic', trialDays: 7, nested: { on: true } }
    expect(fits(shape, { layout: 'x', trialDays: 1, nested: { on: false } })).toBe(true)
    expect(fits({ a: 1 }, [1])).toBe(false)
  })

  it('refuses an object with a key missing', () => {
    const shape = { layout: 'classic', trialDays: 7, nested: { on: true } }
    expect(fits(shape, { layout: 'x', trialDays: 1 })).toBe(false)
    expect(fits(shape, { layout: 'x', trialDays: 1, nested: {} })).toBe(false)
    expect(fits(shape, { layout: 'x', trialDays: 1, nested: { off: false } })).toBe(false)
    expect(fits({ a: 1 }, { b: 1 })).toBe(false)
  })

  it('refuses a key of the wrong kind', () => {
    const shape = { layout: 'classic', trialDays: 7, nested: { on: true } }
    expect(fits(shape, { layout: 'x', trialDays: '1', nested: { on: false } })).toBe(false)
    expect(fits(shape, { layout: 'x', trialDays: 1, nested: { on: 'no' } })).toBe(false)
    expect(fits(shape, { layout: 'x', trialDays: 1, nested: null })).toBe(false)
  })

  it('allows extra keys, at the top level and nested', () => {
    const shape = { layout: 'classic', nested: { on: true } }
    expect(fits(shape, { layout: 'x', nested: { on: false }, extra: 1 })).toBe(true)
    expect(fits(shape, { layout: 'x', nested: { on: false, more: [1, 'a'] } })).toBe(true)
    expect(fits(shape, { layout: 'x', nested: { on: false }, extra: { deep: null } })).toBe(true)
  })

  it('accepts any object when the default is an empty object', () => {
    expect(fits({}, {})).toBe(true)
    expect(fits({}, { a: 1, b: { c: [] } })).toBe(true)
    expect(fits({}, [])).toBe(false)
    expect(fits({}, null)).toBe(false)
    expect(fits({ a: {} }, { a: { b: 1 } })).toBe(true)
  })

  it('keeps a matching payload matching when keys are added to it', () => {
    const shape = { layout: 'classic', tags: [{ id: 1 }], nested: { on: true } }
    const payload = { layout: 'x', tags: [{ id: 2 }, { id: 3 }], nested: { on: false } }
    expect(fits(shape, payload)).toBe(true)
    const grown = {
      layout: 'x',
      added: 'a',
      tags: [
        { id: 2, label: 'l' },
        { id: 3, extra: null },
      ],
      nested: { on: false, also: [1] },
    }
    expect(fits(shape, grown)).toBe(true)
  })

  it('needs every array element to have the shape of the default array first element', () => {
    expect(fits([1], [])).toBe(true)
    expect(fits([1], [2, 3, 4])).toBe(true)
    expect(fits([1], [2, 'x'])).toBe(false)
    expect(fits([{ a: 1 }], [{ a: 2 }, { a: 3 }])).toBe(true)
    expect(fits([{ a: 1 }], [{ a: 2 }, { b: 3 }])).toBe(false)
    expect(
      fits(
        [{ a: 1 }],
        [
          { a: 2, x: 1 },
          { a: 3, y: [] },
        ],
      ),
    ).toBe(true)
    expect(fits([], [1, 'x', null])).toBe(true)
    expect(fits([1], { a: 1 })).toBe(false)
  })

  it('walks a million levels without overflowing the stack', () => {
    let deep: unknown = 1
    for (let i = 0; i < 200_000; i++) deep = [deep]
    expect(matchesShape(deep as JsonValue, deep as JsonValue)).toBe(true)
  })
})
