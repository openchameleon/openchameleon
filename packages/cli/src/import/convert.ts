import { isDeepStrictEqual } from 'node:util'
import type { ArmInput, JsonValue } from 'openchameleon'
import { oldCounts, type EqualReason } from './counts.js'
import { planHistory, type HistoryPlan, type NewState } from './history-plan.js'
import { uniqueKeys, type MadeKey } from './keys.js'
import type { OldArm, OldExperiment, OldInstance } from './old-format.js'
import { localeOf } from './locale-tag.js'
import { isTree } from './old-json.js'
import { overlayFor, unchanged } from './translations.js'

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
  /** The instance's seed; `null` when the experiment cannot be carried (see `refused`). */
  readonly seed: number | null
  /** Bucket counts, control first; `null` when the experiment cannot be carried. */
  readonly counts: readonly number[] | null
  /** Why the old assignment cannot be reproduced, when it cannot. */
  readonly refused: { readonly code: string; readonly message: string } | undefined
  /** The old record, for comparing what is served. */
  readonly source: OldExperiment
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
  readonly code: 'EXPERIMENT_UNREADABLE' | 'DUPLICATE_RECORD'
  /** Whether the record is the one in `archive.json`. */
  readonly inArchive: boolean
  readonly reason: string
}

/** What one old instance converts to. */
export interface ConvertedInstance {
  readonly experiments: readonly ConvertedExperiment[]
  readonly skipped: readonly SkippedExperiment[]
  /** Notes about the instance as a whole. */
  readonly warnings: readonly string[]
}

const EQUAL_WARNINGS: Record<EqualReason, string> = {
  noTable: 'no splits were stored: the old library ran an equal split, which is carried',
  startsWithZero:
    'the stored splits start with 0, so the old library did not use them: it really ran an equal split, which is carried',
  otherLength:
    'the stored splits are not one per arm: the old library ran an equal split, which is carried',
}

type Assignment = Pick<ConvertedExperiment, 'seed' | 'counts' | 'refused'>

/** The seed and counts that reproduce the old assignment, or why none do. */
function assignmentOf(old: OldExperiment, seed: number | null, warnings: string[]): Assignment {
  const refuse = (code: string, message: string): Assignment => ({
    seed: null,
    counts: null,
    refused: { code, message },
  })
  if (seed === null) {
    return refuse('SEED_NOT_CARRIED', 'the stored hashSeed is not a number')
  }
  const result = oldCounts(1 + old.variations.length, old.splits)
  if (!result.ok) return refuse('SPLITS_NOT_CARRIED', result.message)
  if (result.equal !== undefined) warnings.push(EQUAL_WARNINGS[result.equal])
  return { seed, counts: result.counts, refused: undefined }
}

/** Two tags of one arm that are now one locale, with different payloads, cannot both be served. */
function collisionOf(collisions: readonly string[]): Partial<Assignment> {
  if (collisions.length === 0) return {}
  return {
    seed: null,
    counts: null,
    refused: {
      code: 'LOCALES_COLLIDE',
      message: `locale tags that are now one locale were served different payloads: ${collisions.join(', ')}`,
    },
  }
}

/** A label without control characters, or `undefined` when nothing is left. */
function labelOf(title: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const label = title.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  return label === '' ? undefined : label
}

interface ArmLocales {
  readonly locales: Map<string, JsonValue>
  /** Tags whose serving changes: not in canonical form, or with no region (they now also serve regions). */
  readonly changed: string[]
  /** Two tags that are one locale and were served different payloads. */
  readonly collisions: string[]
}

/**
 * The overlays of one arm, taken from what users were served: the old library stored each finished
 * translated payload and served exactly that.
 */
function localesOf(old: OldExperiment, arm: OldArm, name: string, warnings: string[]): ArmLocales {
  const locales = new Map<string, JsonValue>()
  const changed: string[] = []
  const collisions: string[] = []
  const taken = new Map<string, { readonly tag: string; readonly served: JsonValue }>()
  const served = old.served[arm.key] ?? {}
  // The old library asked for no translation when the locale was empty.
  const tags = Object.keys(served)
    .filter((tag) => tag !== '')
    .sort()
  for (const tag of tags) {
    const payload = served[tag] as JsonValue
    const wanted = localeOf(tag)
    if (wanted === undefined) {
      warnings.push(
        `arm '${name}': a locale tag is not well-formed, or is over 35 characters, and its translations were not carried`,
      )
      continue
    }
    if (payload === null) {
      warnings.push(
        `arm '${name}', locale ${wanted}: the old library served nothing for it, which cannot be carried`,
      )
      continue
    }
    const first = taken.get(wanted)
    if (first !== undefined) {
      if (!isDeepStrictEqual(first.served, payload)) {
        collisions.push(`'${first.tag}' and '${tag}' (arm '${name}')`)
      }
    } else {
      taken.set(wanted, { tag, served: payload })
      const overlay = overlayFor(arm.data, payload)
      if (overlay === undefined) {
        warnings.push(
          `arm '${name}', locale ${wanted}: the translated payload lacks a key the base payload has, so no overlay can express it: it was not carried`,
        )
        continue
      }
      locales.set(wanted, overlay)
    }
    if (wanted !== tag || new Intl.Locale(wanted).region === undefined) changed.push(tag)
  }
  const unserved = (old.texts[arm.key] ?? []).filter((tag) => !Object.hasOwn(served, tag))
  if (unserved.length > 0) {
    warnings.push(
      `arm '${name}': ${unserved.sort().join(', ')} had texts but no finished translation, so the old library never served them: not imported`,
    )
  }
  return { locales, changed, collisions }
}

/** The library's limit on the bytes of a document, as it is by default. */
export const MOST_DOCUMENT_BYTES = 1_048_576

/** The library's limit on payload values across the locales of the experiments not archived. */
export const MAX_LOCALE_PAYLOAD_VALUES = 500_000

/** The fewest bytes one overlay takes in a document: `"ab":0,`. */
const LEAST_OVERLAY_BYTES = 7

/** How many members and elements `root` holds at every depth, as the library counts them. */
function valuesIn(root: unknown): number {
  let count = 0
  const stack = [root]
  while (stack.length > 0) {
    const value = stack.pop()
    if (typeof value !== 'object' || value === null) continue
    for (const child of Object.values(value)) {
      count += 1
      stack.push(child)
    }
  }
  return count
}

/** The payload values one arm's overlays multiply its payload into; an empty overlay adds none. */
export function localeValues(data: unknown, overlays: Iterable<unknown>): number {
  let count = 0
  for (const overlay of overlays) {
    if (!isTree(overlay) || Object.keys(overlay).length > 0) count += 1
  }
  return count === 0 ? 0 : valuesIn(data) * count
}

/** The tags whose overlays one experiment would get, for every arm. */
interface Expansion {
  readonly arms: readonly { readonly arm: OldArm; readonly locales: ReadonlyMap<string, unknown> }[]
  readonly tags: readonly string[]
  readonly archived: boolean
}

/**
 * Takes an experiment's overlays into the instance's count, or says they do not fit and counts
 * nothing of them.
 */
type Fits = (old: OldExperiment, more: Expansion) => boolean

/**
 * Counts what an instance's experiments would come to before any overlay is filled in: a small old
 * file can name many arms and many locales, and each pair becomes an overlay.
 */
function budget(): Fits {
  let values = 0
  let bytes = 0
  return (old, { arms, tags, archived }) => {
    // The proof asks every arm for every tag the old store served, carried or not.
    const asked = new Set(Object.values(old.served).flatMap((byTag) => Object.keys(byTag)))
    let moreValues = 0
    let moreBytes = arms.length * asked.size * LEAST_OVERLAY_BYTES
    for (const { arm, locales } of arms) {
      // A missing locale of an object is `{}`; of anything else, the whole payload again.
      const repeated = isTree(arm.data) ? 0 : tags.length - locales.size
      if (repeated > 0) moreBytes += repeated * Buffer.byteLength(JSON.stringify(arm.data))
      if (archived) continue
      // A repeated payload is an overlay like any other.
      moreValues += localeValues(arm.data, locales.values())
      if (repeated > 0) moreValues += valuesIn(arm.data) * repeated
    }
    if (
      values + moreValues > MAX_LOCALE_PAYLOAD_VALUES ||
      bytes + moreBytes > MOST_DOCUMENT_BYTES
    ) {
      return false
    }
    values += moreValues
    bytes += moreBytes
    return true
  }
}

/** Why one experiment is not imported. */
const OVER_LIMIT = {
  seed: null,
  counts: null,
  refused: {
    code: 'DOCUMENT_TOO_LARGE',
    message:
      'its translations do not fit one document: they would multiply past 500,000 payload values across locales, or past 1 MiB',
  },
}

/** The old library served the live experiment from `index.json`, under the name-id it named. */
const isServed = (old: OldExperiment, activeKey: string | null): boolean =>
  !old.inArchive && activeKey === old.key

/** The state an old experiment was in, from where it was filed and what the instance index named. */
function stateOf(old: OldExperiment, activeKey: string | null): OldState {
  if (old.inArchive) return 'archived'
  if (isServed(old, activeKey)) return 'live'
  return old.activations.length > 0 || old.activatedAt !== undefined ? 'stopped' : 'draft'
}

function convertExperiment(
  old: OldExperiment,
  activeKey: string | null,
  seed: number | null,
  made: MadeKey,
  nowIso: string,
  /** Undefined for a record `--skip` leaves out: it gets no overlays and counts for nothing. */
  fits: Fits | undefined,
): ConvertedExperiment {
  const warnings: string[] = []
  if (made.suffixed) {
    warnings.push(
      `another experiment of the instance already has the key '${made.plain}': this one became '${made.key}'`,
    )
  }

  const oldArms = [old.control, ...old.variations]
  const names = uniqueKeys(oldArms.map((arm) => arm.name))
  const arms: ArmMap[] = []
  const converted = oldArms.map((arm, i) => {
    const name = names[i] as MadeKey
    arms.push({ oldName: arm.name, oldId: arm.id, oldKey: arm.key, newName: name.key })
    if (name.suffixed) {
      warnings.push(`two arms make the key '${name.plain}': one became '${name.key}'`)
    }
    return { arm, name: name.key, ...localesOf(old, arm, name.key, warnings) }
  })

  // The arms of an experiment must cover the same locales; an arm with no translation for a locale
  // served its base payload in the old library, which is what an empty overlay means.
  const carried = [...new Set(converted.flatMap((entry) => [...entry.locales.keys()]))].sort()
  const plan = planHistory(old, isServed(old, activeKey), nowIso)
  const expansion = { arms: converted, tags: carried, archived: plan.finalState === 'archived' }
  // One that is refused anyway is not built, so it takes no room from one that can be.
  const assigned: string[] = []
  const refusal = {
    ...assignmentOf(old, seed, assigned),
    ...collisionOf(converted.flatMap((entry) => entry.collisions)),
  }
  const built = fits !== undefined && refusal.refused === undefined
  const over = built && !fits(old, expansion)
  const tags = !built || over ? [] : carried
  const inputs = converted.map((entry): ArmInput<JsonValue> => {
    const missing = tags.filter((tag) => !entry.locales.has(tag))
    if (missing.length > 0) {
      warnings.push(
        `arm '${entry.name}' had no translation for ${missing.join(', ')}: it serves its base payload there, as before`,
      )
    }
    const locales = Object.fromEntries(
      tags.map((tag) => [tag, entry.locales.get(tag) ?? unchanged(entry.arm.data)]),
    )
    return {
      name: entry.name,
      data: entry.arm.data,
      ...(tags.length === 0 ? {} : { locales }),
    }
  })

  const neverLive = !plan.entries.some((entry) => entry.change === 'activate')
  if (plan.finalState === 'stopped' && neverLive) {
    warnings.push(
      'it was never live, but it was archived and unarchived, and an unarchived experiment is stopped: it arrives stopped, not as a draft',
    )
  }

  warnings.push(...assigned)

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
    ...refusal,
    ...(over ? OVER_LIMIT : {}),
    source: old,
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
export function convertInstance(
  old: OldInstance,
  nowIso: string,
  isSkipped: (key: string, inArchive: boolean) => boolean = () => false,
): ConvertedInstance {
  const warnings: string[] = []
  const skipped: SkippedExperiment[] = old.unreadable.map((entry) => ({
    oldKey: entry.key,
    inArchive: entry.inArchive,
    code: 'EXPERIMENT_UNREADABLE',
    reason: entry.reason,
  }))
  const seen = new Set<string>()
  const kept: OldExperiment[] = []
  const ordered = [...old.experiments].sort(
    (a, b) => compare(a.key, b.key) || Number(a.inArchive) - Number(b.inArchive),
  )
  for (const experiment of ordered) {
    if (seen.has(experiment.key)) {
      skipped.push({
        oldKey: experiment.key,
        inArchive: experiment.inArchive,
        code: 'DUPLICATE_RECORD',
        reason:
          'the same name-id is filed in both index.json and archive.json: only the index.json one is imported',
      })
      continue
    }
    seen.add(experiment.key)
    kept.push(experiment)
  }
  const names = uniqueKeys(kept.map((experiment) => experiment.name))
  const fits = budget()
  const experiments = new Array<ConvertedExperiment>(kept.length)
  // The live one is offered the limits first, so that no experiment nobody is in can crowd it out.
  const liveFirst = [...kept.entries()].sort(
    ([, a], [, b]) => Number(isServed(b, old.activeKey)) - Number(isServed(a, old.activeKey)),
  )
  for (const [i, experiment] of liveFirst) {
    experiments[i] = convertExperiment(
      experiment,
      old.activeKey,
      old.seed,
      names[i] as MadeKey,
      nowIso,
      isSkipped(experiment.key, experiment.inArchive) ? undefined : fits,
    )
  }
  const changed = [...new Set(experiments.flatMap((experiment) => experiment.localeChanges))].sort()
  if (changed.length > 0) {
    warnings.push(
      `locales ${changed.join(', ')}: the old library matched the requested locale to a stored tag exactly; OpenChameleon matches canonical tags (an underscore read as a hyphen) and falls back from a region to its language (es-MX now gets an es overlay, en-US matches a stored en-us), so check what is served for these tags`,
    )
  }
  if (old.activeKey !== null && !old.experiments.some((entry) => entry.key === old.activeKey)) {
    warnings.push('the instance index names a live experiment that is not in it')
  }
  return { experiments, skipped, warnings }
}
