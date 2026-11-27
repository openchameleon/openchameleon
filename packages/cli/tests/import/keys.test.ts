import { describe, expect, it } from 'vitest'
import { isValidName } from 'openchameleon/adapter-kit'
import { toKey, uniqueKey } from '@/import/keys.js'

describe('making a key from free text', () => {
  it.each([
    ['Paywall Test (2020)', 'paywall-test-2020'],
    ['Big Button', 'big-button'],
    ['Café Ünïcode', 'cafe-unicode'],
    ['already_a-key', 'already_a-key'],
    ['  --Leading and trailing--  ', 'leading-and-trailing'],
    ['1587', '1587'],
    ['a/b.c', 'a-b-c'],
  ])('turns %j into %j', (text, key) => {
    expect(toKey(text)).toBe(key)
  })

  it('gives x to text with nothing a key can hold', () => {
    expect(toKey('日本語')).toBe('x')
    expect(toKey('')).toBe('x')
    expect(toKey('---')).toBe('x')
  })

  it('cuts to 64 characters and leaves no trailing hyphen', () => {
    const key = toKey(`${'a'.repeat(63)} b`)
    expect(key).toBe('a'.repeat(63))
    expect(toKey('a'.repeat(100))).toHaveLength(64)
  })

  it("always satisfies the library's own name rule", () => {
    const samples = [
      'Paywall Test (2020)',
      '_underscore first',
      'UPPER',
      'tab\tand\nnewline',
      '😀 emoji',
      'a'.repeat(200),
      '-',
      '9 lives',
      'ß straße',
      '\u0000\u001f',
    ]
    for (const text of samples) expect(isValidName(toKey(text)), JSON.stringify(text)).toBe(true)
  })
})

describe('making keys unique', () => {
  it('keeps the plain key for the first name and suffixes later ones in the order they ask', () => {
    const taken = new Set<string>()
    expect(uniqueKey('Big Test', taken).key).toBe('big-test')
    expect(uniqueKey('big test', taken)).toMatchObject({ key: 'big-test-2', suffixed: true })
    expect(uniqueKey('BIG-TEST', taken).key).toBe('big-test-3')
    expect(uniqueKey('big-test-2', taken).key).toBe('big-test-2-2')
  })

  it('says when a key is the text itself and when it is not', () => {
    const taken = new Set<string>()
    expect(uniqueKey('plain', taken)).toMatchObject({ key: 'plain', renamed: false })
    expect(uniqueKey('Plain Two', taken)).toMatchObject({ key: 'plain-two', renamed: true })
  })

  it('never pushes a suffixed key past 64 characters', () => {
    const taken = new Set<string>()
    const long = 'a'.repeat(64)
    expect(uniqueKey(long, taken).key).toBe(long)
    const second = uniqueKey(long, taken).key
    expect(second).toHaveLength(64)
    expect(second.endsWith('-2')).toBe(true)
    expect(isValidName(second)).toBe(true)
  })

  it('gives the same keys for the same names asked in the same order', () => {
    const names = ['A b', 'a-b', 'A B', 'x y', 'X-Y']
    const run = () => {
      const taken = new Set<string>()
      return names.map((name) => uniqueKey(name, taken).key)
    }
    expect(run()).toEqual(run())
    expect(run()).toEqual(['a-b', 'a-b-2', 'a-b-3', 'x-y', 'x-y-2'])
  })
})
