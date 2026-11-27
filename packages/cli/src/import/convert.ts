import type { ArmInput, JsonValue } from 'openchameleon'
import { planHistory, type HistoryPlan, type NewState } from './history-plan.js'
import { uniqueKey } from './keys.js'
import type { OldArm, OldExperiment, OldInstance } from './old-format.js'
import { pathsToOverlay } from './translations.js'

/** Where an experiment was in the old library. */
export type OldState = 'live' | 'stopped' | 'draft' | 'archived'

/** One arm's old identity and its new name: the map's rows. */
export interface ArmMap {
  readonly oldName: string
  readonly oldId: string
  /** The `${name}-${id}` string the old library used. */
  readonly oldKey: string
  readonly newName: string
}

/** One old experiment converted to the arguments of the library's `createExperiment`. */
export interface ConvertedExperiment {
  readonly oldKey: string
  readonly oldId: string
  /** The old free-text title. */
  readonly oldName: string
  readonly newName: string
  /** True when the new name is not the old name. */
  readonly renamed: boolean
  readonly label: string | undefined
  readonly oldState: OldState
  readonly newState: NewState
  readonly control: ArmInput<JsonValue>
  readonly variations: readonly ArmInput<JsonValue>[]
  readonly splits: readonly number[]
  readonly arms: readonly ArmMap[]
  readonly plan: HistoryPlan
  /** The locale tags (as the old store had them) whose serving differs in the new library. */
  readonly localeChanges: readonly string[]
  /** Things a person should know: a changed name, a filled locale, an equal split made explicit. */
  readonly warnings: readonly string[]
}

/** An old experiment that is not imported, and why (a fixed sentence, never text from the file). */
export interface SkippedExperiment {
  readonly oldKey: string
  readonly reason: string
}

/** What one old instance converts to. */
export interface ConvertedInstance {
  readonly experiments: readonly ConvertedExperiment[]
  readonly skipped: readonly SkippedExperiment[]
  /** Notes about the instance as a whole. */
  readonly warnings: readonly string[]
}

/** Whole-number percentages for `arms` arms, the extra points going to the first arms. */
export function equalSplits(arms: number): number[] {
  const each = Math.floor(100 / arms)
  const extra = 100 - each * arms
  return Array.from({ length: arms }, (_, i) => each + (i < extra ? 1 : 0))
}

/**
 * The percentages the old library actually ran: the stored ones when they were whole numbers, one
 * per arm, summing to 100 and not starting with 0 (a first percentage of 0 made it fall back to an
 * equal split); otherwise an equal split.
 */
function splitsOf(old: OldExperiment, armNames: readonly string[], warnings: string[]): number[] {
  const arms = armNames.length
  const stored = old.splits
  const whole =
    stored.length === arms &&
    stored.every((value) => typeof value === 'number' && Number.isInteger(value))
  const sum = whole ? (stored as number[]).reduce((total, value) => total + value, 0) : 0
  const outOfRange = whole && sum === 100 && (stored as number[]).some((v) => v < 0 || v > 100)
  const valid = whole && sum === 100 && !outOfRange && stored[0] !== 0
  if (valid) return stored as number[]
  const equal = equalSplits(arms)
  if (outOfRange) {
    warnings.push(
      `the stored splits have a percentage outside 0 to 100, which the old library accepted: ${oldServing(stored as number[], armNames)}. The new splits are the equal split ${equal.join('/')}, which changes that`,
    )
  } else {
    warnings.push(
      stored.length === 0
        ? 'no splits were stored: the old library ran an equal split, so the new splits are written out'
        : 'the stored splits were not usable and the old library ran an equal split, so the new splits are written out',
    )
    if (100 % arms !== 0) {
      warnings.push(
        `an equal split of ${arms} arms is not exact in whole percentages: ${equal.join('/')}, the extra points going to the first arms`,
      )
    }
  }
  return equal
}

/** What the old bucketing did with splits it should have refused: the share of users each arm got. */
function oldServing(splits: readonly number[], armNames: readonly string[]): string {
  const counts = splits.map(() => 0)
  let none = 0
  for (let bucket = 0; bucket < 10000; bucket += 1) {
    let size = 0
    let found = -1
    for (let i = 0; i < splits.length && found === -1; i += 1) {
      size += 10000 * ((splits[i] as number) * 0.01)
      if (bucket <= size) found = i
    }
    if (found === -1) none += 1
    else counts[found] = (counts[found] as number) + 1
  }
  const shares = counts.map((n, i) => `${armNames[i]} ${n / 100}%`)
  if (none > 0) shares.push(`the default ${none / 100}%`)
  return `it gave users ${shares.join(', ')}`
}

/** A label without control characters, or `undefined` when nothing is left. */
function labelOf(title: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const label = title.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  return label === '' ? undefined : label
}

function canonical(tag: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(tag)[0]
  } catch {
    return undefined
  }
}

interface ArmLocales {
  readonly locales: Map<string, JsonValue>
  /** Tags whose serving changes: not in canonical form, or with no region (they now also serve regions). */
  readonly changed: string[]
}

function localesOf(old: OldExperiment, arm: OldArm, name: string, warnings: string[]): ArmLocales {
  const locales = new Map<string, JsonValue>()
  const changed: string[] = []
  const byLocale = old.translations[arm.key] ?? {}
  for (const tag of Object.keys(byLocale).sort()) {
    if (tag === 'default') continue
    const wanted = canonical(tag)
    if (wanted === undefined) {
      warnings.push(
        `arm '${name}': a locale tag is not well-formed and its translations were not carried`,
      )
      continue
    }
    if (locales.has(wanted)) {
      warnings.push(
        `arm '${name}': two locale tags are the same tag (${wanted}); the first was kept`,
      )
      continue
    }
    const { overlay, unresolved } = pathsToOverlay(
      arm.data,
      byLocale[tag] as Record<string, unknown>,
    )
    if (unresolved > 0) {
      warnings.push(
        `arm '${name}', locale ${wanted}: ${unresolved} translation path${unresolved === 1 ? '' : 's'} did not lead to a place in the payload and ${unresolved === 1 ? 'was' : 'were'} not carried`,
      )
    }
    locales.set(wanted, overlay)
    if (wanted !== tag || new Intl.Locale(wanted).region === undefined) changed.push(tag)
  }
  return { locales, changed }
}

/** The state an old experiment was in, from where it was filed and what the instance index named. */
function stateOf(old: OldExperiment, activeKey: string | null): OldState {
  if (old.inArchive) return 'archived'
  if (activeKey === old.key) return 'live'
  return old.activations.length > 0 || old.activatedAt !== undefined ? 'stopped' : 'draft'
}

function convertExperiment(
  old: OldExperiment,
  activeKey: string | null,
  takenExperiments: Set<string>,
  nowIso: string,
): ConvertedExperiment {
  const warnings: string[] = []
  const made = uniqueKey(old.name, takenExperiments)
  if (made.suffixed) {
    warnings.push(
      `another experiment of the instance already has the key '${made.plain}': this one became '${made.key}'`,
    )
  }

  const oldArms = [old.control, ...old.variations]
  const takenArms = new Set<string>()
  const arms: ArmMap[] = []
  const converted = oldArms.map((arm) => {
    const name = uniqueKey(arm.name, takenArms)
    arms.push({ oldName: arm.name, oldId: arm.id, oldKey: arm.key, newName: name.key })
    if (name.suffixed) {
      warnings.push(`two arms make the key '${name.plain}': the later one became '${name.key}'`)
    }
    return { arm, name: name.key, ...localesOf(old, arm, name.key, warnings) }
  })

  // The arms of an experiment must cover the same locales; an arm with no translation for a locale
  // served its base payload in the old library, which is what an empty overlay means.
  const tags = [...new Set(converted.flatMap((entry) => [...entry.locales.keys()]))].sort()
  const inputs = converted.map((entry): ArmInput<JsonValue> => {
    const missing = tags.filter((tag) => !entry.locales.has(tag))
    if (missing.length > 0) {
      warnings.push(
        `arm '${entry.name}' had no translation for ${missing.join(', ')}: it serves its base payload there, as before`,
      )
    }
    const locales = Object.fromEntries(
      tags.map((tag) => [tag, entry.locales.get(tag) ?? ({} as JsonValue)]),
    )
    return {
      name: entry.name,
      data: entry.arm.data,
      ...(tags.length === 0 ? {} : { locales }),
    }
  })

  const isLive = activeKey === old.key && !old.inArchive
  const plan = planHistory(old, isLive, nowIso)
  const neverLive = !plan.entries.some((entry) => entry.change === 'activate')
  if (plan.finalState === 'stopped' && neverLive && !plan.pausedByImport) {
    warnings.push(
      'it was never live, but it was archived and unarchived, and an unarchived experiment is stopped: it arrives stopped, not as a draft',
    )
  }
  if (isLive && !plan.pausedByImport) {
    warnings.push('the instance index named it live, but its own times show it stopped')
  }
  if (isLive && plan.pausedByImport) {
    warnings.push(
      'it was live: it arrives stopped, so nobody is drawn into it until it is activated',
    )
  }

  const [control, ...variations] = inputs as [ArmInput<JsonValue>, ...ArmInput<JsonValue>[]]
  return {
    oldKey: old.key,
    oldId: old.id,
    oldName: old.name,
    newName: made.key,
    renamed: made.renamed,
    label: labelOf(old.name),
    oldState: stateOf(old, activeKey),
    newState: plan.finalState,
    control,
    variations,
    splits: splitsOf(
      old,
      arms.map((entry) => entry.newName),
      warnings,
    ),
    arms,
    plan,
    localeChanges: [...new Set(converted.flatMap((entry) => entry.changed))].sort(),
    warnings,
  }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Convert every experiment of one old instance, those in `index.json` and those in `archive.json`.
 * They are taken in the order of their old `name-id` strings, so the keys they are given (and the
 * suffixes of those that collide) are the same on every run.
 */
export function convertInstance(old: OldInstance, nowIso: string): ConvertedInstance {
  const warnings: string[] = []
  const skipped: SkippedExperiment[] = old.unreadable.map((entry) => ({
    oldKey: entry.key,
    reason: entry.reason,
  }))
  const seen = new Set<string>()
  const taken = new Set<string>()
  const experiments: ConvertedExperiment[] = []
  const ordered = [...old.experiments].sort(
    (a, b) => compare(a.key, b.key) || Number(a.inArchive) - Number(b.inArchive),
  )
  for (const experiment of ordered) {
    if (seen.has(experiment.key)) {
      skipped.push({
        oldKey: experiment.key,
        reason:
          'the same name-id is filed in both index.json and archive.json: only the index.json one is imported',
      })
      continue
    }
    seen.add(experiment.key)
    experiments.push(convertExperiment(experiment, old.activeKey, taken, nowIso))
  }
  const changed = [...new Set(experiments.flatMap((experiment) => experiment.localeChanges))].sort()
  if (changed.length > 0) {
    warnings.push(
      `locales ${changed.join(', ')}: the old library matched the requested locale to a stored tag exactly; OpenChameleon matches canonical tags and falls back from a region to its language (es-MX now gets an es overlay, en-US matches a stored en-us), so check what is served for these tags`,
    )
  }
  if (old.activeKey !== null && !old.experiments.some((entry) => entry.key === old.activeKey)) {
    warnings.push('the instance index names a live experiment that is not in it')
  }
  return { experiments, skipped, warnings }
}
