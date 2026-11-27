import { describe, expect, it } from 'vitest'
import { configVersion } from '@/storage/config-version.js'

describe('configVersion', () => {
  it("is the SHA-256 of the bytes in lowercase hex (NIST FIPS 180-2 test vector for 'abc')", () => {
    expect(configVersion(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('is the SHA-256 of the empty input for no bytes', () => {
    expect(configVersion(new Uint8Array())).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('changes when one byte changes', () => {
    expect(configVersion(new Uint8Array([1]))).not.toBe(configVersion(new Uint8Array([2])))
  })
})
