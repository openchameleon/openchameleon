import type { StoredExperiment } from '../core/document.js'
import type { ExperimentView } from '../core/history.js'
import type { JsonValue } from '../core/json.js'
import { canonicalLocale } from '../core/names.js'
import { mergeOverlay } from '../core/overlay.js'
import { countsToRanges } from '../core/splits.js'
import type { SplitTable } from '../core/types.js'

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

/** One arm ready to serve: its base payload and each locale's merged payload. */
export interface ServedArm {
  readonly name: string
  readonly data: JsonValue
  /** Canonical locale tag to the overlay merged over this arm's base payload. */
  readonly locales: ReadonlyMap<string, JsonValue>
}

/** One experiment ready to serve. */
export interface ServedExperiment extends HeldExperiment {
  /** False when a payload fails the instance's check: the experiment is not served on this server. */
  readonly servable: boolean
  readonly control: ServedArm
  readonly variations: readonly ServedArm[]
  /** The split table `assign` reads, built once when the instance is compiled. */
  readonly table: SplitTable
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
    const served = arms.map((arm, i): ServedArm => {
      const locales = new Map(merged[i])
      for (const tag of dropped) locales.delete(tag)
      return { name: arm.name, data: arm.data, locales }
    })
    return {
      ...held,
      servable: bad.length === 0,
      control: served[0] as ServedArm,
      variations: served.slice(1),
      table: countsToRanges(
        arms.map((arm) => arm.name),
        experiment.splits,
      ),
    }
  })
  const view: InstanceView = {
    name,
    configVersion: entry?.configVersion ?? null,
    experiments,
    active: experiments.find((held) => held.view.state === 'live') ?? null,
  }
  return { view, problems }
}
