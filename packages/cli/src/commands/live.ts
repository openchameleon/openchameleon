import type { Experiment, JsonValue } from 'openchameleon'
import { safe } from '../text.js'

/** An arm and its share in percent. */
export interface Arm {
  readonly name: string
  readonly split: number
}

/** Each arm with its share, control first: the order of the stored splits. */
export function armsOf(experiment: Experiment<JsonValue>): Arm[] {
  return [experiment.control, ...experiment.variations].map(({ name }, i) => ({
    name,
    split: experiment.splits[i] as number,
  }))
}

/** Each arm's share, such as `control 50 %, short 50 %`. */
export function splitText(arms: readonly Arm[]): string {
  return arms.map(({ name, split }) => `${safe(name)} ${split} %`).join(', ')
}

/** A stored time (ISO 8601 in UTC) to the minute, such as `2026-12-20 14:03 UTC`. */
export function minuteText(at: string): string {
  return safe(`${at.slice(0, 10)} ${at.slice(11, 16)} UTC`)
}

/**
 * Who made a live experiment live: the operator of its last `activate` or `swap` entry, which for a
 * live experiment is the one that made it so. `undefined` when nobody was recorded.
 */
export function activatedBy(experiment: Experiment<JsonValue>): string | undefined {
  return experiment.history.findLast(
    (entry) => entry.change === 'activate' || entry.change === 'swap',
  )?.operator
}
