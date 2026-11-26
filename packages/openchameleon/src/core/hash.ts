/**
 * MurmurHash3, x86 variant, 32-bit output, over a byte array.
 *
 * Synchronous and pure: the same bytes and seed always give the same digest, in every runtime. The
 * digest is returned as an unsigned 32-bit integer. The library always passes seed 0; the parameter
 * exists so the published reference vectors, which use other seeds, can be checked.
 */
export function murmur3_32(bytes: Uint8Array, seed = 0): number {
  const c1 = 0xcc9e2d51
  const c2 = 0x1b873593
  const length = bytes.length
  const blockEnd = length - (length % 4)
  let h = seed >>> 0

  for (let i = 0; i < blockEnd; i += 4) {
    let k =
      (bytes[i] as number) |
      ((bytes[i + 1] as number) << 8) |
      ((bytes[i + 2] as number) << 16) |
      ((bytes[i + 3] as number) << 24)
    k = Math.imul(k, c1)
    k = (k << 15) | (k >>> 17)
    k = Math.imul(k, c2)
    h ^= k
    h = (h << 13) | (h >>> 19)
    h = (Math.imul(h, 5) + 0xe6546b64) | 0
  }

  // The 1 to 3 bytes left over after the whole 4-byte blocks.
  const tail = length % 4
  if (tail > 0) {
    let k = 0
    if (tail === 3) k ^= (bytes[blockEnd + 2] as number) << 16
    if (tail >= 2) k ^= (bytes[blockEnd + 1] as number) << 8
    k ^= bytes[blockEnd] as number
    k = Math.imul(k, c1)
    k = (k << 15) | (k >>> 17)
    k = Math.imul(k, c2)
    h ^= k
  }

  h ^= length
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}
