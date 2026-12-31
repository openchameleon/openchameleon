import { ALGORITHM_VERSION, MAX_SEED, isSeed } from './bucket.js'
import { InvalidSplitTableError, ValidationError } from './errors.js'
import type { ValidationErrorCode } from './errors.js'
import { countValues, freezeJson, stringifyJson } from './json.js'
import type { JsonValue } from './json.js'
import {
  canonicalLocale,
  isNonEmptyText,
  isNoteText,
  isTextWithoutControls,
  isValidName,
  MAX_NOTE_LENGTH,
  MAX_NOTES,
} from './names.js'
import { replayDocument } from './history.js'
import { isEmptyOverlay } from './overlay.js'
import type { HistoryChange, HistoryEntry } from './history.js'
import { HISTORY_CHANGES } from './history.js'
import { assertValidCounts } from './splits.js'

export { HISTORY_CHANGES }
export type { HistoryChange, HistoryEntry }

/** The document format this library reads and writes. */
export const FORMAT_VERSION = 2

/** The default `maxDocumentBytes`: 1 MiB. */
export const DEFAULT_MAX_DOCUMENT_BYTES = 1_048_576

/**
 * The default `maxLocaleValues`: the most payload values across a document's locales. A server
 * builds, checks and keeps a merged payload per arm and locale, so this bounds the time and memory a
 * document takes to load.
 */
export const DEFAULT_MAX_LOCALE_VALUES = 500_000

/** One arm: its name, its base payload and its locale overlays. */
export interface StoredArm {
  readonly name: string
  readonly data: JsonValue
  /** Locale tag, exactly as given, to the overlay for that tag. */
  readonly locales?: { readonly [tag: string]: JsonValue }
}

/** Short texts about an experiment, for people and tools: never read when serving. */
export type Notes = { readonly [key: string]: string }

/** One experiment as stored. State and revision are not here: they come from the history. */
export interface StoredExperiment {
  readonly name: string
  readonly label?: string
  /** Absent when there are none. */
  readonly notes?: Notes
  readonly unit: string
  /** A whole number from 0 to 4,294,967,295: the hash seed of every assignment. */
  readonly seed: number
  readonly algorithmVersion: number
  /** Bucket counts, one per arm with the control first, summing to 10,000. */
  readonly splits: readonly number[]
  readonly control: StoredArm
  readonly variations: readonly StoredArm[]
  readonly continueFrom?: string
  readonly history: readonly HistoryEntry[]
}

/** One instance's document: deep-frozen, and every field checked by the rules that need no replay. */
export interface StoredDocument {
  readonly formatVersion: typeof FORMAT_VERSION
  readonly experiments: readonly StoredExperiment[]
}

/** The rule a document broke. */
export type DocumentRule =
  | 'size'
  | 'encoding'
  | 'json'
  | 'forbiddenKey'
  | 'formatVersion'
  | 'structure'
  | 'name'
  | 'label'
  | 'notes'
  | 'unit'
  | 'operator'
  | 'locale'
  | 'duplicateExperiment'
  | 'duplicateArm'
  | 'seed'
  | 'algorithmVersion'
  | 'splits'
  | 'history'
  | 'liveExperiments'
  | 'liveLocales'
  | 'mergedSize'

/**
 * What was wrong with a document. `path` is where (`experiments[2].splits`, with indexes and the
 * document's own field names only) and `message` states the rule. Neither ever holds text from the
 * document: not a payload, a name, a label or a key.
 */
export interface DocumentProblem {
  readonly rule: DocumentRule
  readonly path: string
  /** What is wrong with a stored document, and what still works on it. */
  readonly message: string
  /** Said instead by a refused write, where more ways out work. */
  readonly writeMessage?: string
}

export type ParseResult =
  | { readonly ok: true; readonly document: StoredDocument }
  | { readonly ok: false; readonly problem: DocumentProblem }

export interface DocumentOptions {
  /** The size ceiling in bytes. Defaults to {@link DEFAULT_MAX_DOCUMENT_BYTES}. */
  readonly maxDocumentBytes?: number
  /** The payload values allowed across locales. Defaults to {@link DEFAULT_MAX_LOCALE_VALUES}. */
  readonly maxLocaleValues?: number
}

/** Both limits of a document, checked and filled in. */
export type DocumentLimits = Readonly<Required<DocumentOptions>>

const AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/

/** True when `value` is `YYYY-MM-DDTHH:mm:ss.sssZ` and names a real calendar time. */
function isInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = AT_PATTERN.exec(value)
  if (match === null) return false
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (daysInMonth as number) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59
  )
}

/** Thrown inside the checks and caught at their entry; never leaves this file. */
class Refusal {
  readonly problem: DocumentProblem

  constructor(problem: DocumentProblem) {
    this.problem = problem
  }
}

function refuse(rule: DocumentRule, path: string, message: string, writeMessage?: string): never {
  throw new Refusal({
    rule,
    path,
    message,
    ...(writeMessage === undefined ? {} : { writeMessage }),
  })
}

type Obj = { readonly [key: string]: JsonValue }

function isObj(value: JsonValue | undefined): value is Obj {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
}

function isArr(value: JsonValue | undefined): value is readonly JsonValue[] {
  return Array.isArray(value)
}

function object(value: JsonValue | undefined, path: string): Obj {
  if (!isObj(value)) refuse('structure', path, 'must be an object')
  return value
}

function array(value: JsonValue | undefined, path: string): readonly JsonValue[] {
  if (!isArr(value)) refuse('structure', path, 'must be an array')
  return value
}

/** An experiment's arms, control first. */
function arms(experiment: StoredExperiment): readonly StoredArm[] {
  return [experiment.control, ...experiment.variations]
}

/** True when every arm has overlays for exactly the same locales (spelling ignored). */
export function armsCoverSameLocales(all: readonly StoredArm[]): boolean {
  const tags = (arm: StoredArm): string[] =>
    Object.keys(arm.locales ?? {})
      .map((tag) => canonicalLocale(tag) as string)
      .sort()
  const first = tags(all[0] as StoredArm).join('\n')
  return all.every((arm) => tags(arm).join('\n') === first)
}

/** The values in each arm's payload times its overlays that have keys, summed over the arms. */
function localePayloadValues(experiment: StoredExperiment): number {
  return arms(experiment).reduce((sum, arm) => {
    const overlays = Object.values(arm.locales ?? {}).filter((o) => !isEmptyOverlay(o)).length
    return overlays === 0 ? sum : sum + countValues(arm.data) * overlays
  }, 0)
}

function checkHistoryEntry(raw: JsonValue | undefined, path: string): HistoryEntry {
  const entry = object(raw, path)
  const change = entry.change
  if (typeof change !== 'string' || !(HISTORY_CHANGES as readonly string[]).includes(change)) {
    refuse('history', `${path}.change`, `must be one of ${HISTORY_CHANGES.join(', ')}`)
  }
  const at = entry.at
  if (!isInstant(at)) {
    refuse('history', `${path}.at`, 'must be an ISO 8601 UTC time with milliseconds')
  }
  const revision = entry.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    refuse('history', `${path}.revision`, 'must be a positive integer')
  }
  const out: {
    change: HistoryChange
    at: string
    revision: number
    with?: string
    operator?: string
  } = { change: change as HistoryChange, at, revision }
  if (change === 'swap') {
    if (!isValidName(entry.with)) {
      refuse('history', `${path}.with`, 'a swap must name the other experiment, with a valid name')
    }
    out.with = entry.with
  } else if (entry.with !== undefined) {
    refuse('history', `${path}.with`, 'only a swap names another experiment')
  }
  if (entry.operator !== undefined) {
    if (!isNonEmptyText(entry.operator)) {
      refuse('operator', `${path}.operator`, 'must be non-empty text with no control characters')
    }
    out.operator = entry.operator
  }
  return Object.freeze(out)
}

function checkArm(raw: JsonValue | undefined, path: string): StoredArm {
  const arm = object(raw, path)
  if (!isValidName(arm.name)) {
    refuse('name', `${path}.name`, 'a variation name breaks the name grammar')
  }
  if (arm.data === undefined) refuse('structure', `${path}.data`, 'is required')
  const out: { name: string; data: JsonValue; locales?: { [tag: string]: JsonValue } } = {
    name: arm.name,
    data: arm.data,
  }
  if (arm.locales !== undefined) {
    const locales = object(arm.locales, `${path}.locales`)
    const seen = new Set<string>()
    for (const tag of Object.keys(locales)) {
      const canonical = canonicalLocale(tag)
      if (canonical === null) {
        refuse(
          'locale',
          `${path}.locales`,
          'a locale tag is not well-formed or has more than 35 characters',
        )
      }
      if (seen.has(canonical)) {
        refuse(
          'locale',
          `${path}.locales`,
          'two locale tags are the same tag in different spelling',
        )
      }
      seen.add(canonical)
    }
    out.locales = locales as { [tag: string]: JsonValue }
  }
  return Object.freeze(out)
}

/** The notes, or `undefined` for none: an empty object is stored as no field. */
function checkNotes(raw: JsonValue | undefined, path: string): Notes | undefined {
  if (raw === undefined) return undefined
  const rule = `must be at most ${MAX_NOTES} notes, each a name other than constructor or prototype with 1 to ${MAX_NOTE_LENGTH} characters of text and no control character but line breaks`
  if (!isObj(raw)) refuse('notes', path, rule)
  const entries = Object.entries(raw)
  if (entries.length === 0) return undefined
  if (entries.length > MAX_NOTES) refuse('notes', path, rule)
  if (!entries.every(([key, value]) => isValidName(key) && isNoteText(value))) {
    refuse('notes', path, rule)
  }
  return raw as Notes
}

function checkExperiment(raw: JsonValue | undefined, path: string): StoredExperiment {
  const exp = object(raw, path)
  if (!isValidName(exp.name)) {
    refuse('name', `${path}.name`, 'an experiment name breaks the name grammar')
  }
  if (exp.label !== undefined && !isTextWithoutControls(exp.label)) {
    refuse('label', `${path}.label`, 'must be text with no control characters')
  }
  const notes = checkNotes(exp.notes, `${path}.notes`)
  if (!isNonEmptyText(exp.unit)) {
    refuse('unit', `${path}.unit`, 'must be non-empty text with no control characters')
  }
  if (!isSeed(exp.seed)) {
    refuse('seed', `${path}.seed`, `must be a whole number from 0 to ${MAX_SEED}`)
  }
  if (exp.algorithmVersion !== ALGORITHM_VERSION) {
    refuse(
      'algorithmVersion',
      `${path}.algorithmVersion`,
      `must be ${ALGORITHM_VERSION}, the only version known`,
    )
  }
  const control = checkArm(exp.control, `${path}.control`)
  const variations = array(exp.variations, `${path}.variations`).map((arm, i) =>
    checkArm(arm, `${path}.variations[${i}]`),
  )
  const armNames = new Set<string>()
  for (const arm of [control, ...variations]) {
    if (armNames.has(arm.name)) {
      refuse('duplicateArm', `${path}.variations`, 'two variations of one experiment share a name')
    }
    armNames.add(arm.name)
  }
  const splits = array(exp.splits, `${path}.splits`)
  try {
    assertValidCounts(splits as readonly number[])
  } catch (error) {
    if (!(error instanceof InvalidSplitTableError)) throw error
    refuse('splits', `${path}.splits`, error.message)
  }
  if (splits.length !== variations.length + 1) {
    refuse('splits', `${path}.splits`, 'there must be one count per arm, the control first')
  }
  if (exp.continueFrom !== undefined && !isValidName(exp.continueFrom)) {
    refuse('name', `${path}.continueFrom`, 'a continueFrom name breaks the name grammar')
  }
  const history = array(exp.history, `${path}.history`).map((entry, i) =>
    checkHistoryEntry(entry, `${path}.history[${i}]`),
  )
  const out: {
    name: string
    label?: string
    notes?: Notes
    unit: string
    seed: number
    algorithmVersion: number
    splits: readonly number[]
    control: StoredArm
    variations: readonly StoredArm[]
    continueFrom?: string
    history: readonly HistoryEntry[]
  } = {
    name: exp.name,
    unit: exp.unit,
    seed: exp.seed,
    algorithmVersion: ALGORITHM_VERSION,
    splits: Object.freeze([...(splits as readonly number[])]),
    control,
    variations: Object.freeze(variations),
    history: Object.freeze(history),
  }
  if (exp.label !== undefined) out.label = exp.label
  if (notes !== undefined) out.notes = notes
  if (exp.continueFrom !== undefined) out.continueFrom = exp.continueFrom
  return Object.freeze(out)
}

/** Why a format other than this library's is refused, or `null` when the format is this one. */
function otherFormat(version: number): string | null {
  if (version > FORMAT_VERSION) return 'is newer than this library reads: upgrade openchameleon'
  if (version < FORMAT_VERSION) {
    return "is older than this library reads: move the document out of the store's folder, keep it, and create its experiments again under new names (or import them again from aws-chameleon)"
  }
  return null
}

/**
 * Check a value against every rule of document format 2 that needs no replay of the history, and
 * return the frozen document it describes. Fields the format does not know are dropped. Never
 * throws for bad input.
 */
export function validateDocument(raw: unknown, options: DocumentOptions = {}): ParseResult {
  const { maxLocaleValues } = checkedLimits(options)
  // Another format is reported as such even when the rest of it breaks this format's rules, so the
  // caller can tell "another release wrote this" from "this document is broken".
  if (typeof raw === 'object' && raw !== null && Object.hasOwn(raw, 'formatVersion')) {
    const version = (raw as { readonly formatVersion?: unknown }).formatVersion
    if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 1) {
      const message = otherFormat(version)
      if (message !== null) {
        return { ok: false, problem: { rule: 'formatVersion', path: 'formatVersion', message } }
      }
    }
  }
  const frozen = freezeJson(raw)
  if (!frozen.ok) {
    const { reason, path } = frozen.failure
    return {
      ok: false,
      problem:
        reason === 'forbiddenKey'
          ? {
              rule: 'forbiddenKey',
              path,
              message: 'an object has a forbidden key (__proto__, constructor or prototype)',
            }
          : { rule: 'json', path, message: 'a value is not plain JSON data' },
    }
  }
  try {
    const doc = object(frozen.value, '')
    const version = doc.formatVersion
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      refuse('structure', 'formatVersion', 'must be a positive integer')
    }
    const names = new Set<string>()
    const experiments = array(doc.experiments, 'experiments').map((raw, i) => {
      const experiment = checkExperiment(raw, `experiments[${i}]`)
      if (names.has(experiment.name)) {
        refuse('duplicateExperiment', `experiments[${i}].name`, 'two experiments share a name')
      }
      names.add(experiment.name)
      return experiment
    })
    const replay = replayDocument(experiments)
    if (!replay.ok) {
      refuse(
        'history',
        `experiments[${replay.index}].${replay.problem.path}`,
        replay.problem.message,
      )
    }
    const localeValues = experiments.reduce(
      (sum, experiment, i) =>
        replay.views[i]?.state === 'archived' ? sum : sum + localePayloadValues(experiment),
      0,
    )
    if (localeValues > maxLocaleValues) {
      const over = `the locales would multiply the payloads into ${localeValues} payload values, over the limit of ${maxLocaleValues}`
      const raise = `raise maxLocaleValues in code on every server and tool that uses this store (the openchameleon command is capped at ${DEFAULT_MAX_LOCALE_VALUES})`
      // Every management call reads first, so only a higher limit helps a stored document.
      refuse(
        'mergedSize',
        '',
        `${over}: ${raise}`,
        `${over}: use fewer locales or smaller payloads, archive old experiments, or ${raise}`,
      )
    }
    let live = -1
    replay.views.forEach((view, i) => {
      if (view.state !== 'live') return
      if (live !== -1) {
        refuse('liveExperiments', `experiments[${i}]`, 'more than one experiment is live')
      }
      live = i
      if (!armsCoverSameLocales(arms(experiments[i] as StoredExperiment))) {
        refuse(
          'liveLocales',
          `experiments[${i}]`,
          'the arms of a live experiment do not cover the same locales',
        )
      }
    })
    return {
      ok: true,
      document: Object.freeze({
        formatVersion: FORMAT_VERSION,
        experiments: Object.freeze(experiments),
      }),
    }
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, problem: error.problem }
    throw error
  }
}

function checkedLimit(option: keyof DocumentOptions, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${option} must be a positive integer`)
  }
  return value
}

/** The limit options, checked: each a positive integer, its default when absent. */
export function checkedLimits(options: DocumentOptions = {}): DocumentLimits {
  const { maxDocumentBytes, maxLocaleValues } = options
  return Object.freeze({
    maxDocumentBytes: checkedLimit(
      'maxDocumentBytes',
      maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES,
    ),
    maxLocaleValues: checkedLimit('maxLocaleValues', maxLocaleValues ?? DEFAULT_MAX_LOCALE_VALUES),
  })
}

function problem(rule: DocumentRule, message: string): ParseResult {
  return { ok: false, problem: { rule, path: '', message } }
}

/**
 * Read a stored document from its bytes. Untrusted input: the length is checked before anything is
 * decoded, the bytes must be valid UTF-8, the text valid JSON, and every rule that needs no replay
 * of the history is checked (see the README). Returns a problem and never throws for bad bytes.
 */
export function parseDocument(bytes: Uint8Array, options: DocumentOptions = {}): ParseResult {
  const { maxDocumentBytes: limit } = checkedLimits(options)
  if (bytes.byteLength > limit) {
    return problem('size', `the document is ${bytes.byteLength} bytes, over the limit of ${limit}`)
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return problem('encoding', 'the bytes are not valid UTF-8')
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return problem('json', 'the text is not valid JSON')
  }
  return validateDocument(raw, options)
}

const REFUSAL_CODES: Partial<Record<DocumentRule, ValidationErrorCode>> = {
  size: 'DOCUMENT_TOO_LARGE',
  mergedSize: 'DOCUMENT_TOO_LARGE',
  forbiddenKey: 'INVALID_PAYLOAD',
  json: 'INVALID_PAYLOAD',
  name: 'INVALID_NAME',
  label: 'INVALID_NAME',
  notes: 'INVALID_NAME',
  unit: 'INVALID_NAME',
  operator: 'INVALID_NAME',
  locale: 'INVALID_NAME',
  duplicateArm: 'INVALID_NAME',
  duplicateExperiment: 'EXPERIMENT_EXISTS',
  liveExperiments: 'ANOTHER_EXPERIMENT_LIVE',
  liveLocales: 'LOCALES_INCOMPLETE',
  splits: 'INVALID_SPLIT_TABLE',
}

function refusedWrite(found: DocumentProblem): Error {
  const where = found.path === '' ? '' : ` at ${found.path}`
  const text = `the document was not written: ${found.writeMessage ?? found.message}${where}`
  const code = REFUSAL_CODES[found.rule]
  // A rule with no caller-facing code (a seed, a version, a history entry, the shape) can only be
  // broken by a defect in the library's own code, never by a caller's input.
  return code === undefined ? new RangeError(text) : new ValidationError(code, text)
}

/**
 * Check a document with the rules a read applies and return it frozen. Throws what a write would:
 * a `ValidationError` for a caller's mistake, a `RangeError` for a defect in the library's own code.
 */
export function assertValidDocument(
  document: StoredDocument,
  options: DocumentOptions = {},
): StoredDocument {
  const checked = validateDocument(document, options)
  if (!checked.ok) throw refusedWrite(checked.problem)
  return checked.document
}

/**
 * The exact bytes of a document: UTF-8, compact JSON, fields in the format's order, optional
 * fields left out when absent. The document is checked first with the same rules as a read, so a
 * document that would not read back is never written. Throws `ValidationError` (`INVALID_NAME`,
 * `INVALID_PAYLOAD`, `INVALID_SPLIT_TABLE`, `EXPERIMENT_EXISTS`) for a caller's mistake, and
 * `DOCUMENT_TOO_LARGE` when the bytes exceed `maxDocumentBytes` or the locales pass
 * `maxLocaleValues`.
 */
export function serializeDocument(
  document: StoredDocument,
  options: DocumentOptions = {},
): Uint8Array {
  const { maxDocumentBytes: limit } = checkedLimits(options)
  const bytes = new TextEncoder().encode(
    stringifyJson(orderedDocument(assertValidDocument(document, options))),
  )
  if (bytes.byteLength > limit) {
    throw new ValidationError(
      'DOCUMENT_TOO_LARGE',
      `the document would be ${bytes.byteLength} bytes, over the limit of ${limit}: delete archived experiments to free space. Where not even archiving one fits, archive and delete it with a management handle in code with a larger maxDocumentBytes (the openchameleon command is capped at 1 MiB)`,
    )
  }
  return bytes
}

function orderedArm(arm: StoredArm): JsonValue {
  return arm.locales === undefined
    ? { name: arm.name, data: arm.data }
    : { name: arm.name, data: arm.data, locales: arm.locales }
}

function orderedEntry(entry: HistoryEntry): JsonValue {
  const out: { [key: string]: JsonValue } = {
    change: entry.change,
    at: entry.at,
    revision: entry.revision,
  }
  if (entry.with !== undefined) out.with = entry.with
  if (entry.operator !== undefined) out.operator = entry.operator
  return out
}

/** The document as plain JSON values with every key in the format's order. */
function orderedDocument(document: StoredDocument): JsonValue {
  return {
    formatVersion: document.formatVersion,
    experiments: document.experiments.map((exp) => {
      const out: { [key: string]: JsonValue } = { name: exp.name }
      if (exp.label !== undefined) out.label = exp.label
      if (exp.notes !== undefined) out.notes = exp.notes
      out.unit = exp.unit
      out.seed = exp.seed
      out.algorithmVersion = exp.algorithmVersion
      out.splits = [...exp.splits]
      out.control = orderedArm(exp.control)
      out.variations = exp.variations.map(orderedArm)
      if (exp.continueFrom !== undefined) out.continueFrom = exp.continueFrom
      out.history = exp.history.map(orderedEntry)
      return out
    }),
  }
}
