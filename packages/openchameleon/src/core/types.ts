/** A variation's stable key within an experiment (e.g. 'control', 'treatment'). */
export type VariationKey = string

/**
 * A half-open bucket range `[start, end)` owned by one variation.
 *
 * Ranges are exact integers, never floating-point percentages: percentages do not always divide
 * cleanly, and the rounding is exactly where traffic silently leaks between arms.
 */
export interface SplitRange {
  readonly variation: VariationKey
  /** Inclusive lower bound. */
  readonly start: number
  /** Exclusive upper bound. */
  readonly end: number
}

/** The arms' ranges in declared order, control first. */
export type SplitTable = readonly SplitRange[]
