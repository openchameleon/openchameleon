const C1 = 0xcc9e2d51
const C2 = 0x1b873593

/** MurmurHash3's mix of one 4-byte block, or of the 1 to 3 bytes left over. */
function scramble(block: number): number {
  const k = Math.imul(block, C1)
  return Math.imul((k << 15) | (k >>> 17), C2)
}

/** Fold one whole block into the running hash. */
function fold(h: number, block: number): number {
  const mixed = h ^ scramble(block)
  return (Math.imul((mixed << 13) | (mixed >>> 19), 5) + 0xe6546b64) | 0
}

/** The final avalanche, over the running hash and the input's length. */
function finalize(running: number, length: number): number {
  let h = running ^ length
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/**
 * MurmurHash3, x86 variant, 32-bit output, over a byte array.
 *
 * Synchronous and pure: the same bytes and seed always give the same digest, in every runtime. The
 * digest is returned as an unsigned 32-bit integer. The seed is always passed: the library hashes
 * each id with its experiment's seed.
 */
export function murmur3_32(bytes: Uint8Array, seed: number): number {
  const length = bytes.length
  const blockEnd = length - (length % 4)
  let h = seed >>> 0

  for (let i = 0; i < blockEnd; i += 4) {
    h = fold(
      h,
      (bytes[i] as number) |
        ((bytes[i + 1] as number) << 8) |
        ((bytes[i + 2] as number) << 16) |
        ((bytes[i + 3] as number) << 24),
    )
  }

  // The 1 to 3 bytes left over after the whole 4-byte blocks.
  const tail = length % 4
  if (tail > 0) {
    let k = 0
    if (tail === 3) k ^= (bytes[blockEnd + 2] as number) << 16
    if (tail >= 2) k ^= (bytes[blockEnd + 1] as number) << 8
    k ^= bytes[blockEnd] as number
    h ^= scramble(k)
  }

  return finalize(h, length)
}

/**
 * {@link murmur3_32} over the UTF-8 bytes of an ASCII string, read straight from its character
 * codes, which are those bytes: nothing is encoded or allocated. Returns -1, which is no digest,
 * for a string holding any other character: encode that one and use {@link murmur3_32}.
 */
export function murmur3_32Ascii(text: string, seed: number): number {
  const length = text.length
  const blockEnd = length - (length % 4)
  let h = seed >>> 0

  for (let i = 0; i < blockEnd; i += 4) {
    const a = text.charCodeAt(i)
    const b = text.charCodeAt(i + 1)
    const c = text.charCodeAt(i + 2)
    const d = text.charCodeAt(i + 3)
    if ((a | b | c | d) > 0x7f) return -1
    h = fold(h, a | (b << 8) | (c << 16) | (d << 24))
  }

  const tail = length % 4
  if (tail > 0) {
    let k = 0
    for (let i = length - 1; i >= blockEnd; i -= 1) {
      const code = text.charCodeAt(i)
      if (code > 0x7f) return -1
      k = (k << 8) | code
    }
    h ^= scramble(k)
  }

  return finalize(h, length)
}
