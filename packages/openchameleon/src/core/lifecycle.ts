import { ALGORITHM_VERSION } from './bucket.js'
import { assertValidDocument, armsCoverSameLocales, FORMAT_VERSION } from './document.js'
import type {
  DocumentOptions,
  Notes,
  StoredArm,
  StoredDocument,
  StoredExperiment,
} from './document.js'
import { isNonEmptyText } from './names.js'
import { NotFoundError, ValidationError } from './errors.js'
import { applyChange, replayHistory } from './history.js'
import type { ExperimentState, ExperimentView, HistoryEntry } from './history.js'
import { isPlainObject } from './json.js'
import type { JsonValue } from './json.js'
import { countsToPercentages, percentagesToCounts } from './splits.js'

/** Who made a change and when. The caller supplies both; nothing here reads a clock. */
export interface ChangeMeta {
  /** ISO 8601 in UTC with milliseconds. */
  readonly at: string
  readonly operator?: string
}

/** A document with no experiments, the starting point of an instance's first `createExperiment`. */
export const EMPTY_DOCUMENT: StoredDocument = Object.freeze({
  formatVersion: FORMAT_VERSION,
  experiments: Object.freeze([]),
})

export interface CreateInput {
  readonly name: string
  readonly label?: string
  readonly notes?: Notes
  /** What the ids identify; `user` when absent. */
  readonly unit?: string
  /**
   * A whole number from 0 to 4,294,967,295, drawn by the caller. Required unless `continueFrom` is
   * given, and then refused: the new experiment takes the earlier one's seed.
   */
  readonly seed?: number
  /** The name of an earlier experiment on the instance, in any state, whose seed and counts this one copies. */
  readonly continueFrom?: string
  readonly control: StoredArm
  readonly variations: readonly StoredArm[]
  /**
   * Whole-number percentages, control first, summing to 100. Required unless `continueFrom` is
   * given, and then left out: the counts are the earlier experiment's.
   */
  readonly splits?: readonly number[] | undefined
}

export interface UpdateInput {
  readonly control?: StoredArm
  readonly variations?: readonly StoredArm[]
  readonly label?: string
  /** Replaces all the notes; `{}` removes them. */
  readonly notes?: Notes
  /** Whole-number percentages, control first; or exactly the stored split, which changes nothing. */
  readonly splits?: readonly number[]
}

function entry(change: HistoryEntry['change'], revision: number, meta: ChangeMeta): HistoryEntry {
  return meta.operator === undefined
    ? { change, at: meta.at, revision }
    : { change, at: meta.at, revision, operator: meta.operator }
}

function find(document: StoredDocument, name: string): number {
  const index = document.experiments.findIndex((experiment) => experiment.name === name)
  if (index === -1) throw new NotFoundError('NOT_FOUND', 'there is no experiment with that name')
  return index
}

/** The derived view of a stored experiment. A document that passed validation always replays. */
export function viewOf(experiment: StoredExperiment): ExperimentView {
  const replay = replayHistory(experiment.history)
  if (!replay.ok) throw new RangeError(`the history does not replay: ${replay.problem.message}`)
  return replay.view
}

function replaced(
  document: StoredDocument,
  index: number,
  next: StoredExperiment | null,
  limits: DocumentOptions,
): StoredDocument {
  const experiments = [...document.experiments]
  if (next === null) experiments.splice(index, 1)
  else experiments[index] = next
  return assertValidDocument({ formatVersion: FORMAT_VERSION, experiments }, limits)
}

function appended(
  experiment: StoredExperiment,
  ...entries: readonly HistoryEntry[]
): StoredExperiment {
  return { ...experiment, history: [...experiment.history, ...entries] }
}

function assertLocales(all: readonly StoredArm[]): void {
  if (!armsCoverSameLocales(all)) {
    throw new ValidationError(
      'LOCALES_INCOMPLETE',
      'the arms do not cover the same locales, so they would differ in language',
    )
  }
}

function armNames(experiment: StoredExperiment): readonly string[] {
  return [experiment.control.name, ...experiment.variations.map((arm) => arm.name)]
}

/**
 * What a continuing experiment takes from the earlier one: its seed and stored counts, so every user
 * keeps their arm. Refused (`CONTINUE_FROM_MISMATCH`) when splits are given, or when the unit (`user`
 * when none is given) or the arm names, in order with the control first, differ. A seed given as
 * well is a `RangeError`: the caller draws none.
 */
function carried(
  document: StoredDocument,
  from: string,
  input: CreateInput,
): { readonly seed: number; readonly splits: readonly number[] } {
  const earlier = document.experiments[find(document, from)] as StoredExperiment
  if (input.seed !== undefined) {
    throw new RangeError(
      "a continuing experiment takes the earlier one's seed, so none may be given",
    )
  }
  if (input.splits !== undefined) {
    throw new ValidationError(
      'CONTINUE_FROM_MISMATCH',
      'leave the splits out with continueFrom: they are taken from the earlier experiment',
    )
  }
  const unit = input.unit ?? 'user'
  if (isNonEmptyText(unit) && unit !== earlier.unit) {
    throw new ValidationError(
      'CONTINUE_FROM_MISMATCH',
      `the unit must match the earlier experiment's, or the carried split means nothing: this one buckets ${JSON.stringify(unit)} and the earlier one buckets ${JSON.stringify(earlier.unit)}`,
    )
  }
  const names = [input.control.name, ...input.variations.map((arm) => arm.name)]
  const earlierNames = armNames(earlier)
  if (names.length !== earlierNames.length || names.some((name, i) => name !== earlierNames[i])) {
    throw new ValidationError(
      'CONTINUE_FROM_MISMATCH',
      'the arm names must match the earlier experiment exactly, or users would move',
    )
  }
  return { seed: earlier.seed, splits: earlier.splits }
}

/** The seed and counts of an experiment that continues none. */
function drawn(input: CreateInput): {
  readonly seed: number
  readonly splits: readonly number[]
} {
  // A missing split table is refused like any other bad one.
  const splits = percentagesToCounts(input.splits as readonly number[])
  if (input.seed === undefined) {
    throw new RangeError('a seed is required when the experiment does not continue another')
  }
  return { seed: input.seed, splits }
}

/**
 * Add a new draft at revision 1. Refused when the name is used, in any state. With `continueFrom`
 * the draft copies the named experiment's seed and counts; the earlier experiment may be in any
 * state, and one that is not in the document is `NOT_FOUND`.
 */
export function createExperiment(
  document: StoredDocument,
  input: CreateInput,
  meta: ChangeMeta,
  limits: DocumentOptions = {},
): StoredDocument {
  if (document.experiments.some((experiment) => experiment.name === input.name)) {
    throw new ValidationError('EXPERIMENT_EXISTS', 'an experiment with that name already exists')
  }
  const { seed, splits } =
    input.continueFrom === undefined ? drawn(input) : carried(document, input.continueFrom, input)
  assertLocales([input.control, ...input.variations])
  const created: StoredExperiment = {
    name: input.name,
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.notes === undefined ? {} : { notes: input.notes }),
    unit: input.unit ?? 'user',
    seed,
    algorithmVersion: ALGORITHM_VERSION,
    ...(input.continueFrom === undefined ? {} : { continueFrom: input.continueFrom }),
    splits,
    control: input.control,
    variations: input.variations,
    history: [entry('create', 1, meta)],
  }
  return assertValidDocument(
    { formatVersion: FORMAT_VERSION, experiments: [...document.experiments, created] },
    limits,
  )
}

/** Make a draft or stopped experiment live. Refused while another one is live. */
export function activateExperiment(
  document: StoredDocument,
  name: string,
  meta: ChangeMeta,
  limits: DocumentOptions = {},
): StoredDocument {
  const index = find(document, name)
  const experiment = document.experiments[index] as StoredExperiment
  const view = viewOf(experiment)
  applyChange(view.state, 'activate')
  const other = document.experiments.some(
    (candidate, i) => i !== index && viewOf(candidate).state === 'live',
  )
  if (other) {
    throw new ValidationError(
      'ANOTHER_EXPERIMENT_LIVE',
      'another experiment on the instance is already live',
    )
  }
  assertLocales([experiment.control, ...experiment.variations])
  const activated = appended(experiment, entry('activate', view.revision, meta))
  return replaced(document, index, activated, limits)
}

/**
 * Replace the live experiment `from` with `to` in one new document: `from` goes live to stopped and
 * `to` goes draft or stopped to live, both recording a `swap` entry that names the other, at the same
 * time and with the same operator, and no revision changes. `to` must pass every check an
 * activation makes except "another experiment is live" (the locales). There is no document in
 * between, so no moment serves the default. Refusals: `NOT_FOUND` for either name missing,
 * `INVALID_STATE` for `from` not live or `to` not draft or stopped (including `to` the same as
 * `from`), `LOCALES_INCOMPLETE` for `to`'s arms.
 */
export function swapExperiment(
  document: StoredDocument,
  from: string,
  to: string,
  meta: ChangeMeta,
  limits: DocumentOptions = {},
): StoredDocument {
  const fromIndex = find(document, from)
  const toIndex = find(document, to)
  const first = document.experiments[fromIndex] as StoredExperiment
  const second = document.experiments[toIndex] as StoredExperiment
  const firstView = viewOf(first)
  const secondView = viewOf(second)
  if (firstView.state !== 'live') {
    throw new ValidationError('INVALID_STATE', 'the experiment to swap out is not live')
  }
  if (fromIndex === toIndex) {
    throw new ValidationError('INVALID_STATE', 'an experiment cannot be swapped for itself')
  }
  applyChange(firstView.state, 'swap')
  applyChange(secondView.state, 'swap')
  assertLocales([second.control, ...second.variations])
  const experiments = [...document.experiments]
  experiments[fromIndex] = appended(first, { ...entry('swap', firstView.revision, meta), with: to })
  experiments[toIndex] = appended(second, {
    ...entry('swap', secondView.revision, meta),
    with: from,
  })
  return assertValidDocument({ formatVersion: FORMAT_VERSION, experiments }, limits)
}

function simple(
  change: 'deactivate' | 'archive' | 'unarchive',
): (
  document: StoredDocument,
  name: string,
  meta: ChangeMeta,
  limits?: DocumentOptions,
) => StoredDocument {
  return (document, name, meta, limits = {}) => {
    const index = find(document, name)
    const experiment = document.experiments[index] as StoredExperiment
    const view = viewOf(experiment)
    applyChange(view.state, change)
    const changed = appended(experiment, entry(change, view.revision, meta))
    return replaced(document, index, changed, limits)
  }
}

/** Stop a live experiment; users get the default. */
export const deactivateExperiment = simple('deactivate')

/** Archive a draft or stopped experiment. A live one is refused. */
export const archiveExperiment = simple('archive')

/** Bring an archived experiment back as stopped. */
export const unarchiveExperiment = simple('unarchive')

/** Remove an archived experiment from the document, history included. */
export function deleteExperiment(
  document: StoredDocument,
  name: string,
  limits: DocumentOptions = {},
): StoredDocument {
  const index = find(document, name)
  applyChange(viewOf(document.experiments[index] as StoredExperiment).state, 'delete')
  return replaced(document, index, null, limits)
}

/** True when two JSON values hold the same data, object key order ignored. Walks without recursion. */
export function jsonEqual(left: JsonValue, right: JsonValue): boolean {
  const stack: [JsonValue, JsonValue][] = [[left, right]]
  while (stack.length > 0) {
    const [a, b] = stack.pop() as [JsonValue, JsonValue]
    if (a === b) continue
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
    if (Array.isArray(a) !== Array.isArray(b)) return false
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false
      a.forEach((item, i) => stack.push([item, b[i] as JsonValue]))
      continue
    }
    const x = a as { readonly [key: string]: JsonValue }
    const y = b as { readonly [key: string]: JsonValue }
    const keys = Object.keys(x)
    if (keys.length !== Object.keys(y).length) return false
    for (const key of keys) {
      if (!Object.hasOwn(y, key)) return false
      stack.push([x[key] as JsonValue, y[key] as JsonValue])
    }
  }
  return true
}

function armData(arm: StoredArm): JsonValue {
  return { data: arm.data, locales: arm.locales ?? {} }
}

function sameArm(a: StoredArm, b: StoredArm, withName: boolean): boolean {
  return (!withName || a.name === b.name) && jsonEqual(armData(a), armData(b))
}

function sameArms(a: readonly StoredArm[], b: readonly StoredArm[], withName: boolean): boolean {
  return a.length === b.length && a.every((arm, i) => sameArm(arm, b[i] as StoredArm, withName))
}

/** Whether `given` holds the notes already there, key order ignored. Anything odd counts as a change, so that it is refused. */
function sameNotes(held: Notes | undefined, given: Notes): boolean {
  return given !== null && isPlainObject(given) && jsonEqual(held ?? {}, given)
}

function refusedLive(): ValidationError {
  return new ValidationError(
    'LIVE_CHANGE_REFUSED',
    'only a draft that has never been live, and was not created with continueFrom, may change its split table or arms; each change moves users, so make a new experiment',
  )
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return Array.isArray(a) && a.length === b.length && b.every((n, i) => a[i] === n)
}

/**
 * Change an experiment. `control` and `variations` fix payloads and overlays (variations matched by
 * name) and raise the revision. A draft that has never been live, and was not created with
 * `continueFrom`, may also change its split table and arms: when it gives `splits`, `variations`
 * is the whole new list. A change of the label or the notes alone is allowed in every state and
 * keeps the revision. A change that leaves every value as stored returns the same document.
 */
export function updateExperiment(
  document: StoredDocument,
  name: string,
  changes: UpdateInput,
  meta: ChangeMeta,
  limits: DocumentOptions = {},
): StoredDocument {
  const index = find(document, name)
  const experiment = document.experiments[index] as StoredExperiment
  const view = viewOf(experiment)
  const state: ExperimentState = view.state
  const content =
    changes.control !== undefined ||
    changes.variations !== undefined ||
    changes.splits !== undefined
  if (content) applyChange(state, 'update')
  const reshape = state === 'draft' && experiment.continueFrom === undefined

  let control = experiment.control
  let variations = experiment.variations
  let splits = experiment.splits
  if (changes.splits !== undefined) {
    // The splits a result shows need not be whole percentages (50.01). Handed back, they change nothing.
    splits = sameNumbers(changes.splits, countsToPercentages(experiment.splits))
      ? experiment.splits
      : percentagesToCounts(changes.splits)
    if (!reshape && !sameNumbers(splits, experiment.splits)) throw refusedLive()
  }
  if (changes.control !== undefined) {
    if (!reshape && changes.control.name !== experiment.control.name) throw refusedLive()
    control = changes.control
  }
  if (changes.variations !== undefined) {
    if (reshape && changes.splits !== undefined) {
      variations = changes.variations
    } else {
      const next = [...variations]
      for (const given of changes.variations) {
        const at = next.findIndex((arm) => arm.name === given.name)
        if (at === -1) {
          if (!reshape) throw refusedLive()
          throw new ValidationError(
            'INVALID_SPLIT_TABLE',
            'an arm added without a split table has no share: give the new splits too',
          )
        }
        next[at] = given
      }
      variations = next
    }
  }
  assertLocales([control, ...variations])

  const stored = [experiment.control, ...experiment.variations]
  const proposed = [control, ...variations]
  const contentChanged = reshape
    ? !sameArms(stored, proposed, true) || !sameNumbers(splits, experiment.splits)
    : !sameArms(stored, proposed, false)
  const labelChanged = changes.label !== undefined && changes.label !== experiment.label
  const notesChanged = changes.notes !== undefined && !sameNotes(experiment.notes, changes.notes)
  if (!contentChanged && !labelChanged && !notesChanged) return document

  const entries: HistoryEntry[] = []
  const revision = contentChanged ? view.revision + 1 : view.revision
  if (contentChanged) entries.push(entry('update', revision, meta))
  if (labelChanged) entries.push(entry('label', revision, meta))
  if (notesChanged) entries.push(entry('notes', revision, meta))
  const next: StoredExperiment = {
    ...experiment,
    ...(labelChanged ? { label: changes.label as string } : {}),
    ...(notesChanged ? { notes: changes.notes as Notes } : {}),
    control,
    variations,
    splits,
    history: [...experiment.history, ...entries],
  }
  return replaced(document, index, next, limits)
}
