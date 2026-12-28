import { describe, expect, it } from 'vitest'
import { murmur3, oldArmIndex, oldPosition } from '@/import/old-assign.js'

const bytes = (text: string) => new TextEncoder().encode(text)

describe('the old arithmetic', () => {
  it('hashes with MurmurHash3 x86 32-bit: the public test values', () => {
    expect(murmur3(bytes(''), 0)).toBe(0)
    expect(murmur3(bytes(''), 1)).toBe(0x514e28b7)
    expect(murmur3(bytes('test'), 0)).toBe(0xba6bd213)
    expect(murmur3(bytes('Hello, world!'), 0)).toBe(0xc0363e43)
  })

  it('places an id at floor(hash / 2^32 * 10000)', () => {
    expect(oldPosition('user-6565', 17)).toBe(5000)
  })

  it('takes the first arm whose inclusive bound holds the position', () => {
    // Position 5000 belongs to the first of two halves, because the bound is inclusive.
    expect(oldArmIndex('user-6565', 2, [50, 50], 17)).toBe(0)
    expect(oldArmIndex('user-6565', 2, [], 17)).toBe(0)
  })

  it('runs an equal split for a table that starts with 0 or has another length', () => {
    expect(oldArmIndex('user-6565', 2, [0, 100], 17)).toBe(0)
    expect(oldArmIndex('user-6565', 2, [100], 17)).toBe(0)
  })

  it('has no arm past the last bound', () => {
    expect(oldArmIndex('user-6565', 2, [10, 10], 17)).toBeNull()
  })
})
