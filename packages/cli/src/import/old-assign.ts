/**
 * How `aws-chameleon` 2.0.4 put an id in an arm, written apart from the new library so that a check
 * against it does not share its code: MurmurHash3 x86 32-bit over the id's UTF-8 bytes from the
 * instance's seed, `floor(hash / 2^32 * 10000)`, and the first arm whose inclusive running bound
 * holds that position. This is the old code's own floating-point arithmetic, kept in its order.
 */
const POSITIONS = 10000

const rotate = (value: number, by: number): number => (value << by) | (value >>> (32 - by))

const mix = (block: number): number =>
  Math.imul(rotate(Math.imul(block, 0xcc9e2d51), 15), 0x1b873593)

/** MurmurHash3 x86 32-bit, as an unsigned number. */
export function murmur3(data: Uint8Array, seed: number): number {
  let hash = seed | 0
  const whole = data.length - (data.length % 4)
  for (let i = 0; i < whole; i += 4) {
    const block =
      (data[i] as number) |
      ((data[i + 1] as number) << 8) |
      ((data[i + 2] as number) << 16) |
      ((data[i + 3] as number) << 24)
    hash = (Math.imul(rotate(hash ^ mix(block), 13), 5) + 0xe6546b64) | 0
  }
  let tail = 0
  for (let i = data.length - 1; i >= whole; i -= 1) tail = (tail << 8) | (data[i] as number)
  if (data.length > whole) hash ^= mix(tail)
  hash ^= data.length
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return (hash ^ (hash >>> 16)) >>> 0
}

const encoder = new TextEncoder()

/** Where the old library placed an id, from 0 to 9,999. */
export function oldPosition(id: string, seed: number): number {
  return Math.floor((murmur3(encoder.encode(id), seed) / 2 ** 32) * POSITIONS)
}

/**
 * The index (control first) of the arm the old library gave a text id, or `null` when it gave none.
 * `splits` is the stored table as it was: it is ignored for an equal split when its first entry is
 * falsy or its length is not the number of arms.
 */
export function oldArmIndex(
  id: string,
  arms: number,
  splits: readonly unknown[],
  seed: number,
): number | null {
  const position = oldPosition(id, seed)
  if (splits[0] && splits.length === arms) {
    let bound = 0
    for (let i = 0; i < arms; i += 1) {
      bound += POSITIONS * ((splits[i] as number) * 0.01)
      if (position <= bound) return i
    }
  } else {
    const size = POSITIONS / arms
    for (let i = 0; i < arms; i += 1) if (position <= size * (i + 1)) return i
  }
  return null
}
