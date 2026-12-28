import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_ID_BYTES, MAX_SEED, bucketFor, normalizeId } from '@/core/bucket.js'
import { murmur3_32 } from '@/core/hash.js'
import { N_BUCKETS } from '@/core/splits.js'

const SEED = 17
const TOP_SEED = 3551283564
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

const seedArb = fc.integer({ min: 0, max: MAX_SEED })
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

describe('bucketFor', () => {
  it('is the hash of the id, seeded, scaled into 10,000: floor(hash * 10000 / 2^32)', () => {
    const hash = murmur3_32(new TextEncoder().encode('user-42'), SEED)
    expect(bucketFor(SEED, 'user-42')).toBe(Number((BigInt(hash) * 10_000n) >> 32n))
  })

  it.each([
    ['7c9e6679-7425-40de-944b-e07fc1f90ae7', 17, 692517310, 1612],
    ['7c9e6679-7425-40de-944b-e07fc1f90ae7', 2903771455, 1528890027, 3559],
    ['alice', 17, 3475542790, 8092],
    ['alice', 2903771455, 1131351749, 2634],
    ['user-6565', 17, 2147872130, 5000],
    // Scaled by 2^32 - 1 this one would land in 7735.
    ['user-1728012', 17, 3322157203, 7734],
  ])('gives the known answer for %j under seed %d', (id, seed, hash, bucket) => {
    expect(murmur3_32(new TextEncoder().encode(id), seed)).toBe(hash)
    expect(bucketFor(seed, id)).toBe(bucket)
  })

  it('puts the largest digest in the last bucket', () => {
    // MurmurHash3 can be run backwards for a four-byte id: this seed gives 'abcd' the digest 2^32 - 1.
    expect(murmur3_32(new TextEncoder().encode('abcd'), TOP_SEED)).toBe(0xffffffff)
    expect(bucketFor(TOP_SEED, 'abcd')).toBe(N_BUCKETS - 1)
  })

  it.each([0, 1, 2 ** 31, MAX_SEED])('accepts the seed %d', (seed) => {
    expect(() => bucketFor(seed, 'x')).not.toThrow()
  })

  it.each([undefined, -1, -0, 1.5, MAX_SEED + 1, NaN, Infinity, '17'])(
    'throws a RangeError for the bad seed %s',
    (seed) => {
      expect(() => bucketFor(seed as number, 'x')).toThrow(RangeError)
    },
  )

  it('gives the same bucket for 123 and "123"', () => {
    const result = normalizeId(123)
    expect(result.ok && bucketFor(SEED, result.id)).toBe(bucketFor(SEED, '123'))
  })
})

describe('properties', () => {
  it('reproduces the worked example in the core README', () => {
    expect(bucketFor(17, 'alice')).toBe(8092)
    expect(bucketFor(2903771455, 'alice')).toBe(2634)
  })

  it('guards purity: the same seed and id give the same bucket every time', () => {
    fc.assert(
      fc.property(seedArb, wellFormedId, (seed, id) => bucketFor(seed, id) === bucketFor(seed, id)),
      FC,
    )
  })

  it('the bucket is an integer in [0, 10000)', () => {
    fc.assert(
      fc.property(seedArb, wellFormedId, (seed, id) => {
        const b = bucketFor(seed, id)
        return Number.isInteger(b) && b >= 0 && b < N_BUCKETS
      }),
      FC,
    )
  })

  it('a safe integer and its decimal string give the same bucket', () => {
    fc.assert(
      fc.property(
        seedArb,
        fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
        (seed, n) => {
          const fromNumber = normalizeId(n)
          const fromString = normalizeId(String(n))
          return (
            fromNumber.ok &&
            fromString.ok &&
            bucketFor(seed, fromNumber.id) === bucketFor(seed, fromString.id)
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

  it('never alters a string id: its bucket is that of the bytes exactly as given', () => {
    fc.assert(
      fc.property(seedArb, fc.oneof(wellFormedId, anyCharId), (seed, id) => {
        const hash = BigInt(murmur3_32(new TextEncoder().encode(id), seed))
        const r = normalizeId(id)
        return (
          r.ok && r.id === id && bucketFor(seed, r.id) === Number((hash * BigInt(N_BUCKETS)) >> 32n)
        )
      }),
      FC,
    )
  })
})
