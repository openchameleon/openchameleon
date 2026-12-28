import { describe, expect, it } from 'vitest'
import { ValidationError } from '@/core/errors.js'
import {
  assertValidName,
  canonicalLocale,
  isNonEmptyText,
  isTextWithoutControls,
  isValidName,
} from '@/core/names.js'

describe('the name grammar ^[a-z0-9][a-z0-9_-]{0,63}$', () => {
  it.each([
    'a',
    '0',
    'paywall-2026',
    'a_b-c',
    'x'.repeat(64),
    '123e4567-e89b-12d3-a456-426614174000',
  ])('accepts %s', (name) => {
    expect(isValidName(name)).toBe(true)
  })

  it.each([
    ['a path climb', '../x'],
    ['a slash', 'a/b'],
    ['upper case', 'Paywall'],
    ['65 characters', 'x'.repeat(65)],
    ['empty', ''],
    ['a NUL', 'a\u0000b'],
    ['a leading dash', '-a'],
    ['a leading underscore', '_a'],
    ['a dot', 'a.json'],
    ['a trailing newline', 'a\n'],
    ['a space', 'a b'],
    ['a non-ASCII letter', 'é'],
  ])('refuses %s', (_label, name) => {
    expect(isValidName(name)).toBe(false)
  })

  it('refuses anything that is not a string', () => {
    for (const value of [undefined, null, 1, {}, ['a']]) expect(isValidName(value)).toBe(false)
  })

  it('assertValidName throws INVALID_NAME without repeating the value', () => {
    expect(() => assertValidName('../secret-marker', 'experiment')).toThrow(ValidationError)
    try {
      assertValidName('../secret-marker', 'experiment')
    } catch (error) {
      expect((error as ValidationError).code).toBe('INVALID_NAME')
      expect((error as Error).message).not.toContain('secret-marker')
    }
    expect(() => assertValidName('ok', 'experiment')).not.toThrow()
  })
})

describe('text without control characters', () => {
  it.each([
    ['NUL', '\u0000'],
    ['TAB', '\t'],
    ['LF', '\n'],
    ['US', '\u001f'],
    ['DEL', '\u007f'],
    ['a C1 control', '\u0085'],
    ['the last C1 control', '\u009f'],
  ])('refuses %s', (_label, control) => {
    expect(isTextWithoutControls(`a${control}b`)).toBe(false)
  })

  it('accepts any other Unicode text, and the empty string where allowed', () => {
    expect(isTextWithoutControls('Paywall test, 2026 — clásico 😀  ')).toBe(true)
    expect(isTextWithoutControls('')).toBe(true)
    expect(isNonEmptyText('')).toBe(false)
    expect(isNonEmptyText('user')).toBe(true)
    expect(isTextWithoutControls(5)).toBe(false)
  })
})

describe('canonicalLocale', () => {
  it('returns the canonical tag for a well-formed tag', () => {
    expect(canonicalLocale('es-MX')).toBe('es-MX')
    expect(canonicalLocale('es-mx')).toBe('es-MX')
    expect(canonicalLocale('zh-Hant-TW')).toBe('zh-Hant-TW')
  })

  it('reads an underscore as a hyphen', () => {
    expect(canonicalLocale('es_MX')).toBe('es-MX')
    expect(canonicalLocale('en_us')).toBe('en-US')
    expect(canonicalLocale('zh_Hant_TW')).toBe('zh-Hant-TW')
  })

  it.each(['', 'es__MX', 'es_', '_es', 'en_US.UTF-8', 'e', 'es-', '123', 'es MX'])(
    'refuses the ill-formed tag %j',
    (tag) => {
      expect(canonicalLocale(tag)).toBeNull()
    },
  )

  it('refuses a non-string', () => {
    expect(canonicalLocale(undefined)).toBeNull()
    expect(canonicalLocale(['es'])).toBeNull()
  })
})

describe('a locale tag may have at most 35 characters', () => {
  const longest = 'abc-Latn-x-aaaaaaaa-bbbbbbbb-cccccc'

  it('reads one of 35 characters and refuses one of 36', () => {
    expect(longest).toHaveLength(35)
    expect(canonicalLocale(longest)).not.toBeNull()
    expect(canonicalLocale(`${longest}c`)).toBeNull()
  })
})
