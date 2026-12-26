import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_ID_BYTES, MAX_SEED, bucketFor, placeId } from '@/core/bucket.js'
import { murmur3_32, murmur3_32Ascii } from '@/core/hash.js'

const encoder = new TextEncoder()
const runs = { numRuns: 3000 }
const seeds = fc.integer({ min: 0, max: MAX_SEED })

/** The id rule written out with no shortcut: what `placeId` has to agree with. */
function plain(seed: number, id: string) {
  if (id.length === 0) return { ok: false, reason: 'EMPTY' }
  if (id.length > MAX_ID_BYTES) return { ok: false, reason: 'TOO_LONG' }
  try {
    encodeURIComponent(id)
  } catch {
    return { ok: false, reason: 'NOT_WELL_FORMED' }
  }
  if (encoder.encode(id).length > MAX_ID_BYTES) return { ok: false, reason: 'TOO_LONG' }
  return { ok: true, id, bucket: bucketFor(seed, id) }
}

const ascii = fc.integer({ min: 0, max: 0x7f }).map((c) => String.fromCharCode(c))
const other = fc.integer({ min: 0x80, max: 0xffff }).map((c) => String.fromCharCode(c))
const ofUnits = (unit: fc.Arbitrary<string>) =>
  fc.string({ unit, minLength: 1, maxLength: 300, size: 'max' })

describe('the one-pass path for an ASCII id equals the plain path', () => {
  it.each([
    ['ASCII', ofUnits(ascii)],
    ['mostly ASCII', ofUnits(fc.oneof({ arbitrary: ascii, weight: 60 }, other))],
    ['not ASCII', ofUnits(fc.oneof(other, fc.constantFrom('é', '漢', '🦎')))],
  ])('for %s ids of 1 to 300 units under any seed', (_name, ids) => {
    fc.assert(
      fc.property(seeds, ids, (seed, id) => {
        expect(placeId(seed, id)).toEqual(plain(seed, id))
      }),
      runs,
    )
  })

  it('for every length, and so every remainder of 4, with one other character at each place', () => {
    for (let length = 1; length <= MAX_ID_BYTES + 4; length += 1) {
      const text = 'a1-Z~\u007f\u0000'.repeat(40).slice(0, length)
      expect(placeId(17, text)).toEqual(plain(17, text))
      for (const at of [0, length >> 1, length - 4, length - 3, length - 2, length - 1]) {
        if (at < 0) continue
        for (const c of ['\u0080', '\ud800']) {
          const mixed = text.slice(0, at) + c + text.slice(at + 1)
          expect(murmur3_32Ascii(mixed, 17)).toBe(-1)
          expect(placeId(17, mixed)).toEqual(plain(17, mixed))
        }
      }
    }
  })

  it('takes a block made only of the first character past ASCII for what it is', () => {
    const id = '\u0080'.repeat(4)
    expect(murmur3_32Ascii(id, 17)).toBe(-1)
    expect(placeId(17, id)).toEqual(plain(17, id))
  })

  it('gives the digest of the bytes', () => {
    fc.assert(
      fc.property(seeds, ofUnits(ascii), (seed, id) => {
        expect(murmur3_32Ascii(id, seed)).toBe(murmur3_32(encoder.encode(id), seed))
      }),
      runs,
    )
  })

  it('places a safe integer as its digits and refuses what is not an id', () => {
    fc.assert(
      fc.property(seeds, fc.maxSafeInteger(), (seed, id) => {
        expect(placeId(seed, id)).toEqual(plain(seed, String(id)))
      }),
    )
    expect(placeId(17, -0)).toEqual(plain(17, '0'))
    expect(placeId(17, 1.5)).toEqual({ ok: false, reason: 'UNSAFE_NUMBER' })
    expect(placeId(17, null)).toEqual({ ok: false, reason: 'NOT_A_STRING_OR_NUMBER' })
  })

  it('refuses a bad seed for a usable id only', () => {
    expect(() => placeId(-1, 'a')).toThrow(RangeError)
    expect(() => placeId(-1, 'é')).toThrow(RangeError)
    expect(placeId(-1, '')).toEqual({ ok: false, reason: 'EMPTY' })
  })
})
