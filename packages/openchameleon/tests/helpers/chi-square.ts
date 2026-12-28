import { placeId } from '@/core/bucket.js'
import { N_BUCKETS } from '@/core/splits.js'
import type { SplitTable } from '@/core/types.js'

export interface Shuffle {
  readonly seed: number
  readonly table: SplitTable
}

/** The arm the library puts an id in: its bucket, looked up in the split table. */
function armOf(id: string | number, exp: Shuffle): string {
  const placed = placeId(exp.seed, id)
  // As the request path does it: the first range that ends above the bucket.
  const arm = placed.ok ? exp.table.find((r) => placed.bucket < r.end)?.variation : undefined
  if (arm === undefined) throw new Error(`id ${String(id)} was put in no arm`)
  return arm
}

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
  exp: Shuffle,
  arms: readonly string[],
  ids: readonly (string | number)[],
): number[] {
  const counts = arms.map(() => 0)
  for (const id of ids) {
    const slot = arms.indexOf(armOf(id, exp))
    counts[slot] = (counts[slot] as number) + 1
  }
  return counts
}

/** Pearson chi-square of independence over a k x k table of paired arm choices. */
export function independence(
  a: Shuffle,
  b: Shuffle,
  arms: readonly string[],
  ids: readonly (string | number)[],
): { statistic: number; df: number } {
  const k = arms.length
  const cells = Array.from({ length: k }, () => new Array<number>(k).fill(0))
  for (const id of ids) {
    const row = cells[arms.indexOf(armOf(id, a))] as number[]
    const col = arms.indexOf(armOf(id, b))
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
