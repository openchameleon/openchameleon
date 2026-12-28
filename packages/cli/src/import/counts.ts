/**
 * The bucket counts that reproduce an old split table. The old library put an id in the first arm
 * whose running bound was at or above its position (inclusive); the new one gives each arm a
 * half-open run of whole buckets. So an arm's run ends one past the old bound, at most 10,000.
 */
const POSITIONS = 10000
const LAST = POSITIONS - 1

/** Why the old library ran an equal split instead of the stored table. */
export type EqualReason = 'noTable' | 'startsWithZero' | 'otherLength'

export type CountsResult =
  | {
      readonly ok: true
      readonly counts: readonly number[]
      /** Set when the stored table was not the one that ran. */
      readonly equal: EqualReason | undefined
    }
  | { readonly ok: false; readonly message: string }

function equalReason(arms: number, splits: readonly unknown[]): EqualReason | undefined {
  if (splits.length === 0) return 'noTable'
  if (!splits[0]) return 'startsWithZero'
  return splits.length === arms ? undefined : 'otherLength'
}

/** The old running bound after each arm, in the old code's floating-point steps. */
function oldBounds(arms: number, percentages: readonly number[] | undefined): number[] {
  if (percentages === undefined) {
    const size = POSITIONS / arms
    return Array.from({ length: arms }, (_, i) => size * (i + 1))
  }
  let bound = 0
  return percentages.map((value) => (bound += POSITIONS * (value * 0.01)))
}

/**
 * The counts, control first, for an experiment with `arms` arms and this stored table. Refused when
 * the old assignment cannot be written as counts that are certain to be right: the table that ran is
 * not whole numbers summing to 100.
 */
export function oldCounts(arms: number, splits: readonly unknown[]): CountsResult {
  const equal = equalReason(arms, splits)
  let percentages: readonly number[] | undefined
  if (equal === undefined) {
    if (!splits.every((value) => Number.isInteger(value))) {
      return { ok: false, message: 'the stored splits are not all whole numbers' }
    }
    percentages = splits as readonly number[]
  }
  let start = 0
  const counts = oldBounds(arms, percentages).map((bound) => {
    const end = Math.max(start, Math.min(LAST, Math.floor(bound)) + 1)
    const count = end - start
    start = end
    return count
  })
  const sum = percentages?.reduce((total, value) => total + value, 0) ?? 100
  if (sum !== 100) {
    const none = POSITIONS - start
    const left =
      none > 0
        ? `: ${none.toLocaleString('en-US')} of 10,000 positions had no arm (those users got the default)`
        : ''
    return { ok: false, message: `the stored splits do not sum to 100${left}` }
  }
  return { ok: true, counts, equal }
}

/** The shares the counts mean, in percent: `50.01/49.99`. */
export function shares(counts: readonly number[]): string {
  return counts.map((count) => count / 100).join('/')
}
