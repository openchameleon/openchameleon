import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_ID_BYTES, assignmentKey, bucketFor, normalizeId } from '@/core/bucket.js'
import { murmur3_32 } from '@/core/hash.js'
import { N_BUCKETS } from '@/core/splits.js'

const SALT = '0123456789abcdef0123456789abcdef'
const utf8Length = (text: string): number => new TextEncoder().encode(text).length

// Independent of the library's own scan: encodeURIComponent throws on a lone surrogate.
const wellFormed = (text: string): boolean => {
  try {
    encodeURIComponent(text)
    return true
  } catch {
    return false
  }
}

// One fixed seed so every run, and every machine, explores the same cases.
const FC = { seed: 20261125, numRuns: 300 }

const saltArb = fc.stringMatching(/^[0-9a-f]{32}$/)
// Any code unit, including lone surrogates, so the strings below are not all well-formed.
const anyUnitsString = fc
  .array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 40 })
  .map((units) => String.fromCharCode(...units))
const wellFormedId = fc
  .string({ unit: 'binary', minLength: 1, maxLength: 60 })
  .filter((s) => utf8Length(s) <= MAX_ID_BYTES)
// Whole graphemes, so 3- and 4-byte UTF-8 characters (CJK, emoji) reach the key properties too.
const anyCharId = fc
  .string({ unit: 'grapheme', minLength: 1, maxLength: 20 })
  .filter((s) => utf8Length(s) <= MAX_ID_BYTES)

describe('normalizeId', () => {
  it('uses a string exactly as given', () => {
    for (const id of [' padded ', 'MiXeD', 'é', 'é', 'a:b:c', '0']) {
      expect(normalizeId(id)).toEqual({ ok: true, id })
    }
  })

  it('turns a safe integer into its decimal digits', () => {
    expect(normalizeId(123)).toEqual({ ok: true, id: '123' })
    expect(normalizeId(0)).toEqual({ ok: true, id: '0' })
    expect(normalizeId(-7)).toEqual({ ok: true, id: '-7' })
    // -0 is a safe integer and String(-0) is "0", so it shares 0's bucket.
    expect(normalizeId(-0)).toEqual({ ok: true, id: '0' })
    expect(normalizeId(Number.MAX_SAFE_INTEGER)).toEqual({ ok: true, id: '9007199254740991' })
  })

  it('refuses every other number', () => {
    for (const n of [1.5, NaN, Infinity, -Infinity, 2 ** 53, Number.MAX_SAFE_INTEGER + 1]) {
      expect(normalizeId(n)).toEqual({ ok: false, reason: 'UNSAFE_NUMBER' })
    }
  })

  it('refuses every other type', () => {
    for (const v of [undefined, null, true, 12n, {}, [], Symbol('x'), () => 1]) {
      expect(normalizeId(v)).toEqual({ ok: false, reason: 'NOT_A_STRING_OR_NUMBER' })
    }
  })

  it('refuses an empty string', () => {
    expect(normalizeId('')).toEqual({ ok: false, reason: 'EMPTY' })
  })

  it('refuses a lone surrogate, high or low, anywhere', () => {
    for (const id of ['\ud800', '\udc00', 'a\ud800', '\udc00a', '\ud800\ud800', '\udc00\ud800']) {
      expect(normalizeId(id)).toEqual({ ok: false, reason: 'NOT_WELL_FORMED' })
    }
  })

  it('accepts a correctly paired surrogate (an emoji)', () => {
    expect(normalizeId('\u{1f600}')).toEqual({ ok: true, id: '\u{1f600}' })
  })

  it('accepts exactly 256 UTF-8 bytes and refuses 257', () => {
    expect(normalizeId('a'.repeat(256)).ok).toBe(true)
    expect(normalizeId('a'.repeat(257))).toEqual({ ok: false, reason: 'TOO_LONG' })
    // 128 two-byte characters is 256 bytes; one more is 258.
    expect(normalizeId('é'.repeat(128)).ok).toBe(true)
    expect(normalizeId('é'.repeat(129))).toEqual({ ok: false, reason: 'TOO_LONG' })
  })
})

describe('assignmentKey', () => {
  it('is the salt, a colon, then the id byte for byte', () => {
    expect(assignmentKey(SALT, 'user:1')).toBe(`${SALT}:user:1`)
  })

  it.each(['', 'abc', SALT.toUpperCase(), SALT + '0', SALT.slice(1), 'g'.repeat(32), `${SALT}\n`])(
    'throws a RangeError for the bad salt %j',
    (salt) => {
      expect(() => assignmentKey(salt, 'x')).toThrow(RangeError)
    },
  )
})

describe('bucketFor', () => {
  it('is the hash of the key mod 10,000', () => {
    const key = new TextEncoder().encode(`${SALT}:user-42`)
    expect(bucketFor(SALT, 'user-42')).toBe(murmur3_32(key, 0) % 10_000)
  })

  it('reads the digest as unsigned (a digest of 2^31 or more stays positive)', () => {
    // Searching a few ids finds one whose digest has the top bit set; its bucket must be in range.
    let seen = false
    for (let i = 0; i < 200 && !seen; i += 1) {
      const digest = murmur3_32(new TextEncoder().encode(`${SALT}:${i}`), 0)
      if (digest >= 2 ** 31) {
        seen = true
        expect(bucketFor(SALT, String(i))).toBe(digest % 10_000)
      }
    }
    expect(seen).toBe(true)
  })

  it('gives the same bucket for 123 and "123"', () => {
    const result = normalizeId(123)
    expect(result.ok && bucketFor(SALT, result.id)).toBe(bucketFor(SALT, '123'))
  })
})

describe('properties', () => {
  it('reproduces the worked example in the core README', () => {
    const salt = '0123456789abcdef0123456789abcdef'
    expect(bucketFor(salt, 'user-42')).toBe(3694)
    expect(bucketFor(salt, '123')).toBe(634)
  })

  it('guards purity: the same salt and id give the same bucket every time', () => {
    fc.assert(
      fc.property(saltArb, wellFormedId, (salt, id) => bucketFor(salt, id) === bucketFor(salt, id)),
      FC,
    )
  })

  it('the bucket is an integer in [0, 10000)', () => {
    fc.assert(
      fc.property(saltArb, wellFormedId, (salt, id) => {
        const b = bucketFor(salt, id)
        return Number.isInteger(b) && b >= 0 && b < N_BUCKETS
      }),
      FC,
    )
  })

  it('a safe integer and its decimal string give the same bucket', () => {
    fc.assert(
      fc.property(
        saltArb,
        fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
        (salt, n) => {
          const fromNumber = normalizeId(n)
          const fromString = normalizeId(String(n))
          return (
            fromNumber.ok &&
            fromString.ok &&
            bucketFor(salt, fromNumber.id) === bucketFor(salt, fromString.id)
          )
        },
      ),
      FC,
    )
  })

  it('refuses any number that is not a safe integer', () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: false }).filter((n) => !Number.isSafeInteger(n)),
        (n) => {
          const r = normalizeId(n)
          return !r.ok && r.reason === 'UNSAFE_NUMBER'
        },
      ),
      FC,
    )
  })

  it('refuses any string holding a lone surrogate', () => {
    const lone = fc.oneof(
      fc.integer({ min: 0xd800, max: 0xdbff }).map((u) => String.fromCharCode(u)),
      fc.integer({ min: 0xdc00, max: 0xdfff }).map((u) => String.fromCharCode(u)),
    )
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), lone, fc.string({ maxLength: 20 }), (a, l, b) => {
        // A lone high surrogate directly before a low one would pair up, so keep the pieces apart.
        const id = `${a}x${l}x${b}`
        const r = normalizeId(id)
        return !r.ok && r.reason === 'NOT_WELL_FORMED'
      }),
      FC,
    )
  })

  it('agrees with an independent check (encodeURIComponent throws on a lone surrogate) on arbitrary code units', () => {
    fc.assert(
      fc.property(anyUnitsString, (s) => {
        const r = normalizeId(s)
        if (s.length === 0) return !r.ok && r.reason === 'EMPTY'
        if (!wellFormed(s)) return !r.ok && r.reason === 'NOT_WELL_FORMED'
        return r.ok || r.reason === 'TOO_LONG'
      }),
      FC,
    )
  })

  it('refuses any id over 256 UTF-8 bytes', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: 'binary', minLength: MAX_ID_BYTES + 1, maxLength: 400 }),
        (id) => {
          const r = normalizeId(id)
          return !r.ok && r.reason === 'TOO_LONG'
        },
      ),
      FC,
    )
  })

  it('never alters a string id: the key holds it byte for byte', () => {
    fc.assert(
      fc.property(saltArb, fc.oneof(wellFormedId, anyCharId), (salt, id) => {
        const r = normalizeId(id)
        if (!r.ok || r.id !== id) return false
        const keyBytes = new TextEncoder().encode(assignmentKey(salt, r.id))
        const idBytes = new TextEncoder().encode(id)
        const tail = keyBytes.subarray(33)
        return (
          keyBytes[32] === 0x3a &&
          tail.length === idBytes.length &&
          tail.every((b, i) => b === idBytes[i])
        )
      }),
      FC,
    )
  })
})
