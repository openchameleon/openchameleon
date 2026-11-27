import { describe, expect, it } from 'vitest'
import { columns, jsonText, safe } from '@/text.js'

describe('printing text from a document', () => {
  it('replaces every control character with ?', () => {
    expect(safe('a\u001b[31mred\u0007\nb\u009fc\u007f')).toBe('a?[31mred??b?c?')
  })

  it('replaces line separators and bidirectional controls, which the library lets through', () => {
    expect(safe('a\u2028b\u2029c\u202ed\u2066e\u200ff')).toBe('a?b?c?d?e?f')
  })

  it('replaces the invisible characters: zero-width, byte order mark and tag characters', () => {
    expect(safe('a\u200bb\u200cc\u200dd\ufeffe\u{e0041}\u{e007f}f')).toBe('a?b?c?d?e??f')
  })

  it('replaces other format characters (a word joiner, a soft hyphen) and variation selectors', () => {
    expect(safe('a\u2060b\u00adc\u{1d173}d')).toBe('a?b?c?d')
    expect(safe('a\ufe0fb\ufe00c\u{e0100}d\u{e01ef}e')).toBe('a?b?c?d?e')
  })

  it('replaces the Mongolian free variation selectors too', () => {
    expect(safe('a\u180bb\u180cc\u180dd\u180fe')).toBe('a?b?c?d?e')
  })

  it('leaves ordinary text, accents, CJK and emoji without selectors alone', () => {
    expect(safe('日本語 café 🎉')).toBe('日本語 café 🎉')
    expect(safe('Paywall — prueba clásica 🎉')).toBe('Paywall — prueba clásica 🎉')
  })
})

/** Every character `safe` replaces, one of each kind. */
const UNSAFE_SAMPLE = [
  '\u0000',
  '\u001b',
  '\u007f',
  '\u0085',
  '\u009b',
  '\u009f',
  '\u061c',
  '\u200b',
  '\u200c',
  '\u200d',
  '\u200e',
  '\u200f',
  '\u2028',
  '\u2029',
  '\u202a',
  '\u202e',
  '\u2066',
  '\u2069',
  '\ufeff',
  '\u{e0000}',
  '\u{e0041}',
  '\u{e007f}',
  '\u00ad',
  '\u2060',
  '\u{1d173}',
  '\ufe00',
  '\ufe0f',
  '\u{e0100}',
  '\u{e01ef}',
  '\u180b',
  '\u180f',
]

describe('the JSON the CLI prints', () => {
  it('parses back to the same value and holds no raw character that safe() replaces', () => {
    const value = {
      [`key${UNSAFE_SAMPLE.join('')}`]: UNSAFE_SAMPLE.join(''),
      list: UNSAFE_SAMPLE.map((ch) => `a${ch}b`),
      nested: { text: 'tab\there\nline "quoted" back\\slash' },
    }
    const text = jsonText(value)
    expect(JSON.parse(text)).toEqual(value)
    for (const ch of UNSAFE_SAMPLE) {
      expect(text).not.toContain(ch)
    }
  })

  it('writes each unsafe character as a \\uXXXX escape, an astral one as two', () => {
    expect(jsonText('a\u009bb\u202ec\u{e0041}')).toBe('"a\\u009bb\\u202ec\\udb40\\udc41"')
  })

  it('escapes a bidi override, a word joiner and a variation selector, and parses back', () => {
    const value = 'a\u202eb\u2060c\ufe0fd\u{e0100}e'
    const text = jsonText(value)
    expect(text).toBe('"a\\u202eb\\u2060c\\ufe0fd\\udb40\\udd00e"')
    expect(JSON.parse(text)).toBe(value)
  })

  it('leaves CJK and emoji without selectors as they are', () => {
    expect(jsonText('日本語 café 🎉')).toBe('"日本語 café 🎉"')
  })

  it('keeps the indentation and leaves ordinary text, accents, emoji and escaped text alone', () => {
    const value = { a: ['Paywall — prueba clásica 🎉', 'literal \\u009b text'] }
    expect(jsonText(value)).toBe(JSON.stringify(value, null, 2))
    expect(jsonText(value)).toContain('\n  "a": [\n    ')
  })
})

describe('columns', () => {
  it('pads every column but the last to its widest cell', () => {
    expect(
      columns([
        ['a', 'bb', 'c'],
        ['dddd', 'e', 'f'],
      ]),
    ).toEqual(['a     bb  c', 'dddd  e   f'])
  })

  it('does not leave trailing spaces on a short row', () => {
    expect(columns([['a', 'b', 'c'], ['d']])).toEqual(['a  b  c', 'd'])
  })
})
