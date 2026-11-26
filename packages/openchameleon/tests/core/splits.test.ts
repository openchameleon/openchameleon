import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  N_BUCKETS,
  assertValidCounts,
  assertValidSplitTable,
  countsToRanges,
  percentagesToCounts,
  resolveVariation,
} from '@/core/splits.js'
import { ChameleonError, InvalidSplitTableError, ValidationError } from '@/core/errors.js'
import type { SplitTable } from '@/core/types.js'

const evenSplit: SplitTable = [
  { variation: 'control', start: 0, end: 5000 },
  { variation: 'treatment', start: 5000, end: N_BUCKETS },
]

describe('resolveVariation', () => {
  it('treats ranges as half-open, so adjacent ranges never both claim a bucket', () => {
    expect(resolveVariation(evenSplit, 4999)).toBe('control')
    expect(resolveVariation(evenSplit, 5000)).toBe('treatment')
  })

  it('covers the whole bucket space when the table does', () => {
    expect(resolveVariation(evenSplit, 0)).toBe('control')
    expect(resolveVariation(evenSplit, N_BUCKETS - 1)).toBe('treatment')
  })

  it('returns the first matching range in declared order', () => {
    const table: SplitTable = [
      { variation: 'first', start: 0, end: 100 },
      { variation: 'second', start: 100, end: 200 },
    ]
    expect(resolveVariation(table, 50)).toBe('first')
    expect(resolveVariation(table, 150)).toBe('second')
  })

  // Invariant I6: unassigned is a real outcome, never silently coerced to control.
  it('returns null — not control — for a bucket no range covers', () => {
    const partial: SplitTable = [{ variation: 'control', start: 0, end: 1000 }]
    expect(resolveVariation(partial, 5000)).toBeNull()
  })
})

describe('assertValidSplitTable', () => {
  it('accepts a well-formed table, and one with a deliberate gap', () => {
    expect(() => assertValidSplitTable(evenSplit)).not.toThrow()
    expect(() =>
      assertValidSplitTable([
        { variation: 'control', start: 0, end: 100 },
        { variation: 'treatment', start: 500, end: 600 },
      ]),
    ).not.toThrow()
  })

  it('rejects overlapping ranges', () => {
    expect(() =>
      assertValidSplitTable([
        { variation: 'control', start: 0, end: 600 },
        { variation: 'treatment', start: 500, end: 1000 },
      ]),
    ).toThrow(InvalidSplitTableError)
  })

  it('accepts ranges that touch when they are listed out of ascending order', () => {
    expect(() =>
      assertValidSplitTable([
        { variation: 'treatment', start: 5000, end: 10_000 },
        { variation: 'control', start: 0, end: 5000 },
      ]),
    ).not.toThrow()
  })

  it('raises a ValidationError carrying the INVALID_SPLIT_TABLE code', () => {
    expect.assertions(3)
    try {
      assertValidSplitTable([{ variation: 'a', start: 200, end: 100 }])
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError)
      expect(error).toBeInstanceOf(ChameleonError)
      expect((error as ChameleonError).code).toBe('INVALID_SPLIT_TABLE')
    }
  })

  it('rejects ranges outside the bucket space', () => {
    expect(() => assertValidSplitTable([{ variation: 'a', start: -1, end: 10 }])).toThrow(
      InvalidSplitTableError,
    )
    expect(() => assertValidSplitTable([{ variation: 'a', start: 0, end: N_BUCKETS + 1 }])).toThrow(
      InvalidSplitTableError,
    )
  })

  // Changed from 'rejects empty or inverted ranges': a count of 0 is a valid 0% arm, whose range is
  // empty, so only an inverted range is refused now.
  it('accepts an empty range (a 0% arm) and rejects an inverted one', () => {
    expect(() =>
      assertValidSplitTable([
        { variation: 'a', start: 0, end: 0 },
        { variation: 'b', start: 0, end: N_BUCKETS },
      ]),
    ).not.toThrow()
    expect(() => assertValidSplitTable([{ variation: 'a', start: 200, end: 100 }])).toThrow(
      InvalidSplitTableError,
    )
  })

  it('rejects non-integer bounds', () => {
    expect(() => assertValidSplitTable([{ variation: 'a', start: 0, end: 10.5 }])).toThrow(
      InvalidSplitTableError,
    )
  })
})

describe('percentagesToCounts', () => {
  it('gives a 50/50 split exactly 5,000 and 5,000 buckets (predecessor gave 5,001 / 4,999)', () => {
    const counts = percentagesToCounts([50, 50])
    expect(counts).toEqual([5000, 5000])
    const table = countsToRanges(['control', 'treatment'], counts)
    let control = 0
    for (let bucket = 0; bucket < N_BUCKETS; bucket++) {
      if (resolveVariation(table, bucket) === 'control') control++
    }
    expect(control).toBe(5000)
  })

  it('gives [0, 100] every bucket to the second arm (predecessor shipped 50/50)', () => {
    const counts = percentagesToCounts([0, 100])
    expect(counts).toEqual([0, 10000])
    const table = countsToRanges(['control', 'treatment'], counts)
    for (let bucket = 0; bucket < N_BUCKETS; bucket++) {
      expect(resolveVariation(table, bucket)).toBe('treatment')
    }
  })

  it('refuses [150, -50] although it sums to 100 (predecessor let it through)', () => {
    expect(() => percentagesToCounts([150, -50])).toThrow(InvalidSplitTableError)
    expect(() => percentagesToCounts([150, -50])).toThrow(/exceed 100/)
    expect(() => percentagesToCounts([-50, 150])).toThrow(InvalidSplitTableError)
    expect(() => percentagesToCounts([110, -10])).toThrow(/negative|exceed/)
  })

  it('never replaces an invalid table: it throws instead of returning anything', () => {
    for (const bad of [
      [50, 40],
      [100],
      [],
      [33.5, 66.5],
      [NaN, 100],
      [Infinity, -Infinity],
      [60, 60],
    ]) {
      expect(() => percentagesToCounts(bad)).toThrow(InvalidSplitTableError)
    }
  })

  it('gives [33, 33, 34] counts of 3,300 / 3,300 / 3,400', () => {
    expect(percentagesToCounts([33, 33, 34])).toEqual([3300, 3300, 3400])
  })

  it.each([
    ['fewer than two arms', [100], /at least two/],
    ['no arms', [], /at least two/],
    ['a decimal', [50.5, 49.5], /whole number/],
    ['NaN', [Number.NaN, 100], /whole number/],
    ['Infinity', [Number.POSITIVE_INFINITY, 0], /whole number/],
    ['a negative', [-10, 110], /negative/],
    ['over 100', [101, 0], /exceed 100/],
    ['a sum under 100', [40, 40], /sum to 100, got 80/],
    ['a sum over 100', [60, 60], /sum to 100, got 120/],
    ['a non-number', ['50', '50'] as unknown as number[], /whole number/],
  ])('refuses %s with INVALID_SPLIT_TABLE', (_name, input, message) => {
    expect.assertions(2)
    try {
      percentagesToCounts(input)
    } catch (error) {
      expect((error as ChameleonError).code).toBe('INVALID_SPLIT_TABLE')
      expect((error as Error).message).toMatch(message)
    }
  })

  it('refuses a non-array', () => {
    expect(() => percentagesToCounts(null as unknown as number[])).toThrow(InvalidSplitTableError)
  })
})

describe('assertValidCounts', () => {
  it('accepts counts summing to 10,000, including a zero arm', () => {
    expect(() => assertValidCounts([5000, 5000])).not.toThrow()
    expect(() => assertValidCounts([0, 10000])).not.toThrow()
    expect(() => assertValidCounts([3333, 3333, 3334])).not.toThrow()
  })

  it.each([
    ['one arm', [10000]],
    ['a negative', [15000, -5000]],
    ['a decimal', [5000.5, 4999.5]],
    ['NaN', [Number.NaN, 10000]],
    ['an unsafe integer', [2 ** 60, -(2 ** 60) + 10000]],
    ['a sum under 10,000', [5000, 4999]],
    ['a sum over 10,000', [5000, 5001]],
    ['a -0 count', [-0, 10000]],
    ['a non-number', ['5000', 5000] as unknown as number[]],
  ])('refuses %s with INVALID_SPLIT_TABLE', (_name, input) => {
    expect.assertions(2)
    try {
      assertValidCounts(input)
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidSplitTableError)
      expect((error as ChameleonError).code).toBe('INVALID_SPLIT_TABLE')
    }
  })
})

describe('countsToRanges', () => {
  it('builds cumulative half-open ranges in arm order', () => {
    expect(countsToRanges(['a', 'b', 'c'], [3300, 3300, 3400])).toEqual([
      { variation: 'a', start: 0, end: 3300 },
      { variation: 'b', start: 3300, end: 6600 },
      { variation: 'c', start: 6600, end: 10000 },
    ])
  })

  it('gives a zero count an empty range no bucket falls in', () => {
    const table = countsToRanges(['a', 'b', 'c'], [0, 4000, 6000])
    expect(table[0]).toEqual({ variation: 'a', start: 0, end: 0 })
    expect(resolveVariation(table, 0)).toBe('b')
    expect(() => assertValidSplitTable(table)).not.toThrow()
  })

  it('refuses invalid counts and a variation count mismatch', () => {
    expect(() => countsToRanges(['a', 'b'], [1, 2])).toThrow(InvalidSplitTableError)
    expect(() => countsToRanges(['a', 'b', 'c'], [5000, 5000])).toThrow(InvalidSplitTableError)
  })
})

describe('split table properties', () => {
  const validPercentages = fc
    .integer({ min: 2, max: 10 })
    .chain((arms) =>
      fc.array(fc.integer({ min: 0, max: 100 }), { minLength: arms, maxLength: arms }),
    )
    .map((raw) => {
      // Scale arbitrary weights so they sum to exactly 100 in whole numbers.
      const total = raw.reduce((a, b) => a + b, 0)
      if (total === 0) return [0, 100, ...raw.slice(2).map(() => 0)]
      const scaled = raw.map((v) => Math.floor((v * 100) / total))
      scaled[0] = (scaled[0] as number) + (100 - scaled.reduce((a, b) => a + b, 0))
      return scaled
    })

  // Tables with at least one 0% arm, forced rather than left to chance.
  const withZeroArm = validPercentages.chain((percentages) =>
    fc.integer({ min: 0, max: percentages.length - 1 }).map((zeroAt) => {
      const moved = percentages[zeroAt] as number
      const out = percentages.map((v, i) => (i === zeroAt ? 0 : v))
      const receiver = zeroAt === 0 ? 1 : 0
      out[receiver] = (out[receiver] as number) + moved
      return out
    }),
  )

  it('turns a -0 percentage into a count of 0, never -0', () => {
    const counts = percentagesToCounts([-0, 100])
    expect(Object.is(counts[0], 0)).toBe(true)
    expect(counts).toEqual([0, 10000])
  })

  it('any valid table sums to 10,000, covers [0, 10000) with no gap or overlap, one arm per bucket', () => {
    fc.assert(
      fc.property(fc.oneof(validPercentages, withZeroArm), (percentages) => {
        const counts = percentagesToCounts(percentages)
        expect(counts.reduce((a, b) => a + b, 0)).toBe(N_BUCKETS)
        const names = counts.map((_, i) => `arm${i}`)
        const table = countsToRanges(names, counts)
        assertValidSplitTable(table)
        let cursor = 0
        for (const range of table) {
          expect(range.start).toBe(cursor)
          cursor = range.end
        }
        expect(cursor).toBe(N_BUCKETS)
        const sizes = new Map<string, number>()
        for (let bucket = 0; bucket < N_BUCKETS; bucket++) {
          // Count owners without allocating: this loop runs 10,000 times per case.
          let owners = 0
          let owner: string | undefined
          for (const r of table) {
            if (bucket >= r.start && bucket < r.end) {
              owners++
              owner = r.variation
            }
          }
          const arm = resolveVariation(table, bucket)
          if (owners !== 1 || arm !== owner) return false
          sizes.set(arm as string, (sizes.get(arm as string) ?? 0) + 1)
        }
        // Every arm gets exactly its count of buckets; a 0% arm gets none.
        names.forEach((name, i) => expect(sizes.get(name) ?? 0).toBe(counts[i]))
        expect(resolveVariation(table, N_BUCKETS - 1)).not.toBeNull()
      }),
      { seed: 20261125, numRuns: 200 },
    )
  })
})
