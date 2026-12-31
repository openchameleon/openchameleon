import type { ExperimentState, HistoryEntry } from '../core/history.js'
import type { JsonValue } from '../core/json.js'
import type { IStorageAdapter } from '../storage/adapter.js'

/** The severity of a log line. */
export type LogLevel = 'info' | 'warn' | 'error'

/** The level of every log code the library writes; `STORE_EMPTY` is a `warn` when a server becomes ready with no document. */
export const LOG_LEVELS = {
  EXPOSURES_NOT_RECORDED: 'warn',
  REFRESH_FAILED: 'warn',
  CONFIG_STALE: 'error',
  CONFIG_RECOVERED: 'info',
  DOCUMENT_REFUSED: 'error',
  STORE_EMPTY: 'error',
  INSTANCE_REMOVED: 'warn',
  INSTANCE_NOT_FOUND: 'info',
  INVALID_PAYLOAD: 'error',
  INVALID_ID: 'warn',
  ON_EXPOSURE_FAILED: 'error',
  LISTENER_FAILED: 'error',
  NOT_READY: 'warn',
  INSTANCE_NOT_LOADED: 'warn',
} as const satisfies Record<string, LogLevel>

/** The stable code on every log line. */
export type LogCode = keyof typeof LOG_LEVELS

/** The one object that follows the message on every log call. */
export type LogFields = { readonly code: LogCode } & { readonly [field: string]: unknown }

/** Where warnings and errors go: `console`, pino and winston fit as they are. */
export interface Logger {
  info(message: string, fields: LogFields): void
  warn(message: string, fields: LogFields): void
  error(message: string, fields: LogFields): void
}

/** What the `ready` event carries: each loaded instance's name and the hash of its document's bytes. */
export interface ReadyInfo {
  readonly instances: readonly { readonly name: string; readonly configVersion: string }[]
}

/**
 * What the `change` and `refresh` events carry: the instances whose document changed or appeared,
 * and those that went.
 */
export interface RefreshInfo {
  readonly changed: readonly string[]
  readonly removed: readonly string[]
}

/** What the `error` event carries: the same code and message as the log line; never an id or a payload. */
export interface ErrorInfo {
  readonly code: LogCode
  readonly level: 'warn' | 'error'
  /** The instance the line is about; absent for a line about the whole store. */
  readonly instance?: string
  readonly message: string
}

/** What each event of `chameleon.on` hands its listeners. */
export interface ChameleonEvents {
  /**
   * Once, when `status().ready` turns true. A listener added later is still told, once. The process
   * keeps running while a listener waits for it.
   */
  readonly ready: ReadyInfo
  /**
   * Once ready, after a refresh that changed what is served from the store, a `refreshInstance`
   * included. Not for the load that made it ready, and not for a write this process made itself.
   */
  readonly change: RefreshInfo
  /**
   * After each refresh that read what it had to, also when nothing changed. Not for the first listing
   * that answers, nor for an emptied store. After `change` when both fire.
   */
  readonly refresh: RefreshInfo
  /** A warning or an error, as it is logged. An event nobody listens to does nothing. */
  readonly error: ErrorInfo
}

/** The name of an event of `chameleon.on`. */
export type ChameleonEvent = keyof ChameleonEvents

/**
 * A listener of one event. It may be async. One that throws or rejects is caught and logged as
 * `LISTENER_FAILED`.
 */
export type ChameleonListener<E extends ChameleonEvent> = (info: ChameleonEvents[E]) => unknown

/**
 * What `onExposure` receives: the record that a user was put in an arm and handed its payload. It
 * never carries the payload, the locale or anything else about the user.
 */
export interface ExposureEvent {
  /** The version of this event's shape. */
  readonly schemaVersion: 1
  /** The instance name. */
  readonly instance: string
  /** The experiment's key. */
  readonly experiment: string
  /** The arm the user was put in. */
  readonly variation: string
  /** What the experiment's ids identify: `user` by default. */
  readonly unit: string
  /** The id the caller passed, as the string the assignment used. */
  readonly unitId: string
  /** The experiment's revision the user was served. */
  readonly revision: number
  /** The SHA-256 hash of the instance document's bytes that decided it. */
  readonly configVersion: string
  /** The assignment algorithm's version. */
  readonly algorithmVersion: number
  /** ISO 8601 in UTC with milliseconds, from the library's clock. */
  readonly timestamp: string
  /**
   * The same for every repeat of one exposure: a JSON array string of instance, experiment, arm and
   * unit id. It has no revision, `configVersion` or time, so a payload fix is not a new exposure.
   */
  readonly exposureKey: string
}

/** What `create` and `createInBackground` take. */
export interface CreateOptions {
  /** Where the documents live: any storage adapter. */
  readonly storage: IStorageAdapter
  /**
   * Called when a user is put in a variation and shown it. Send it to your analytics.
   */
  readonly onExposure?: (event: ExposureEvent) => unknown
  /** Where warnings and errors go; the console when absent. */
  readonly logger?: Logger
  /**
   * The instances this server holds, by name. Only their documents are read, at the start and at each
   * refresh, with one conditional read for each and no listing of the store. `[]` holds none until
   * `refreshInstance` asks for one. Absent: every instance the store has.
   */
  readonly instances?: readonly string[]
  /** How often the store is re-read, in milliseconds. Default 30,000; at most 715,827,882 (about 8 days). */
  readonly refreshIntervalMs?: number
  /** The largest document read, in bytes. Default 1,048,576. */
  readonly maxDocumentBytes?: number
  /**
   * The most payload values one document may hold across its locales: every object member and array
   * element of each arm's payload, times that arm's locales that have keys, archived experiments not
   * counted. A server keeps each arm in each language in memory, so this bounds the memory and the
   * load time of a document. Default 500,000. Give every server and tool on one store the same
   * value: one with a lower value refuses the document.
   */
  readonly maxLocaleValues?: number
}

/** What `getInstance` takes. */
export interface InstanceOptions<T> {
  /** The payload served when no experiment is live; its shape is the shape stored payloads must have. */
  readonly default: T
  /**
   * Your own check, which replaces the shape check: it must return exactly `true` for a payload
   * that is acceptable, and the default must pass it. Throwing counts as failing.
   */
  readonly validate?: (payload: unknown) => payload is T
}

/**
 * What a management handle checks written payloads with: a `default`, a `validate` or both, meaning
 * what they mean to `getInstance`. Nothing is served from such a handle, so `validate` may stand
 * alone. A `default` that is given is judged, `undefined` included, which is refused.
 */
export interface PayloadCheckOptions<T> {
  /** Written payloads must have its shape, unless there is a `validate`. */
  readonly default?: T
  /** Your own check, which replaces the shape check; a `default`, if given, must pass it. */
  readonly validate?: (payload: unknown) => payload is T
}

/** A value with every property, at any depth, read-only: what a frozen payload looks like. */
export type DeepReadonly<T> = T extends (infer E)[]
  ? readonly DeepReadonly<E>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T

/** What `getVariation` takes beside the id. */
export interface GetVariationOptions {
  /**
   * A locale tag such as `es-MX`; absent or `null` means no locale. A string longer than 35
   * characters is treated as no locale: the arm's base payload is served (no overlay), with no error and no log line.
   */
  readonly locale?: string | null
  /** A QA override: serve this variation of this experiment, in any state a server holds. */
  readonly force?: { readonly experiment: string; readonly variation: string }
}

/**
 * What `getVariation` returns. It is never `null`. One object is shared by everybody in that arm and
 * language, so keep nothing about a user on it.
 */
export interface Variation<T> {
  /** The variation's payload, or the default; deep-frozen. */
  readonly data: DeepReadonly<T>
  /** The variation the user is in, or `null` when the user is in no experiment. */
  readonly variation: string | null
  /** The experiment the user is in, or `null`. */
  readonly experiment: string | null
  /** `true` on a QA override; absent otherwise. A forced view is never an exposure. */
  readonly forced?: true
}

/** What `peekVariation` returns. */
export interface PeekedVariation<T> {
  /** What `getVariation` would have returned. */
  readonly view: Variation<T>
  /**
   * The exposure as plain data, to send from anywhere later; `null` for the default, a forced view
   * or an invalid id.
   */
  readonly exposure: ExposureEvent | null
  /**
   * Records the exposure now, on this server: call it when the user has been shown the variation.
   * It calls `onExposure` once at most, stamped with the time of this call, and never throws.
   */
  readonly record: () => void
}

// `ExperimentState` is where an experiment is in its life: draft, live, stopped or archived.
// `HistoryEntry` is one recorded change: what, when, at which revision and, when given, by whom.
export type { ExperimentState, HistoryEntry }

/** An arm as a management call takes it: its name, its base payload and its locale overlays. */
export interface ArmInput<T> {
  readonly name: string
  /** The payload; on an instance it must match the default's shape (or pass `validate`). */
  readonly data: T
  /** Locale tag to the overlay for it: only what differs from `data`, in the payload's own shape. */
  readonly locales?: { readonly [tag: string]: JsonValue }
}

/** An arm as a management call returns it. */
export interface ExperimentArm<T> {
  readonly name: string
  readonly data: DeepReadonly<T>
  /** Every locale overlay as stored (not merged over the base); empty when there are none. */
  readonly locales: { readonly [tag: string]: JsonValue }
}

/**
 * An experiment as a management call returns it. The state and every time come from replaying the
 * history, on each call; none is stored twice.
 */
export interface Experiment<T> {
  readonly name: string
  /** Free text for people; absent when the experiment has none. */
  readonly label?: string
  /** Short texts for people and admin tools, never used when serving; absent when there are none. */
  readonly notes?: { readonly [key: string]: string }
  /** What the experiment's ids identify: `user` by default. */
  readonly unit: string
  readonly state: ExperimentState
  /** Starts at 1; every payload or overlay change adds one. A label or notes change does not. */
  readonly revision: number
  /** The earlier experiment this one continues, when it was created with `continueFrom`. */
  readonly continueFrom?: string
  /**
   * Each arm's share in percent, control first. Whole numbers as `createExperiment` takes them; an
   * experiment may hold finer counts (50.01 and 49.99), which are shown exactly.
   */
  readonly splits: readonly number[]
  readonly control: ExperimentArm<T>
  readonly variations: readonly ExperimentArm<T>[]
  /** ISO 8601 in UTC with milliseconds. */
  readonly createdAt: string
  /** The last change of any kind. */
  readonly updatedAt: string
  /** The last activation (a swap that made it live counts), or `null`. */
  readonly activatedAt: string | null
  /** The last deactivation (a swap that stopped it counts), or `null`. */
  readonly deactivatedAt: string | null
  /** Set only while the experiment is archived. */
  readonly archivedAt: string | null
  /** Every change, oldest first. */
  readonly history: readonly HistoryEntry[]
  /**
   * The SHA-256 of the instance document this result was read from or, after a write, of the one the
   * write left in the store: the `configVersion` of `status()` and of the exposure event once a server
   * has loaded it. Every change of the document makes a new one, to a label or to another experiment
   * of the instance too.
   */
  readonly configVersion: string
}

/** Names an experiment on the instance. */
export interface ExperimentRef {
  readonly name: string
}

/** What `createExperiment` takes first: the experiment's name, and optionally its label, notes and unit. */
export interface ExperimentSpec extends ExperimentRef {
  /** Free text for people: spaces, capitals, any language; it may repeat. */
  readonly label?: string
  /**
   * Short texts such as a goal, an owner or a link: at most 20, each key a name like an
   * experiment's (but not `constructor` or `prototype`, which are `INVALID_PAYLOAD`), each value 1 to
   * 1,000 characters, line breaks allowed. Never used when serving.
   */
  readonly notes?: { readonly [key: string]: string }
  /** What the ids identify; `user` when absent. */
  readonly unit?: string
}

/** The last argument of every write. */
export interface WriteOptions {
  /** Who made the change: recorded in the history as given, unverified. */
  readonly operator?: string
  /**
   * The version of the document the caller worked from, as `readExperiments` returned it in
   * `version` (not a `configVersion`): `null` for an instance that had no document. The call is
   * refused as `CONFLICT`, and writes nothing, when the stored document is no longer that version.
   * Absent: the call applies to whatever the store holds when it reads.
   */
  readonly expectedVersion?: string | null
}

/** The last argument of `createExperiment`. */
export interface CreateExperimentOptions extends WriteOptions {
  /** The name of an earlier experiment on the instance whose seed and split this one takes, so every user keeps their arm. */
  readonly continueFrom?: string
}

/** What `updateExperiment` may change. A `label` or `notes` alone move nobody and add no revision. */
export interface ExperimentChanges<T> {
  /** Fix the control's payload or overlays. */
  readonly control?: ArmInput<T>
  /** Fix payloads or overlays, matched by name; only the arms named change. */
  readonly variations?: readonly ArmInput<T>[]
  /** Replace the label; allowed in every state. */
  readonly label?: string
  /** Replace the notes; `{}` removes them. Allowed in every state; adds no revision and moves nobody. */
  readonly notes?: { readonly [key: string]: string }
  /**
   * Whole-number percentages, control first; only a never-live draft may change them. The `splits` of
   * a result, handed back exactly, change nothing in any state.
   */
  readonly splits?: readonly number[]
}

/** What `swapExperiment` resolves to: the experiment that was stopped and the one now live. */
export interface Swapped<T> {
  readonly from: Experiment<T>
  readonly to: Experiment<T>
}

/** What `readExperiments` resolves to: one read of the instance's document. */
export interface ExperimentsRead<T> {
  /**
   * The document's version, an opaque string to hand back as `expectedVersion`; `null` when the
   * instance has no document yet.
   */
  readonly version: string | null
  /**
   * The SHA-256 of the document, as `status()` shows it on a server that has loaded this document;
   * `null` when there is none. `version` is the store's own token, which only `expectedVersion` takes.
   */
  readonly configVersion: string | null
  /** Every experiment in every state, archived ones included. */
  readonly experiments: readonly Experiment<T>[]
}

/**
 * The management calls: each change is one compare-and-set write that resolves to the new state or
 * rejects with a typed error, and each reads the instance's current document from the store first.
 */
export interface ManagementHandle<T = JsonValue> {
  readonly name: string
  /**
   * Add a draft at revision 1; the first one on an instance creates its document. `splits` are
   * whole-number percentages, or `undefined` with `continueFrom`.
   */
  createExperiment(
    spec: ExperimentSpec,
    control: ArmInput<T>,
    variations: readonly ArmInput<T>[],
    splits: readonly number[] | undefined,
    options?: CreateExperimentOptions,
  ): Promise<Experiment<T>>
  /** Change payloads or overlays (a new revision), a draft's arms and splits, or the label and notes. */
  updateExperiment(
    ref: ExperimentRef,
    changes: ExperimentChanges<T>,
    options?: WriteOptions,
  ): Promise<Experiment<T>>
  /** Make a draft or stopped experiment live; refused while another one is live. */
  activateExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>>
  /** Stop the live experiment; users get the default. */
  deactivateExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>>
  /** Stop the live experiment `from` and make `to` live in one write, so no moment serves the default. */
  swapExperiment(
    from: ExperimentRef,
    to: ExperimentRef,
    options?: WriteOptions,
  ): Promise<Swapped<T>>
  /** Archive a draft or stopped experiment. */
  archiveExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>>
  /** Bring an archived experiment back as stopped. */
  unarchiveExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>>
  /** Remove an archived experiment, history included; resolves to it as it was. */
  deleteExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>>
  /** The live experiment as this handle last knew it, or `null`. Synchronous. */
  getActiveExperiment(): Experiment<T> | null
  /** The draft, live and stopped experiments as this handle last knew them. Synchronous. */
  getAllExperiments(): readonly Experiment<T>[]
  /** The archived experiments, read from the store now. */
  getAllArchivedExperiments(): Promise<readonly Experiment<T>[]>
  /**
   * Every experiment in every state and the document's version, from one read of the store now.
   * Pass the version as `expectedVersion` to a later write to apply it only if nothing changed.
   */
  readExperiments(): Promise<ExperimentsRead<T>>
}

/** One named instance. */
export interface Instance<T> extends ManagementHandle<T> {
  readonly name: string
  /** The default, as a deep-frozen copy of what `getInstance` was given. */
  readonly default: T
  /**
   * The payload for this user: synchronous, in memory, never `null`, and never throwing except
   * for a `force` that names nothing that can be served (`FORCE_UNRESOLVED`).
   */
  getVariation(id: string | number, options?: GetVariationOptions): Variation<T>
  /**
   * As `getVariation`, but records nothing. Call `record` when the user has been shown it, and call
   * it at the same moment in every arm, the control included: a user who is peeked and never
   * recorded, by this or any other call, is left out of the result.
   */
  peekVariation(id: string | number, options?: GetVariationOptions): PeekedVariation<T>
}

/** What the static `OpenChameleon.manage` takes. */
export interface ManageOptions<T = JsonValue> extends PayloadCheckOptions<T> {
  /** Where the documents live: any storage adapter. */
  readonly storage: IStorageAdapter
  /** The largest document read or written, in bytes. Default 1,048,576. */
  readonly maxDocumentBytes?: number
  /**
   * The most payload values one document may hold across its locales: every object member and array
   * element of each arm's payload, times that arm's locales that have keys, archived experiments not
   * counted. A server keeps each arm in each language in memory, so this bounds the memory and the
   * load time of a document. Default 500,000. Give every server and tool on one store the same
   * value: one with a lower value refuses the document.
   */
  readonly maxLocaleValues?: number
}

/** What this server holds and how old it is, for a readiness probe or an alert. */
export interface RuntimeStatus {
  /**
   * True once every document the store lists was loaded, as `create` requires, or it lists none. With
   * the `instances` option: once every document of the instances named was loaded or found missing.
   * From then on it stays true, since what is held keeps serving. It does not say that one
   * particular instance exists: look for that one in `instances`.
   */
  readonly ready: boolean
  /**
   * When the last refresh that fully succeeded started (ISO 8601, UTC): the data is at least that
   * new. `null` when none has yet.
   */
  readonly lastGoodRefreshAt: string | null
  /** Each instance whose document this server holds, in alphabetical order, with the SHA-256 of its bytes. */
  readonly instances: ReadyInfo['instances']
}

/** The running library: what `create` resolves to and `createInBackground` returns. */
export interface Chameleon {
  /** The instance called `name`; the same one every time for the same default. */
  getInstance<T>(name: string, options: InstanceOptions<T>): Instance<T>
  /**
   * The management calls for the instance called `name`, with no `getVariation`: for code that
   * manages without serving. With a `default` or a `validate`, a payload that `createExperiment` or
   * `updateExperiment` would write is checked as on an instance (`INVALID_PAYLOAD`); without either
   * it is not checked, even when a type is named (`manage<Button>(name)`), and what is read back is
   * never checked. It registers no instance and is not compared with `getInstance`'s default.
   */
  manage<T = JsonValue>(name: string, options?: PayloadCheckOptions<T>): ManagementHandle<T>
  /**
   * The name of every instance whose document this server holds, in alphabetical order; empty until
   * the store has answered. That is every instance in the store, unless the `instances` option names
   * the ones to hold.
   */
  getAllInstances(): readonly string[]
  /** The name of every instance held whose document has a live experiment, in alphabetical order. */
  getActiveInstances(): readonly string[]
  /** What this server holds, from memory: synchronous, never throws, also after `close()`. */
  status(): RuntimeStatus
  /**
   * Read the document of the instance called `name` from the store now, with one request, and serve
   * it from here on, for code that cannot wait for the next refresh. With the `instances` option it is
   * also how a running server takes on an instance that was not named. Resolves to the version this
   * server then holds, `null` when the store has no document for the name: the instance then serves
   * its default.
   *
   * With `configVersion`, as a management call returned it, nothing is read when that is the version
   * held. Otherwise the document is read, and what is held then can be another version: compare.
   * Calls that wait at the same time share a read, but never one that began before the call, unless it
   * brought the version asked for.
   *
   * Rejects with a `StorageError` (`STORAGE_FAILED`) when the store cannot be read or the document is
   * refused, and what this server holds keeps serving; with a `StartupError` (`CLOSED`) after
   * `close()`, unless the version asked for is held; with `INVALID_NAME` or a `TypeError` for an
   * argument that cannot be right.
   */
  refreshInstance(
    name: string,
    options?: { readonly configVersion?: string },
  ): Promise<{ readonly configVersion: string | null }>
  /**
   * Stop holding the instance called `name`, with the `instances` option: its memory is given back and
   * refreshes no longer read it. The document stays in the store. What `getInstance` returned for it
   * serves its default from then on; to use the instance again, call `refreshInstance` and
   * `getInstance` again. A write made through this object holds its instance, also one that is still
   * under way when it is let go. Does nothing for an instance that is not held. Throws a `TypeError` without
   * the `instances` option, where a server holds everything the store has.
   */
  releaseInstance(name: string): void
  /**
   * Resolves when `status().ready` is true: everything the store lists is loaded. Without
   * `timeoutMs` it waits as long as it takes. With it, it rejects with a `StartupError`
   * (`NOT_READY`) after that many milliseconds, and loading goes on. When `close()` comes before
   * ready it rejects with `CLOSED`, and so does every later call. A `timeoutMs` that is not an
   * integer from 1 to 2,147,483,647 rejects with a `RangeError`. The process keeps running while a
   * wait is pending.
   */
  waitUntilReady(options?: { readonly timeoutMs?: number }): Promise<void>
  /**
   * Call `listener` at each `event`. Several listeners are called in the order added; adding the
   * same function twice calls it once. An unknown event or a listener that is not a function is a
   * `TypeError`.
   */
  on<E extends ChameleonEvent>(event: E, listener: ChameleonListener<E>): this
  /** Stop calling `listener` at `event`. */
  off<E extends ChameleonEvent>(event: E, listener: ChameleonListener<E>): this
  /** Stop the refresh loop and every event. Safe to call twice. */
  close(): Promise<void>
}
