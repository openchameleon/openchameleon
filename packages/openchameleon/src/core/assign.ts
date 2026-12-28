import { normalizeId, bucketFor } from './bucket.js'
import type { InvalidIdReason } from './bucket.js'
import { resolveVariation } from './splits.js'
import type { SplitTable, VariationKey } from './types.js'

/** The only assignment algorithm version this library implements. */
export const ALGORITHM_VERSION = 2

/**
 * What the algorithm needs from an experiment: its seed, the version of the algorithm that decides
 * it, and its split table (the arms in declared order, control first, as half-open bucket ranges;
 * build one from stored counts with `countsToRanges`).
 */
export interface AssignableExperiment {
  /** A whole number from 0 to 4,294,967,295, fixed for the experiment's life. */
  readonly seed: number
  readonly algorithmVersion: number
  readonly table: SplitTable
}

/** The outcome of {@link assign}. */
export type Assignment =
  /** The id's bucket falls in this arm's range. The bucket is kept so a result can be replayed. */
  | { readonly kind: 'assigned'; readonly variation: VariationKey; readonly bucket: number }
  /** No range holds the bucket: not in the experiment. This is never the control. */
  | { readonly kind: 'unassigned'; readonly bucket: number }
  /** The id was refused by `normalizeId`; it was not bucketed. */
  | { readonly kind: 'invalid'; readonly reason: InvalidIdReason }

/**
 * Put an id in an arm of an experiment. Pure: the same id and experiment give the same result in
 * every process, with no I/O, clock, randomness or ambient state.
 *
 * Every id is normalized first. A bad id returns `{ kind: 'invalid' }` and never throws.
 *
 * Throws a `RangeError` for an `algorithmVersion` other than {@link ALGORITHM_VERSION}, and (from
 * the hash) for a bad seed. A stored document with either is refused when it is read, so
 * reaching `assign` with one is a bug in the library, not a condition a caller handles.
 */
export function assign(id: unknown, experiment: AssignableExperiment): Assignment {
  if (experiment.algorithmVersion !== ALGORITHM_VERSION) {
    throw new RangeError(
      `Unknown assignment algorithm version ${String(experiment.algorithmVersion)}.`,
    )
  }
  const normalized = normalizeId(id)
  if (!normalized.ok) return { kind: 'invalid', reason: normalized.reason }
  const bucket = bucketFor(experiment.seed, normalized.id)
  const variation = resolveVariation(experiment.table, bucket)
  return variation === null
    ? { kind: 'unassigned', bucket }
    : { kind: 'assigned', variation, bucket }
}
