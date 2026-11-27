import { describe, expect, it } from 'vitest'
import type { JsonValue } from 'openchameleon'
import { parsePath, pathsToOverlay } from '@/import/translations.js'

const base: JsonValue = {
  headline: { title: 'Try it free' },
  bullets: { items: ['One', 'Two'] },
  cta: [{ label: 'Start' }, { label: 'Skip' }],
  price: 5,
}

describe('reading an old translation path', () => {
  it('splits keys and indexes', () => {
    expect(parsePath('cta[0].label')).toEqual(['cta', 0, 'label'])
    expect(parsePath('a.b.c')).toEqual(['a', 'b', 'c'])
    expect(parsePath('grid[1][2]')).toEqual(['grid', 1, 2])
    expect(parsePath('[0].x')).toEqual([0, 'x'])
  })

  it('refuses what it cannot read, and the keys that reach a prototype', () => {
    expect(parsePath('')).toBeNull()
    expect(parsePath('a[b]')).toBeNull()
    expect(parsePath('a..b')).not.toBeNull()
    expect(parsePath('__proto__.x')).toBeNull()
    expect(parsePath('a.constructor')).toBeNull()
    expect(parsePath('prototype')).toBeNull()
  })
})

describe('old translations to an overlay', () => {
  it('keeps objects as objects down to the first array and makes a path through an array the whole array', () => {
    const { overlay, unresolved } = pathsToOverlay(base, {
      'headline.title': 'Pruébalo gratis',
      'bullets.items': ['Uno', 'Dos'],
      'cta[0].label': 'Empezar',
      'cta[1].label': 'Omitir',
    })
    expect(unresolved).toBe(0)
    expect(overlay).toEqual({
      headline: { title: 'Pruébalo gratis' },
      bullets: { items: ['Uno', 'Dos'] },
      cta: [{ label: 'Empezar' }, { label: 'Omitir' }],
    })
  })

  it('leaves out what is unchanged, so the overlay holds only the translated places', () => {
    const { overlay } = pathsToOverlay(base, { 'headline.title': 'Hola' })
    expect(overlay).toEqual({ headline: { title: 'Hola' } })
    expect(overlay).not.toHaveProperty('price')
  })

  it('does not change the base payload it was given', () => {
    const copy = structuredClone(base)
    pathsToOverlay(base, { 'cta[0].label': 'Empezar' })
    expect(base).toEqual(copy)
  })

  it('applies a path that starts with an index to the whole array', () => {
    const { overlay } = pathsToOverlay([{ t: 'a' }, { t: 'b' }], { '[1].t': 'B' })
    expect(overlay).toEqual([{ t: 'a' }, { t: 'B' }])
  })

  it('counts a path that does not lead anywhere, and a value that is not text, and carries the rest', () => {
    const { overlay, unresolved } = pathsToOverlay(base, {
      'headline.title': 'Hola',
      'missing.path': 'x',
      'cta[9].label': 'x',
      price: 7,
      'bullets[': 'x',
    })
    expect(unresolved).toBe(4)
    expect(overlay).toEqual({ headline: { title: 'Hola' } })
  })

  it('counts a final index past the end of an array, and never grows the array with holes', () => {
    const { overlay, unresolved } = pathsToOverlay({ cta: ['one'] }, { 'cta[3]': 'four' })
    expect(unresolved).toBe(1)
    expect(overlay).toEqual({})
    const nested = pathsToOverlay({ cta: [{ label: 'a' }] }, { 'cta[1]': 'b', 'cta[0].label': 'A' })
    expect(nested.unresolved).toBe(1)
    expect(nested.overlay).toEqual({ cta: [{ label: 'A' }] })
  })

  it('never walks into or sets a prototype key', () => {
    const { overlay, unresolved } = pathsToOverlay(base, {
      '__proto__.polluted': 'x',
      'headline.constructor': 'x',
    })
    expect(unresolved).toBe(2)
    expect(overlay).toEqual({})
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})
