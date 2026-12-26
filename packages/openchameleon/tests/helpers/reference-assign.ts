/**
 * The assignment rule as guide/assignment.md states it, for tests to compare the library with. It
 * shares no code with the library's `placeId`: the id rule and the hash are written here.
 */

const encoder = new TextEncoder()
// ignoreBOM keeps a leading byte-order mark, which is part of the id.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

export type ReferenceResult =
  'invalid' | { readonly digest: number; readonly bucket: number; readonly variation: string }

/** The bytes to hash, or `null` for an id the rule refuses. */
function idBytes(id: unknown): Uint8Array | null {
  const text = Number.isSafeInteger(id) ? String(id) : id
  if (typeof text !== 'string') return null
  const bytes = encoder.encode(text)
  // A lone surrogate has no UTF-8 form, so it does not survive the round trip.
  if (bytes.length < 1 || bytes.length > 256 || decoder.decode(bytes) !== text) return null
  return bytes
}

const rotl = (x: number, r: number): number => (x << r) | (x >>> (32 - r))
const mixed = (k: number): number => Math.imul(rotl(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593)

/** MurmurHash3 x86 32-bit, as an unsigned number. */
function murmur(bytes: Uint8Array, seed: number): number {
  let h = seed | 0
  for (let i = 0; i < bytes.length; i += 4) {
    const chunk = bytes.subarray(i, i + 4)
    h ^= mixed(chunk.reduce((k, byte, j) => k | (byte << (8 * j)), 0))
    if (chunk.length === 4) h = (Math.imul(rotl(h, 13), 5) + 0xe6546b64) | 0
  }
  h ^= bytes.length
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

export function referenceAssign(
  id: unknown,
  seed: number,
  arms: readonly string[],
  counts: readonly number[],
): ReferenceResult {
  const bytes = idBytes(id)
  if (bytes === null) return 'invalid'
  const digest = murmur(bytes, seed)
  const bucket = Math.floor((digest * 10_000) / 2 ** 32)
  let end = 0
  const variation = arms.find((_, i) => bucket < (end += counts[i] as number))
  return { digest, bucket, variation: variation ?? 'unassigned' }
}
