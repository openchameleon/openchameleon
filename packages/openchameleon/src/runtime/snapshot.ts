import { exposureKeyPrefix } from '../core/exposure-key.js'
import type { StoredExperiment } from '../core/document.js'
import type { ExperimentView } from '../core/history.js'
import type { JsonValue } from '../core/json.js'
import { canonicalLocale } from '../core/names.js'
import { mergeOverlay } from '../core/overlay.js'
import { countsToRanges } from '../core/splits.js'
import type { SplitRange } from '../core/types.js'

/** One experiment kept in memory, with the state and times replayed from its history. */
export interface HeldExperiment {
  readonly experiment: StoredExperiment
  readonly view: ExperimentView
}

/** One instance's document as the server holds it: archived experiments already dropped. */
export interface SnapshotEntry {
  readonly name: string
  /** The store's own version token, compared only for equality. */
  readonly version: string
  /** The SHA-256 of the document's bytes. */
  readonly configVersion: string
  readonly experiments: readonly HeldExperiment[]
}

/** What the request path produces: `Variation`, with the payload typed as plain JSON. */
export interface Served {
  readonly data: JsonValue
  readonly variation: string | null
  readonly experiment: string | null
  readonly forced?: true
}

/**
 * One arm ready to serve: the results made from its payloads. A result is frozen, says nothing
 * about any id and is shared per arm and language until the instance's document changes; a forced
 * view makes a new object from it. Results point at the payloads and copy none.
 */
export interface ServedArm {
  readonly name: string
  /** The bucket this arm's range ends before. The arms are in order and their ranges adjoin. */
  readonly end: number
  /** The result with the base payload. */
  readonly served: Served
  /** Canonical locale tag to the result with that locale's overlay merged over the base. */
  readonly servedLocales: ReadonlyMap<string, Served>
  /** What every exposure key of this arm starts with. */
  readonly keyPrefix: string
}

/** One experiment ready to serve. */
export interface ServedExperiment extends HeldExperiment {
  /** False when a payload fails the instance's check: the experiment is not served on this server. */
  readonly servable: boolean
  /** The control first, then each variation in the declared order. */
  readonly arms: readonly ServedArm[]
}

/** Everything the request path reads about one instance. Immutable. */
export interface InstanceView {
  readonly name: string
  /** `null` while the instance has no document. */
  readonly configVersion: string | null
  /** Every experiment that is not archived. */
  readonly experiments: readonly ServedExperiment[]
  /** The live experiment, when there is one (check `servable` before serving it). */
  readonly active: ServedExperiment | null
}

/** A payload the instance's check refused: where, never what. */
export interface PayloadProblem {
  readonly experiment: string
  readonly variation: string
  /**
   * `base`: an arm's own payload fails, the experiment is not served. `locale`: a merged locale
   * fails and is dropped.
   */
  readonly kind: 'base' | 'locale'
}

/** The whole in-memory configuration. Replaced whole, never changed in place. */
export interface Snapshot {
  readonly entries: ReadonlyMap<string, SnapshotEntry>
  readonly views: ReadonlyMap<string, InstanceView>
}

export type PayloadCheck = (payload: JsonValue) => boolean

/**
 * Prepare an instance for serving: check every payload, merge every locale overlay over its arm's
 * base payload, and mark an experiment that fails the check as not servable. A locale whose merged
 * payload fails is dropped from every arm of its experiment, so arms never differ in language.
 * Returns what the check refused, for the caller to log.
 */
export function compileInstance(
  name: string,
  entry: SnapshotEntry | undefined,
  check: PayloadCheck,
): { readonly view: InstanceView; readonly problems: readonly PayloadProblem[] } {
  const problems: PayloadProblem[] = []
  const experiments = (entry?.experiments ?? []).map((held): ServedExperiment => {
    const { experiment } = held
    const arms = [experiment.control, ...experiment.variations]
    const bad = arms.filter((arm) => !check(arm.data))
    for (const arm of bad)
      problems.push({ experiment: experiment.name, variation: arm.name, kind: 'base' })
    const dropped = new Set<string>()
    const merged = arms.map((arm) => {
      const overlays = new Map<string, JsonValue>()
      if (bad.length > 0) return overlays
      for (const [tag, overlay] of Object.entries(arm.locales ?? {})) {
        const canonical = canonicalLocale(tag) as string
        const result = mergeOverlay(arm.data, overlay)
        // The base itself has passed already, so an overlay that changes nothing is not checked again.
        if (result === arm.data || check(result)) {
          overlays.set(canonical, result)
        } else {
          dropped.add(canonical)
          problems.push({ experiment: experiment.name, variation: arm.name, kind: 'locale' })
        }
      }
      return overlays
    })
    const table = countsToRanges(
      arms.map((arm) => arm.name),
      experiment.splits,
    )
    const served = arms.map((arm, i): ServedArm => {
      const result = (data: JsonValue): Served =>
        Object.freeze({ data, variation: arm.name, experiment: experiment.name })
      const base = result(arm.data)
      const servedLocales = new Map<string, Served>()
      for (const [tag, data] of merged[i] as Map<string, JsonValue>) {
        if (!dropped.has(tag)) servedLocales.set(tag, data === arm.data ? base : result(data))
      }
      const { end } = table[i] as SplitRange
      const keyPrefix = exposureKeyPrefix(name, experiment.name, arm.name)
      return { name: arm.name, end, served: base, servedLocales, keyPrefix }
    })
    return { ...held, servable: bad.length === 0, arms: served }
  })
  const view: InstanceView = {
    name,
    configVersion: entry?.configVersion ?? null,
    experiments,
    active: experiments.find((held) => held.view.state === 'live') ?? null,
  }
  return { view, problems }
}
