import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { exposureKey, exposureKeyPrefix } from '@/core/exposure-key.js'

function check(instance: string, experiment: string, variation: string, unitId: string): void {
  const prefix = exposureKeyPrefix(instance, experiment, variation)
  expect(exposureKey(prefix, unitId)).toBe(
    JSON.stringify([instance, experiment, variation, unitId]),
  )
}

describe('the exposure key is the JSON text of its four parts', () => {
  it('for an id holding any one UTF-16 unit, lone surrogates and separators included', () => {
    const prefix = exposureKeyPrefix('paywall', 'exp', 'control')
    const differs: number[] = []
    for (let code = 0; code <= 0xffff; code += 1) {
      const id = `a${String.fromCharCode(code)}b`
      if (exposureKey(prefix, id) !== JSON.stringify(['paywall', 'exp', 'control', id])) {
        differs.push(code)
      }
    }
    expect(differs).toEqual([])
  })

  it('for names and ids of any units', () => {
    const special = fc.constantFrom('"', '\\', '\n', '\u0000', '\u2028', '\u2029', '\ud800', '🦎')
    const text = fc.string({ unit: fc.oneof(special, fc.string({ unit: 'binary' })) })
    fc.assert(fc.property(text, text, text, text, check), { numRuns: 2000 })
  })
})
