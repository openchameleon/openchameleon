import { murmur3_32, murmur3_32Ascii } from './hash.js'
import { N_BUCKETS } from './splits.js'

/** The only assignment algorithm version this library implements. */
export const ALGORITHM_VERSION = 2

/** The most UTF-8 bytes an id may hold. */
export const MAX_ID_BYTES = 256

/** Why an id was refused. */
export type InvalidIdReason =
  'NOT_A_STRING_OR_NUMBER' | 'UNSAFE_NUMBER' | 'EMPTY' | 'NOT_WELL_FORMED' | 'TOO_LONG'

/** The outcome of normalizing an id: the string to hash, or the reason it was refused. */
export type IdResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: InvalidIdReason }

const encoder = new TextEncoder()

/** True when every UTF-16 surrogate in the string is half of a correctly ordered pair. */
function isWellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      i += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false
    }
  }
  return true
}

/**
 * Turn whatever the caller passed as an id into the exact string that is hashed, or refuse it.
 *
 * A string is used exactly as given: no trimming, case folding or Unicode normalization. A safe
 * integer becomes its decimal digits. Anything else is refused, as is an empty string, a string
 * with a lone surrogate (it has no UTF-8 form) and one longer than {@link MAX_ID_BYTES} UTF-8 bytes.
 *
 * Refusal is a returned result and never a throw: the request path must not fail on a bad id.
 */
export function normalizeId(id: unknown): IdResult {
  let text: string
  if (typeof id === 'string') {
    text = id
  } else if (typeof id === 'number') {
    if (!Number.isSafeInteger(id)) return { ok: false, reason: 'UNSAFE_NUMBER' }
    text = String(id)
  } else {
    return { ok: false, reason: 'NOT_A_STRING_OR_NUMBER' }
  }
  if (text.length === 0) return { ok: false, reason: 'EMPTY' }
  // Every UTF-16 unit is at least one byte, so this many units need no scan to be too long.
  if (text.length > MAX_ID_BYTES) return { ok: false, reason: 'TOO_LONG' }
  if (!isWellFormed(text)) return { ok: false, reason: 'NOT_WELL_FORMED' }
  if (encoder.encode(text).length > MAX_ID_BYTES) return { ok: false, reason: 'TOO_LONG' }
  return { ok: true, id: text }
}

/** The largest seed: seeds are unsigned 32-bit whole numbers. */
export const MAX_SEED = 0xffffffff

/** How many values the hash can take. */
const HASH_VALUES = 2 ** 32

/** True for a whole number from 0 to {@link MAX_SEED}. -0 is not one. */
export function isSeed(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SEED &&
    !Object.is(value, -0)
  )
}

function assertSeed(seed: number): void {
  if (!isSeed(seed)) {
    throw new RangeError(`A seed must be a whole number from 0 to ${MAX_SEED}.`)
  }
}

/** A hash scaled into `[0, N_BUCKETS)`. The product is below 2^46, so doubles hold it exactly. */
function scaled(hash: number): number {
  return Math.floor((hash * N_BUCKETS) / HASH_VALUES)
}

/**
 * The bucket an id falls in for an experiment: MurmurHash3 x86 32-bit over the id's UTF-8 bytes,
 * seeded with the experiment's seed, scaled into `[0, N_BUCKETS)` as `floor(hash * N_BUCKETS / 2^32)`.
 * Pass an id that {@link normalizeId} accepted.
 *
 * Throws a `RangeError` for a bad seed. A seed is drawn by the library and checked when a document
 * is read, so a bad one here is a bug in the library, not a condition a caller handles.
 */
export function bucketFor(seed: number, id: string): number {
  assertSeed(seed)
  return scaled(murmur3_32(encoder.encode(id), seed))
}

/** A usable id as the string that was hashed, with its bucket, or the reason it was refused. */
export type Placement =
  | { readonly ok: true; readonly id: string; readonly bucket: number }
  | Extract<IdResult, { readonly ok: false }>

/**
 * {@link normalizeId} then {@link bucketFor}, so that a caller checks an id once.
 *
 * An ASCII string (or a safe integer's digits) of a usable length passes the id rule by itself,
 * and its character codes are its bytes: it is checked and hashed in one pass. Every other input
 * takes the two functions, which stay the one definition of the rule.
 */
export function placeId(seed: number, id: unknown): Placement {
  const text = Number.isSafeInteger(id) ? String(id) : id
  if (typeof text === 'string' && text.length > 0 && text.length <= MAX_ID_BYTES) {
    const hash = murmur3_32Ascii(text, seed)
    if (hash >= 0) {
      assertSeed(seed)
      return { ok: true, id: text, bucket: scaled(hash) }
    }
  }
  const normalized = normalizeId(id)
  if (!normalized.ok) return normalized
  return { ok: true, id: normalized.id, bucket: bucketFor(seed, normalized.id) }
}
