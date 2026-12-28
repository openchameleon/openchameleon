import { ConflictError, NotFoundError, OpenChameleon } from 'openchameleon'
import type { Experiment, JsonValue, ManagementHandle, WriteOptions } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { namingMismatch, onServer } from '../default-check.js'
import { ConfirmationError } from '../errors.js'
import { pin, type Pinned } from '../pinned-store.js'
import { scratchStore } from '../scratch-store.js'
import type { CheckedArm } from '../shape-mismatch.js'
import { quoted, safe } from '../text.js'
import type { Context } from './command.js'

/** One thing a change alters, as it is now and as it will be. `null` is "not there". */
export interface Difference {
  readonly field: string
  readonly before: unknown
  readonly after: unknown
}

/** What a write command is about to do, worked out from the current document and the request. */
export interface Plan {
  /** The change in one line, for the confirmation: `activate 'paywall-2026' in 'paywall'`. */
  readonly summary: string
  readonly differences: readonly Difference[]
  /**
   * Why this needs a yes (it touches a live experiment or deletes something), or `null` when it
   * does not.
   */
  readonly confirm: string | null
}

type Listed = Experiment<JsonValue>

/** The longest a value is shown in a diff for a person; `--json` carries it whole. */
const SHOWN_CHARACTERS = 300

/** How much of a long value is kept on each side of the part that differs. */
const AROUND_THE_DIFFERENCE = 40

/** The most changed places listed for one difference; the rest are counted. */
const MOST_CHANGES_SHOWN = 20

const jsonOf = (value: unknown): string => (value === undefined ? 'null' : JSON.stringify(value))

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** One place that differs: its path below the difference's field, and the value on each side. */
interface Place {
  readonly path: string
  readonly before: unknown
  readonly after: unknown
}

/** The value under a key of its own: a payload may name a key `toString`, which every object inherits. */
const held = (value: Readonly<Record<string, unknown>>, key: string): unknown =>
  Object.hasOwn(value, key) ? value[key] : undefined

/**
 * Every place where two values differ, found by walking objects by key and arrays by index. A key or
 * an element that exists on one side only is one change, shown whole; a value that is not an
 * object or array on both sides is a change at its own path.
 */
function changesBetween(before: unknown, after: unknown, path: string): Place[] {
  if (jsonOf(before) === jsonOf(after)) return []
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    return keys.flatMap((key) => {
      const at = `${path}.${key}`
      return Object.hasOwn(before, key) && Object.hasOwn(after, key)
        ? changesBetween(before[key], after[key], at)
        : [{ path: at, before: held(before, key), after: held(after, key) }]
    })
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length)
    return Array.from({ length }, (_, i) => {
      const at = `${path}[${i}]`
      return i < before.length && i < after.length
        ? changesBetween(before[i], after[i], at)
        : [{ path: at, before: before[i], after: after[i] }]
    }).flat()
  }
  return [{ path, before, after }]
}

/** The text of `text` from `from`, at most {@link SHOWN_CHARACTERS} long, with `…` where it is cut. */
function excerpt(text: string, from: number, to: number): string {
  const end = Math.min(to, text.length, from + SHOWN_CHARACTERS)
  return `${from > 0 ? '…' : ''}${text.slice(from, end)}${end < text.length ? '…' : ''}`
}

/**
 * Two values on one line each, for a person: compact JSON. When either is long, both are cut around
 * the first place they differ, so the part that changed is always on the line; short ones are whole.
 */
function shownPair(before: unknown, after: unknown): [string, string] {
  const a = jsonOf(before)
  const b = jsonOf(after)
  if (a.length <= SHOWN_CHARACTERS && b.length <= SHOWN_CHARACTERS) return [safe(a), safe(b)]
  const shortest = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < shortest && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (suffix < shortest - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1
  }
  const from = Math.max(0, prefix - AROUND_THE_DIFFERENCE)
  return [
    safe(excerpt(a, from, a.length - suffix + AROUND_THE_DIFFERENCE)),
    safe(excerpt(b, from, b.length - suffix + AROUND_THE_DIFFERENCE)),
  ]
}

/** The lines that tell a person what will change, one per place that differs. */
export function planText(plan: Plan): string[] {
  const lines = plan.differences.flatMap((difference) => {
    // A short change is shown whole; a long one only at the places that differ.
    const wholeSize = Math.max(jsonOf(difference.before).length, jsonOf(difference.after).length)
    const places =
      wholeSize <= SHOWN_CHARACTERS
        ? [{ path: '', before: difference.before, after: difference.after }]
        : changesBetween(difference.before, difference.after, '')
    const shown = places.slice(0, MOST_CHANGES_SHOWN).map((place) => {
      const [before, after] = shownPair(place.before, place.after)
      return `  ${safe(difference.field)}${safe(place.path)}: ${before} -> ${after}`
    })
    const more = places.length - shown.length
    return more > 0
      ? [
          ...shown,
          `  ${safe(difference.field)}: ... and ${more} more changes (--json lists every one)`,
        ]
      : shown
  })
  return [plan.summary, ...lines, ...(plan.confirm === null ? [] : [`  ${safe(plan.confirm)}`])]
}

/** The plan as it appears in `--json` output and in a refused confirmation. */
export function planJson(plan: Plan): {
  summary: string
  differences: readonly Difference[]
  needsConfirmation: boolean
  reason: string | null
} {
  return {
    summary: plan.summary,
    differences: plan.differences,
    needsConfirmation: plan.confirm !== null,
    reason: plan.confirm,
  }
}

/**
 * Ask for the yes a plan needs. Nothing to ask when the plan says it needs none or `--yes` was
 * given. Otherwise: `--json` never prompts, so it refuses with the diff in the error; no terminal
 * refuses; a terminal shows the diff on standard error and asks. Anything but `y` or `yes` is no.
 * A refusal writes nothing and exits 1.
 */
export async function confirmed(context: Context, plan: Plan): Promise<void> {
  if (plan.confirm === null || context.yes) return
  const change = planJson(plan)
  if (context.json) {
    throw new ConfirmationError(
      'CONFIRMATION_REQUIRED',
      'this change needs a yes and --json never asks: run it again with --yes. Nothing was written',
      change,
    )
  }
  context.io.stderr.write(`${planText(plan).join('\n')}\n`)
  if (context.io.prompt === undefined) {
    throw new ConfirmationError(
      'CONFIRMATION_REQUIRED',
      'this change needs a yes and there is no terminal to ask on: run it again with --yes. Nothing was written',
    )
  }
  const answer = (await context.io.prompt('Apply this change? [y/N] ')).trim().toLowerCase()
  if (answer !== 'y' && answer !== 'yes') {
    throw new ConfirmationError('DECLINED', 'not confirmed. Nothing was written')
  }
}

/** An instance's document as it was at one moment, and the management handle that writes to the store. */
export interface Snapshot {
  /** Works on the store itself: every call reads the document when it is made. */
  readonly handle: ManagementHandle
  /** Every experiment of the instance as that read held it, archived ones included. */
  readonly experiments: readonly Listed[]
  /** The version of the document that read returned; `null` when the instance had no document. */
  readonly version: string | null
  /** That read's copy: the bytes to rehearse a change on, and a check that the store still holds it. */
  readonly pinned: Pinned | undefined
}

/**
 * Read an instance's document once. The plan and the question are worked out from that read, and the
 * write names its version as `expectedVersion`, so what the CLI shows and what the store compares are
 * one document. The handle that writes is the library's own on the real store: it relies on nothing
 * about how the library reads or writes.
 */
export async function snapshotOf(context: Context, instance: string): Promise<Snapshot> {
  const store = await context.storage()
  const key = instanceKey(instance)
  const pinned = key === null ? undefined : await pin(store, key)
  const reader = await OpenChameleon.manage(instance, { storage: pinned?.adapter ?? store })
  const { experiments, version } = await reader.readExperiments()
  return {
    handle: await OpenChameleon.manage(instance, { storage: store }),
    experiments: experiments as readonly Listed[],
    version,
    pinned,
  }
}

/** How many experiment names a not-found message lists before it says how many more there are. */
export const NAMES_LISTED = 20

/**
 * The names a not-found message lists: the first {@link NAMES_LISTED}, then how many more. Nothing
 * when there are none: an instance with no document reads as empty, so "it has no experiments"
 * would suggest that a mistyped instance exists.
 */
function namesText(experiments: readonly Listed[]): string {
  if (experiments.length === 0) return ''
  const names = experiments.slice(0, NAMES_LISTED).map((experiment) => `'${safe(experiment.name)}'`)
  const more = experiments.length - NAMES_LISTED
  return ` (it has ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''})`
}

/** One experiment of the instance, wherever it is (live, stopped, draft or archived). */
export function locate(experiments: readonly Listed[], instance: string, name: string): Listed {
  const found = experiments.find((experiment) => experiment.name === name)
  if (found === undefined) {
    throw new NotFoundError(
      'NOT_FOUND',
      `the instance '${instance}' has no experiment named ${quoted(name, safe(name))}${namesText(experiments)}${experiments.length === 0 ? ': run openchameleon list' : ''}`,
    )
  }
  return found
}

/**
 * The options every write takes: who made the change, when `--operator` said, and the version of the
 * document the person was shown, when there is one (`null` is "there was no document").
 */
export function writeOptions(context: Context, expectedVersion?: string | null): WriteOptions {
  return {
    ...(context.operator === undefined ? {} : { operator: context.operator }),
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  }
}

const UNNAMED =
  'note: the history will not name anybody: give --operator <name> or set OPENCHAMELEON_OPERATOR\n'

/** Say, after a write that a history keeps, that it names nobody. */
export function noteUnnamed(context: Context): void {
  if (context.operator === undefined) context.io.stderr.write(UNNAMED)
}

const UNCHECKED =
  "note: the payload was not checked against your code's default: give --default <file.json>\n"

/** Say, after a write of payloads, that no server's check was run on them. */
export function noteUnchecked(context: Context): void {
  context.io.stderr.write(UNCHECKED)
}

/** What a write command says about its change: what it does to a document, and the library call that does it. */
export interface Change<R> {
  /** Work out the change from the experiments as the snapshot holds them (throws `NotFoundError`). */
  readonly plan: (experiments: readonly Listed[]) => Plan
  /** The library call, made with the options it is given (the operator and the version that was shown). */
  readonly call: (handle: ManagementHandle, options: WriteOptions) => Promise<R>
  /** The change removes the history it would be recorded in, so there is no name to ask for. */
  readonly leavesNoHistory?: boolean
  /** The code's default and the payloads written: they are checked before anything is asked or written. */
  readonly check?: { readonly defaultValue: JsonValue; readonly arms: readonly CheckedArm[] }
}

const CHANGED_WHILE_ASKING = 'the document changed while the question was open'

/**
 * Make a change the person has seen. The document is read once; the plan, the question and the
 * library's call all work on that read, and the call names its version, so a change that lands in
 * between is never applied: with a terminal the question is asked again about the document as it is
 * now, otherwise the write loses with `CONFLICT` (exit 2). A change that needs a yes, or carries a
 * `check`, is first run on an in-memory copy with the library's own calls, so a change the library
 * would refuse is reported without asking.
 */
export async function applyChange<R>(
  context: Context,
  instance: string,
  change: Change<R>,
): Promise<{ plan: Plan; result: R }> {
  let snapshot = await snapshotOf(context, instance)
  let changed = false
  const written = (plan: Plan, result: R): { plan: Plan; result: R } => {
    // A change with no difference writes nothing.
    if (plan.differences.length > 0 && change.leavesNoHistory !== true) noteUnnamed(context)
    return { plan, result }
  }
  for (;;) {
    const plan = change.plan(snapshot.experiments)
    const called = (): Promise<R> =>
      change.call(snapshot.handle, writeOptions(context, snapshot.version))
    const asks = (plan.confirm !== null || changed) && !context.yes
    if (asks || change.check !== undefined) await rehearse(context, snapshot, instance, change)
    if (!asks) return written(plan, await called())
    await confirmed(
      context,
      plan.confirm === null ? { ...plan, confirm: CHANGED_WHILE_ASKING } : plan,
    )
    if (snapshot.pinned === undefined || (await snapshot.pinned.unchanged())) {
      try {
        return written(plan, await called())
      } catch (error) {
        // A change that lands after that check is refused by the call itself: ask again.
        if (!(error instanceof ConflictError)) throw error
      }
    }
    changed = true
    context.io.stderr.write(
      'the document changed while the question was open; the change now is:\n',
    )
    snapshot = await snapshotOf(context, instance)
  }
}

/** Run the change on an in-memory copy of the document the snapshot read; the library's refusal, if any, is thrown. */
export async function rehearse<R>(
  context: Context,
  snapshot: Snapshot,
  instance: string,
  change: Pick<Change<R>, 'call' | 'check'>,
): Promise<void> {
  const key = instanceKey(instance)
  const seed =
    snapshot.pinned?.bytes === undefined || key === null
      ? undefined
      : { key, bytes: snapshot.pinned.bytes }
  const run = (handle: ManagementHandle): Promise<R> => change.call(handle, writeOptions(context))
  const { check } = change
  if (check === undefined) {
    await run(await OpenChameleon.manage(instance, { storage: scratchStore(seed) }))
    return
  }
  const { arms, defaultValue } = check
  await onServer(
    instance,
    { default: defaultValue },
    (server) => namingMismatch(arms, defaultValue, run(server)),
    { seed },
  )
}

/** The result of a write: the same facts as JSON and as text for a person. */
export function writeResult(
  action: string,
  instance: string,
  plan: Plan,
  outcome: Record<string, unknown>,
): { json: unknown; text: string } {
  const [summary = '', ...lines] = planText(plan)
  return {
    json: { ok: true, action, instance, ...outcome, change: planJson(plan) },
    text: [`${summary}: done`, ...lines].join('\n'),
  }
}
