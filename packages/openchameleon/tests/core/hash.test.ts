import { describe, expect, it } from 'vitest'
import { murmur3_32 } from '@/core/hash.js'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

// Reference vectors, copied from the Python mmh3 package's own test suite (an independent port that
// checks itself against the C++ reference):
// https://raw.githubusercontent.com/hajimes/mmh3/master/tests/test_mmh3.py
// Each row is [input bytes, seed, expected unsigned digest].
const vectors: ReadonlyArray<readonly [string, Uint8Array, number, number]> = [
  ['empty, seed 0', new Uint8Array([]), 0, 0x00000000],
  ['empty, seed 1', new Uint8Array([]), 1, 0x514e28b7],
  ['empty, seed 0xffffffff', new Uint8Array([]), 0xffffffff, 0x81f16f39],
  ['1 byte 00', new Uint8Array([0x00]), 0, 0x514e28b7],
  ['1 byte 21', new Uint8Array([0x21]), 0, 0x72661cf4],
  ['2 bytes 00', new Uint8Array([0x00, 0x00]), 0, 0x30f4c306],
  ['2 bytes 21 43', new Uint8Array([0x21, 0x43]), 0, 0xa0f7b07a],
  ['3 bytes 00', new Uint8Array([0x00, 0x00, 0x00]), 0, 0x85f0b427],
  ['3 bytes 21 43 65', new Uint8Array([0x21, 0x43, 0x65]), 0, 0x7e4a8634],
  ['4 bytes 00', new Uint8Array([0x00, 0x00, 0x00, 0x00]), 0, 0x2362f9de],
  ['4 bytes ff', new Uint8Array([0xff, 0xff, 0xff, 0xff]), 0, 0x76293b50],
  ['4 bytes 21 43 65 87', new Uint8Array([0x21, 0x43, 0x65, 0x87]), 0, 0xf55b516b],
  [
    '4 bytes 21 43 65 87, seed 0x5082edee',
    new Uint8Array([0x21, 0x43, 0x65, 0x87]),
    0x5082edee,
    0x2362f9de,
  ],
  ['"a", seed 0x9747b28c', utf8('a'), 0x9747b28c, 0x7fa09ea6],
  ['"ab", seed 0x9747b28c', utf8('ab'), 0x9747b28c, 0x74875592],
  ['"abc", seed 0x9747b28c', utf8('abc'), 0x9747b28c, 0xc84a62dd],
  ['"aaa", seed 0x9747b28c', utf8('aaa'), 0x9747b28c, 0x283e0130],
  ['"aaaa", seed 0x9747b28c', utf8('aaaa'), 0x9747b28c, 0x5a97808a],
  ['"abcd", seed 0x9747b28c', utf8('abcd'), 0x9747b28c, 0xf0478627],
  ['"Hello, world!", seed 0x9747b28c', utf8('Hello, world!'), 0x9747b28c, 0x24884cba],
  ['multi-byte UTF-8 (16 bytes of pi)', utf8('ππππππππ'), 0x9747b28c, 0xd58063c1],
  ['256 x "a", seed 0x9747b28c', utf8('a'.repeat(256)), 0x9747b28c, 0x37405bdc],
  ['"abc", seed 0', utf8('abc'), 0, 0xb3dd93fa],
  [
    '56-byte string, seed 0',
    utf8('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    0,
    0xee925b90,
  ],
  [
    '"The quick brown fox...", seed 0x9747b28c',
    utf8('The quick brown fox jumps over the lazy dog'),
    0x9747b28c,
    0x2fa826cd,
  ],
]

describe('murmur3_32 reference vectors', () => {
  it.each(vectors)('%s', (_name, bytes, seed, expected) => {
    expect(murmur3_32(bytes, seed)).toBe(expected)
  })

  it('defaults to seed 0', () => {
    expect(murmur3_32(utf8('abc'))).toBe(0xb3dd93fa)
  })

  // SMHasher's verification test, whose published expected value for MurmurHash3_x86_32 is
  // 0xB0F57EE3 (https://raw.githubusercontent.com/aappleby/smhasher/master/src/main.cpp, the
  // Murmur3A row; the procedure is VerificationTest in
  // https://raw.githubusercontent.com/aappleby/smhasher/master/src/KeysetTest.cpp): hash the keys
  // {}, {0}, {0,1} ... {0..254} with seed 256 - length, write each digest as 4 little-endian bytes,
  // hash that 1024-byte array with seed 0, and read the first four bytes as a little-endian integer.
  it("matches SMHasher's verification value 0xB0F57EE3", () => {
    const key = new Uint8Array(256)
    const hashes = new Uint8Array(4 * 256)
    for (let i = 0; i < 256; i += 1) {
      key[i] = i
      new DataView(hashes.buffer).setUint32(i * 4, murmur3_32(key.subarray(0, i), 256 - i), true)
    }
    expect(murmur3_32(hashes, 0)).toBe(0xb0f57ee3)
  })
})
