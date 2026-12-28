import { InvalidSplitTableError } from './errors.js'
import type { SplitTable, VariationKey } from './types.js'

/**
 * Bucket-space granularity. Every split table is expressed in whole buckets over `[0, N_BUCKETS)`,
 * which makes a table exact and auditable rather than a rounded percentage.
 */
export const N_BUCKETS = 10_000

/** The percentages in a table sum to this. */
const TOTAL_PERCENT = 100

/** Buckets per whole percentage point. */
const BUCKETS_PER_PERCENT = N_BUCKETS / TOTAL_PERCENT

function invalid(message: string): never {
  throw new InvalidSplitTableError(message)
}

/**
 * Convert the whole-number percentages a caller gives (control first) to bucket counts.
 *
 * Each percentage must be a whole number from 0 to 100, there must be at least two arms, and they
 * must sum to exactly 100. A violation throws `InvalidSplitTableError`; an invalid table is never
 * replaced with another one. Counts are `percentage * 100`, so they sum to exactly `N_BUCKETS`.
 */
export function percentagesToCounts(percentages: readonly number[]): number[] {
  if (!Array.isArray(percentages)) invalid('splits must be an array of percentages')
  if (percentages.length < 2) invalid('a split table needs at least two arms')
  let sum = 0
  percentages.forEach((value, index) => {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      invalid(`percentage for arm ${index} must be a whole number`)
    }
    if (value < 0) invalid(`percentage for arm ${index} must not be negative`)
    if (value > TOTAL_PERCENT) invalid(`percentage for arm ${index} must not exceed 100`)
    sum += value
  })
  if (sum !== TOTAL_PERCENT) invalid(`percentages must sum to 100, got ${sum}`)
  // `+ 0` turns -0 (a whole number to Number.isInteger) into 0, so no stored count is ever -0.
  return percentages.map((value) => value * BUCKETS_PER_PERCENT + 0)
}

/**
 * Bucket counts as the percentages a result shows: `count / 100`, exact, and not whole when the
 * counts are finer than percentages (5001 is 50.01).
 */
export function countsToPercentages(counts: readonly number[]): number[] {
  return counts.map((count) => count / BUCKETS_PER_PERCENT)
}

/**
 * Validate stored bucket counts: one non-negative safe integer per arm, at least two arms, summing
 * to exactly `N_BUCKETS`. Throws `InvalidSplitTableError` otherwise.
 */
export function assertValidCounts(counts: readonly number[]): void {
  if (!Array.isArray(counts)) invalid('split counts must be an array')
  if (counts.length < 2) invalid('a split table needs at least two arms')
  let sum = 0
  counts.forEach((value, index) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      invalid(`count for arm ${index} must be a whole number`)
    }
    // -0 is refused too, so no stored count is ever -0.
    if (value < 0 || Object.is(value, -0)) invalid(`count for arm ${index} must not be negative`)
    sum += value
  })
  if (sum !== N_BUCKETS) invalid(`counts must sum to ${N_BUCKETS}, got ${sum}`)
}

/**
 * Turn bucket counts into cumulative half-open ranges, in arm order. `variations` names the arms
 * in the same order (control first). A count of 0 gives an empty range no bucket falls in.
 */
export function countsToRanges(
  variations: readonly VariationKey[],
  counts: readonly number[],
): SplitTable {
  assertValidCounts(counts)
  if (variations.length !== counts.length) {
    invalid('there must be one count per variation')
  }
  let start = 0
  return counts.map((count, index) => {
    const range = { variation: variations[index] as VariationKey, start, end: start + count }
    start += count
    return range
  })
}
