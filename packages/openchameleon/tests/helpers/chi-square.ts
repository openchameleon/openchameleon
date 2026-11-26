import { assign } from '@/core/assign.js'
import type { AssignableExperiment } from '@/core/assign.js'
import { N_BUCKETS } from '@/core/splits.js'

/** Chi-square critical values at significance 0.001, by degrees of freedom. */
export const CRITICAL_001: Readonly<Record<number, number>> = { 1: 10.828, 2: 13.816, 4: 18.467 }

/** Pearson goodness of fit of observed counts against the shares of a split (in buckets). */
export function goodnessOfFit(observed: readonly number[], splitCounts: readonly number[]): number {
  const total = observed.reduce((a, b) => a + b, 0)
  return observed.reduce((sum, seen, i) => {
    const expected = (total * (splitCounts[i] as number)) / N_BUCKETS
    return sum + (seen - expected) ** 2 / expected
  }, 0)
}

/** How many of `ids` fall in each arm of an experiment, in the order of `arms`. */
export function armCounts(
  exp: AssignableExperiment,
  arms: readonly string[],
  ids: readonly (string | number)[],
): number[] {
  const counts = arms.map(() => 0)
  for (const id of ids) {
    const result = assign(id, exp)
    if (result.kind !== 'assigned') throw new Error(`id ${String(id)} was ${result.kind}`)
    const slot = arms.indexOf(result.variation)
    counts[slot] = (counts[slot] as number) + 1
  }
  return counts
}

/** Pearson chi-square of independence over a k x k table of paired arm choices. */
export function independence(
  a: AssignableExperiment,
  b: AssignableExperiment,
  arms: readonly string[],
  ids: readonly (string | number)[],
): { statistic: number; df: number } {
  const k = arms.length
  const cells = Array.from({ length: k }, () => new Array<number>(k).fill(0))
  for (const id of ids) {
    const ra = assign(id, a)
    const rb = assign(id, b)
    if (ra.kind !== 'assigned' || rb.kind !== 'assigned') throw new Error('expected assigned')
    const row = cells[arms.indexOf(ra.variation)] as number[]
    const col = arms.indexOf(rb.variation)
    row[col] = (row[col] as number) + 1
  }
  const rows = cells.map((row) => row.reduce((x, y) => x + y, 0))
  const cols = arms.map((_, j) => cells.reduce((x, row) => x + (row[j] as number), 0))
  let statistic = 0
  for (let i = 0; i < k; i += 1) {
    for (let j = 0; j < k; j += 1) {
      const expected = ((rows[i] as number) * (cols[j] as number)) / ids.length
      statistic += (((cells[i] as number[])[j] as number) - expected) ** 2 / expected
    }
  }
  return { statistic, df: (k - 1) ** 2 }
}
