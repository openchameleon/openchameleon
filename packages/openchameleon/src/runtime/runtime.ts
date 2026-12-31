import { StartupError, StorageError, ValidationError } from '../core/errors.js'
import { checkedLimits } from '../core/document.js'
import type { DocumentLimits } from '../core/document.js'
import type { StartupErrorCode } from '../core/errors.js'
import { freezeJson } from '../core/json.js'
import type { JsonValue } from '../core/json.js'
import { assertValidName } from '../core/names.js'
import { jsonEqual } from '../core/lifecycle.js'
import { matchesShape } from '../core/shape.js'
import type { IStorageAdapter } from '../storage/adapter.js'
import { systemClock } from './clock.js'
import type { Clock, Random, TimerHandle } from './clock.js'
import { Events } from './events.js'
import { exposureSink } from './exposure.js'
import { Management } from './management.js'
import type { ManagementContext, Replaced } from './management.js'
import type { Expose } from './exposure.js'
import { entryOf, loadDocument, UNREACHABLE_MESSAGE } from './documents.js'
import type { Loaded, StoredCopy, StoreFailure } from './documents.js'
import { readAsked, readListed } from './pass.js'
import type { Pass, PassFailure, PassInput, RefusedDocument } from './pass.js'
import { Reporter } from './reporter.js'
import type { Line } from './reporter.js'
import { serve } from './serve.js'
import { SharedReads } from './shared-reads.js'
import type { ServeContext } from './serve.js'
import { compileInstance } from './snapshot.js'
import type {
  InstanceView,
  PayloadCheck,
  PayloadProblem,
  Snapshot,
  SnapshotEntry,
} from './snapshot.js'
import { Staleness } from './staleness.js'
import type {
  Chameleon,
  ChameleonEvent,
  ChameleonListener,
  CreateOptions,
  GetVariationOptions,
  Instance,
  InstanceOptions,
  Logger,
  ManagementHandle,
  ReadyInfo,
  RuntimeStatus,
  Variation,
} from './types.js'

/** Default time between refreshes. */
export const DEFAULT_REFRESH_INTERVAL_MS = 30_000

/**
 * The longest refresh interval accepted. Node holds a timer for at most 2^31 - 1 ms and fires one
 * above that at once, and a pass's deadline is three intervals, so the interval is capped at a third
 * of that limit (about 8.3 days).
 */
export const MAX_REFRESH_INTERVAL_MS = Math.floor((2 ** 31 - 1) / 3)

/** Each refresh waits its interval plus or minus this fraction of it, so a fleet spreads out. */
export const JITTER_FRACTION = 0.1

/** The longest `waitUntilReady` can be told to wait: the longest delay a timer holds. */
export const MAX_WAIT_MS = 2 ** 31 - 1

/** What tests, and only tests, inject: the clock and the random source behind the jitter. */
export interface RuntimeDeps {
  readonly clock?: Clock
  readonly random?: Random
}

const consoleLogger: Logger = {
  info: (message, fields) => console.info(message, fields),
  warn: (message, fields) => console.warn(message, fields),
  error: (message, fields) => console.error(message, fields),
}

/** The longest a pass over the store may take: three intervals, and never under 30 seconds. */
export const MIN_PASS_DEADLINE_MS = 30_000

function makeCheck(
  shape: JsonValue,
  validate: ((payload: unknown) => boolean) | undefined,
): PayloadCheck {
  return (payload) => {
    try {
      return validate === undefined ? matchesShape(shape, payload) : validate(payload) === true
    } catch {
      return false
    }
  }
}

/** An instance as the runtime holds it: the public `Instance` plus what the request path reads. */
export class RuntimeInstance<T> extends Management<T> implements Instance<T> {
  readonly default: T
  readonly check: PayloadCheck
  #read: (name: string) => InstanceView
  readonly #context: ServeContext

  constructor(
    name: string,
    defaultValue: T,
    check: PayloadCheck,
    read: (name: string) => InstanceView,
    report: (line: Line) => void,
    expose: Expose | undefined,
    management: ManagementContext,
    noneLive?: () => void,
  ) {
    super(management)
    this.default = defaultValue
    this.check = check
    this.#read = read
    this.#context = {
      name,
      default: defaultValue as JsonValue,
      report,
      ...(expose === undefined ? {} : { expose }),
      ...(noneLive === undefined ? {} : { noneLive }),
    }
  }

  getVariation(id: string | number, options?: GetVariationOptions): Variation<T> {
    return serve(this.#context, this.view(), id, options) as unknown as Variation<T>
  }

  /** What the request path reads: the instance's current, immutable view. */
  view(): InstanceView {
    return this.#read(this.name)
  }

  /** Serve the default from here on, whatever the server comes to hold under this name later. */
  letGo(): void {
    this.#read = emptyView
  }
}

/** What the request path reads for an instance without a document. */
function emptyView(name: string): InstanceView {
  return compileInstance(name, undefined, () => true).view
}

/** Each held instance with the hash of its document, in alphabetical order. */
function versionsOf(entries: ReadonlyMap<string, SnapshotEntry>): ReadyInfo['instances'] {
  return [...entries.values()]
    .map(({ name, configVersion }) => ({ name, configVersion }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** The `StartupError` for a store that could not be listed or read. */
function storeError({
  failure,
  cause,
}: {
  readonly failure: PassFailure
  readonly cause?: unknown
}): StartupError {
  if (failure === 'empty') {
    return startupError(
      'STORE_UNREACHABLE',
      'the store lists no instance document although this server holds some',
    )
  }
  return failure === 'accessDenied'
    ? startupError(
        'STORE_ACCESS_DENIED',
        'the store refused access: the credentials need read and list on the prefix',
        cause,
      )
    : startupError('STORE_UNREACHABLE', UNREACHABLE_MESSAGE, cause)
}

/**
 * Why a pass did not load everything the store lists, or `undefined` when it did. `create` rejects
 * with it, and a server that loads in the background is ready at the first pass without one.
 */
function startupProblem(pass: Pass): StartupError | undefined {
  if (!pass.ok) return storeError(pass)
  if (pass.failed !== undefined) return storeError(pass.failed)
  const first = pass.refused[0]
  if (first !== undefined && first.loaded.kind === 'refused') {
    const { problem } = first.loaded
    const where = problem.path === '' ? '' : ` at ${problem.path}`
    return problem.rule === 'formatVersion'
      ? startupError(
          'UNKNOWN_FORMAT_VERSION',
          `the document of instance '${first.name}' has a format version that ${problem.message}`,
        )
      : startupError(
          'INVALID_DOCUMENT',
          `the document of instance '${first.name}' is invalid: ${problem.message}${where}`,
        )
  }
  const [skipped] = pass.skipped
  return skipped === undefined
    ? undefined
    : startupError(
        'INVALID_DOCUMENT',
        `the document of instance '${skipped}' is not a regular file: a link or a folder is never read`,
      )
}

/** What `refreshInstance` rejects with when a read gave nothing to serve. */
function instanceReadError(name: string, loaded: Loaded): StorageError {
  const why =
    loaded.kind === 'failed'
      ? `the store could not be read (${loaded.failure})`
      : loaded.kind === 'refused'
        ? `its document was refused: ${loaded.problem.message}`
        : 'the store answered unchanged to a read that asked for the whole document'
  const cause = loaded.kind === 'failed' ? loaded.cause : undefined
  return new StorageError(
    'STORAGE_FAILED',
    `instance '${name}' was not refreshed: ${why}. What this server holds keeps serving`,
    cause === undefined ? undefined : { cause },
  )
}

/** At most this many names are written into a message; the line's fields carry them all. */
const NAMES_IN_MESSAGE = 10

function closedBeforeReady(): StartupError {
  return startupError('CLOSED', 'close() was called before the experiments were loaded')
}

function closedBeforeRead(): StartupError {
  return startupError('CLOSED', 'close() was called, so the instance was not read')
}

/**
 * Reject, but not at once: a caller that tries again in a loop would otherwise never let a timer or a
 * signal run.
 */
function rejectLater(error: Error): Promise<never> {
  return new Promise((_, reject) => setImmediate(() => reject(error)))
}

function startupError(code: StartupErrorCode, message: string, cause?: unknown): StartupError {
  return new StartupError(code, message, cause === undefined ? undefined : { cause })
}

/** Throw for options no runtime can start with: the same for both ways of starting. */
function checkOptions(options: CreateOptions): void {
  if (typeof options?.storage?.list !== 'function') {
    throw new TypeError('create needs a storage adapter')
  }
  const interval = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
  if (!Number.isSafeInteger(interval) || interval < 1) {
    throw new RangeError('refreshIntervalMs must be a positive integer')
  }
  if (interval > MAX_REFRESH_INTERVAL_MS) {
    throw new RangeError(
      `refreshIntervalMs must be at most ${MAX_REFRESH_INTERVAL_MS} ms (about 8 days): the pass deadline is three intervals and a timer holds at most 2^31 - 1 ms`,
    )
  }
  checkedLimits(options)
  if (options.instances === undefined) return
  if (!Array.isArray(options.instances)) {
    throw new TypeError('instances must be an array of instance names')
  }
  for (const name of options.instances) assertValidName(name, 'instance')
}

/** One `waitUntilReady` call that has not settled. */
interface Waiter {
  readonly resolve: () => void
  readonly reject: (error: StartupError) => void
}

/**
 * The runtime behind `OpenChameleon.create` and `createInBackground`: it loads every instance's document, serves them from
 * an immutable snapshot that is replaced whole, refreshes on a jittered timer with one listing per
 * pass, and keeps the last good copy when the store fails. Time and randomness come in through
 * {@link RuntimeDeps}.
 */
export class Runtime implements Chameleon {
  readonly #adapter: IStorageAdapter
  readonly #clock: Clock
  readonly #random: Random
  readonly #reporter: Reporter
  readonly #options: CreateOptions
  readonly #intervalMs: number
  readonly #limits: DocumentLimits
  readonly #instances = new Map<string, RuntimeInstance<unknown>>()
  readonly #staleness: Staleness
  readonly #exposure: Expose | undefined
  readonly #events: Events
  readonly #waiters = new Set<Waiter>()
  /** Pending while somebody waits for `ready`; the one timer of a background load that holds the process. */
  #hold: TimerHandle | undefined
  /** The longest a pass over the store, or the read of one instance, may take. */
  readonly #deadlineMs: number
  /** True when the object exists before the load: only then can a default be served too early. */
  readonly #inBackground: boolean
  #notReadySaid = false
  /**
   * The instances to hold, when the application named them: those, and what `refreshInstance` or a
   * write brought since. `undefined` for everything the store has.
   */
  readonly #asked: Set<string> | undefined
  /** The instances `INSTANCE_NOT_LOADED` was said for since they were last let go. */
  readonly #notLoadedSaid = new Set<string>()
  #snapshot: Snapshot = { entries: new Map(), views: new Map() }
  #timer: TimerHandle | undefined
  #deadline: TimerHandle | undefined
  #fallback: TimerHandle | undefined
  #refused: ReadonlyMap<string, RefusedDocument> = new Map()
  #readOrder = 0
  readonly #rememberedOrder = new Map<string, number>()
  /** For each instance a refresh brought or took away: the `#readOrder` number its read began at. */
  readonly #refreshedOrder = new Map<string, number>()
  #closed = false
  /** False until a listing of the store has answered: until then every instance serves its default. */
  #started = false
  /** True from the first pass that loaded everything the store lists. */
  #ready = false
  /** Why the last pass before ready did not. */
  #problem: StartupError | undefined
  /** Every name the last applied listing showed, readable or not. */
  #listed: ReadonlySet<string> = new Set()
  readonly #instanceReads = new SharedReads((name) => this.#readInstance(name))
  /** Instances `refreshInstance` has loaded: served before a listing has answered, too. */
  readonly #readAlone = new Set<string>()
  /** Gives up each `refreshInstance` read that is under way. */
  readonly #giveUp = new Set<() => void>()

  private constructor(options: CreateOptions, deps: RuntimeDeps, inBackground: boolean) {
    this.#options = options
    this.#adapter = options.storage
    this.#clock = deps.clock ?? systemClock
    this.#random = deps.random ?? Math.random
    this.#intervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    this.#deadlineMs = Math.max(3 * this.#intervalMs, MIN_PASS_DEADLINE_MS)
    this.#limits = checkedLimits(options)
    this.#reporter = new Reporter({
      logger: options.logger ?? consoleLogger,
      publish: (info) => this.#events.emit('error', info),
      clock: this.#clock,
    })
    this.#events = new Events((event, error, info) =>
      this.#reporter.listenerFailed(event, error, 'code' in info ? info.code : undefined),
    )
    this.#inBackground = inBackground
    this.#asked = options.instances === undefined ? undefined : new Set(options.instances)
    this.#staleness = new Staleness(this.#clock.now())
    const { onExposure } = options
    this.#exposure =
      typeof onExposure === 'function'
        ? exposureSink({
            onExposure,
            clock: this.#clock,
            reportDeferred: (line) => this.#reporter.emitDeferred(line),
          })
        : undefined
  }

  /** Load everything and start the refresh loop; reject with a `StartupError` if the store fails. */
  static async start(options: CreateOptions, deps: RuntimeDeps = {}): Promise<Runtime> {
    checkOptions(options)
    const runtime = new Runtime(options, deps, false)
    runtime.#events.hold()
    await runtime.#load()
    runtime.#schedule()
    // A tick scheduled here runs once every pending promise callback has: the caller's line after
    // `await` has added its listeners by then.
    process.nextTick(() => runtime.#events.release())
    return runtime
  }

  /** Return at once; load and then keep refreshing. Throws for invalid options. */
  static startInBackground(options: CreateOptions, deps: RuntimeDeps = {}): Runtime {
    checkOptions(options)
    const runtime = new Runtime(options, deps, true)
    runtime.#loadInBackground().catch(() => undefined)
    return runtime
  }

  async #load(): Promise<void> {
    const startedAt = this.#clock.now()
    // Held: a program that awaits `create` has nothing else running yet.
    const pass = await this.#boundedPass({ hold: true })
    const problem = startupProblem(pass)
    if (problem !== undefined) throw problem
    this.#warnIfNoExposure()
    this.#finish(pass, startedAt)
  }

  /** The first pass is a refresh like any other: nothing rejects, and the loop tries again. */
  async #loadInBackground(): Promise<void> {
    // Nothing touches the store until the caller has its object.
    await undefined
    if (this.#closed) return
    await this.#refresh(true)
    this.#schedule()
  }

  #warnIfNoExposure(): void {
    if (typeof this.#options.onExposure !== 'function') {
      this.#reporter.emit({
        code: 'EXPOSURES_NOT_RECORDED',
        message: 'onExposure is missing: no exposure will be recorded',
      })
    }
  }

  /**
   * One pass raced against its deadline on the injected clock. Never rejects: a throw, a hang past
   * the deadline or a misbehaving adapter comes back as a failed pass, and a result that arrives
   * after the deadline is ignored. A pass that has its listing comes back at the deadline with what
   * it has read so far, the rest counted as unread.
   */
  #boundedPass(timer?: { readonly hold: boolean }): Promise<Pass> {
    return new Promise<Pass>((resolve) => {
      let settled = false
      let soFar: (() => Pass) | undefined
      const finish = (pass: Pass): void => {
        if (settled) return
        settled = true
        if (this.#deadline !== undefined) {
          this.#clock.clearTimeout(this.#deadline)
          this.#deadline = undefined
        }
        resolve(pass)
      }
      const limit = this.#deadlineMs
      try {
        this.#deadline = this.#clock.setTimeout(
          () => {
            finish(
              soFar?.() ?? {
                ok: false,
                failure: 'unreachable',
                cause: new Error(`the store did not answer within ${limit} ms`),
              },
            )
          },
          limit,
          timer,
        )
        const input: PassInput = {
          adapter: this.#adapter,
          limits: this.#limits,
          // Taken before the store is asked, so a write that lands during the pass shows as a change
          // from this base and is kept at the finish.
          current: this.#snapshot.entries,
          refused: this.#refused,
          nextOrder: () => ++this.#readOrder,
          stopped: () => settled || this.#closed,
          reading: (found) => (soFar = found),
        }
        const pass = this.#asked === undefined ? readListed(input) : readAsked(input, this.#asked)
        pass.then(finish, (cause: unknown) => finish({ ok: false, failure: 'failed', cause }))
      } catch (cause) {
        finish({ ok: false, failure: 'failed', cause })
      }
    })
  }

  /**
   * Replace the snapshot in one assignment: new entries, and fresh views for the registered
   * instances whose documents are in `touched` (all of them when `touched` is `'all'`).
   */
  #swap(entries: ReadonlyMap<string, SnapshotEntry>, touched: readonly string[]): void {
    const views = new Map(this.#snapshot.views)
    const refused: {
      instance: string
      experiment: string
      variation: string
      kind: PayloadProblem['kind']
    }[] = []
    for (const name of touched) {
      const instance = this.#instances.get(name)
      if (instance === undefined) continue
      const { view, problems } = compileInstance(name, entries.get(name), instance.check)
      views.set(name, view)
      for (const problem of problems) refused.push({ instance: name, ...problem })
    }
    this.#snapshot = { entries, views }
    for (const problem of refused) this.#reportPayload(problem)
  }

  #reportPayload(problem: {
    instance: string
    experiment: string
    variation: string
    kind: PayloadProblem['kind']
  }): void {
    this.#reporter.emit({
      code: 'INVALID_PAYLOAD',
      instance: problem.instance,
      message:
        problem.kind === 'locale'
          ? 'a stored locale payload fails the instance check: the locale is ignored for every arm and the experiment keeps serving'
          : 'a stored payload fails the instance check: the experiment is not served',
      fields: { experiment: problem.experiment, variation: problem.variation },
    })
  }

  #schedule(): void {
    if (this.#closed) return
    try {
      const spread = 1 - JITTER_FRACTION + 2 * JITTER_FRACTION * this.#random()
      this.#timer = this.#clock.setTimeout(() => {
        this.#timer = undefined
        this.#refresh()
          .catch(() => undefined)
          .then(() => this.#schedule())
          .catch(() => undefined)
      }, this.#intervalMs * spread)
    } catch {
      // A clock or random source that throws must not end the loop: try again after an interval.
      this.#fallback = systemClock.setTimeout(() => {
        this.#fallback = undefined
        this.#schedule()
      }, this.#intervalMs)
    }
  }

  async #refresh(first = false): Promise<void> {
    const startedAt = this.#clock.now()
    const pass = await this.#boundedPass()
    if (this.#closed) return
    try {
      if (first) this.#warnIfNoExposure()
      this.#finish(pass, startedAt)
    } catch {
      // Whatever went wrong after the read counts as a failed refresh.
      try {
        this.#fail('failed')
      } catch {
        // Nothing left to do: the loop goes on.
      }
    }
  }

  /**
   * Count a refresh that did not fully succeed: the streak, `REFRESH_FAILED` once per streak,
   * `CONFIG_STALE`. `reason` is how the store failed, or that it listed no document (`empty`) or
   * held a refused one (`refused`). `affected` names the documents a pass could not use.
   */
  #fail(reason: StoreFailure | 'empty' | 'refused', affected: readonly string[] = []): void {
    const now = this.#clock.now()
    if (reason === 'empty' || reason === 'refused') {
      this.#reportStale(this.#staleness.failure(now, reason).staleAgeMs, affected)
      return
    }
    const { refreshFailed, staleAgeMs } = this.#staleness.failure(now, 'unreadable')
    if (refreshFailed) {
      this.#reporter.emit({
        code: 'REFRESH_FAILED',
        message:
          'a refresh could not read the store: the last good copy keeps serving, or the default where there is none',
        fields: { error: reason },
      })
    }
    this.#reportStale(staleAgeMs, affected)
  }

  /** Log each document name the store holds as something other than a regular file. */
  #reportSkipped(names: readonly string[]): void {
    for (const name of names) {
      this.#reporter.emit({
        code: 'DOCUMENT_REFUSED',
        instance: name,
        message:
          'a stored document is not a regular file (for example a symbolic link) and is skipped',
        fields: { check: 'not-a-regular-file' },
      })
    }
  }

  /** Apply a pass, at startup or at a refresh: swap in what it read, log, count it, tell listeners. */
  #finish(pass: Pass, startedAt: number): void {
    // A listener told that `onExposure` is missing may have closed it.
    if (this.#closed) return
    if (!this.#ready) this.#problem = startupProblem(pass)
    if (!pass.ok) {
      if (pass.failure === 'empty') this.#reportEmpty()
      else this.#fail(pass.failure)
      return
    }
    // The first listing that answers is the start: it is no `refresh`.
    const wasReady = this.#ready
    const starting = !this.#started
    this.#started = true
    this.#listed = pass.listed
    // The refused-document memory and the DOCUMENT_REFUSED lines below use the pass's reading, even
    // for a name this process wrote during the pass: the next pass reads that name again and
    // corrects both, and what is served is already the written entry.
    this.#refused = pass.refusedVersions
    const { entries, changed, removed } = this.#withoutWritten(pass)
    const touched = [...changed, ...removed]
    if (touched.length > 0) {
      this.#swap(entries, touched)
      for (const name of touched) this.#refreshedOrder.set(name, pass.askedAt(name))
    }
    // A listener told of a refused payload may have closed it.
    if (this.#closed) return
    if (!wasReady && this.#problem === undefined) {
      this.#ready = true
      for (const waiter of this.#waiters) waiter.resolve()
    }
    this.#reportRemoved(removed.filter((name) => !pass.skipped.includes(name)))
    this.#reportRefused(pass.refused)
    this.#reportSkipped(pass.skipped)
    const nothing = pass.listed.size === 0 && this.#asked?.size !== 0
    if (!wasReady && this.#ready && nothing) this.#reportNoDocument()
    if (starting) {
      // A name in the `instances` option that no document has is a likely typing mistake.
      const names = new Set([...this.#instances.keys(), ...(this.#asked ?? [])])
      for (const name of names) this.#reportNotFound(name)
    }
    this.#count(pass, startedAt)
    // Frozen: both events, and every listener, get this same object.
    const moved = Object.freeze({
      changed: Object.freeze([...changed]),
      removed: Object.freeze([...removed]),
    })
    if (!wasReady && this.#ready) this.#becameReady()
    else if (wasReady && (changed.length > 0 || removed.length > 0)) {
      this.#events.emit('change', moved)
    }
    // A refresh that failed to read a document is not a successful refresh: no `refresh`.
    if (!starting && pass.failed === undefined) this.#events.emit('refresh', moved)
  }

  #becameReady(): void {
    // Frozen: a late listener gets this same object.
    const instances = Object.freeze(versionsOf(this.#snapshot.entries).map((i) => Object.freeze(i)))
    this.#events.emit('ready', Object.freeze({ instances }))
    this.#holdWhileAwaited()
  }

  /**
   * Keep the process running while somebody waits for `ready`: a pending `waitUntilReady`, or a
   * `ready` listener that has not been told. A server that opens its port only then has nothing else
   * running, and the refresh timer never holds the process, so with the store down it would end
   * without a word.
   */
  #holdWhileAwaited(): void {
    const awaited =
      !this.#ready && !this.#closed && (this.#waiters.size > 0 || this.#events.awaitsReady)
    if (awaited) {
      this.#hold ??= this.#clock.setTimeout(
        () => {
          this.#hold = undefined
          this.#holdWhileAwaited()
        },
        MAX_WAIT_MS,
        { hold: true },
      )
    } else if (this.#hold !== undefined) {
      this.#clock.clearTimeout(this.#hold)
      this.#hold = undefined
    }
  }

  /** Say why a default was served, when it is because this server lacks the instance's document. */
  #explainDefault(name: string): void {
    if (this.#isAsked(name)) {
      if (this.#inBackground) this.#sayNotReady()
      return
    }
    if (this.#notLoadedSaid.has(name) || this.#closed) return
    this.#notLoadedSaid.add(name)
    this.#reporter.emitDeferred({
      code: 'INSTANCE_NOT_LOADED',
      instance: name,
      message:
        'getVariation served a default because this server does not hold the instance: name it in the instances option, or call refreshInstance first',
    })
  }

  #isAsked(name: string): boolean {
    return this.#asked === undefined || this.#asked.has(name)
  }

  /** Once per object: a default was served while something the store lists was not loaded. */
  #sayNotReady(): void {
    if (this.#ready || this.#notReadySaid || this.#closed) return
    this.#notReadySaid = true
    this.#reporter.emitDeferred({
      code: 'NOT_READY',
      message: 'getVariation served a default before everything the store lists was loaded',
    })
  }

  waitUntilReady(options?: { readonly timeoutMs?: number }): Promise<void> {
    const timeoutMs = options?.timeoutMs
    if (
      timeoutMs !== undefined &&
      !(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_WAIT_MS)
    ) {
      return Promise.reject(new RangeError(`timeoutMs must be an integer from 1 to ${MAX_WAIT_MS}`))
    }
    if (this.#ready) return Promise.resolve()
    if (this.#closed) {
      return rejectLater(closedBeforeReady())
    }
    return new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        this.#waiters.delete(waiter)
        if (timer !== undefined) this.#clock.clearTimeout(timer)
        this.#holdWhileAwaited()
      }
      const waiter: Waiter = {
        resolve: () => {
          settle()
          resolve()
        },
        reject: (error) => {
          settle()
          reject(error)
        },
      }
      const timer =
        timeoutMs === undefined
          ? undefined
          : this.#clock.setTimeout(() => waiter.reject(this.#stillLoading(timeoutMs)), timeoutMs)
      this.#waiters.add(waiter)
      this.#holdWhileAwaited()
    })
  }

  #stillLoading(timeoutMs: number): StartupError {
    const why = this.#problem?.message ?? 'the store has not answered yet'
    return startupError(
      'NOT_READY',
      `not ready after ${timeoutMs} ms: ${why}. Loading goes on`,
      this.#problem,
    )
  }

  on<E extends ChameleonEvent>(event: E, listener: ChameleonListener<E>): this {
    this.#events.on(event, listener)
    this.#holdWhileAwaited()
    return this
  }

  off<E extends ChameleonEvent>(event: E, listener: ChameleonListener<E>): this {
    this.#events.off(event, listener)
    this.#holdWhileAwaited()
    return this
  }

  /** Ready with nothing: right for a new store, and the only sign of a wrong one. */
  #reportNoDocument(): void {
    this.#reporter.emit({
      code: 'STORE_EMPTY',
      level: 'warn',
      message: `the store holds ${this.#asked === undefined ? 'no instance document, so every instance serves its default' : 'none of the instances this server was asked for, so each serves its default'}: a new store, or the wrong bucket, prefix or folder`,
    })
  }

  #reportEmpty(): void {
    this.#reporter.emit({
      code: 'STORE_EMPTY',
      message: `${this.#asked === undefined ? 'the store lists no instance document although this server holds some' : 'the store has no document for any instance this server holds'}: the last good copy keeps serving. The files were deleted or moved, or the bucket, prefix or folder is wrong`,
    })
    this.#fail('empty')
  }

  #reportRemoved(names: readonly string[]): void {
    for (const name of names) {
      this.#reporter.emit({
        code: 'INSTANCE_REMOVED',
        instance: name,
        message: 'a stored document is gone: its instance serves its default',
      })
    }
  }

  /** Say that the store has no document for a name, unless it has not been listed yet. */
  #reportNotFound(name: string): void {
    // Of an instance this server was not asked to hold, it does not know.
    if (!this.#started || !this.#isAsked(name)) return
    if (this.#listed.has(name) || this.#snapshot.entries.has(name)) return
    this.#reporter.emit({
      code: 'INSTANCE_NOT_FOUND',
      instance: name,
      message:
        'the store has no document for this instance, so it serves its default: expected before its first experiment is created, otherwise check the name',
    })
  }

  #reportRefused(refused: readonly { readonly name: string; readonly loaded: Loaded }[]): void {
    for (const { name, loaded } of refused) {
      if (loaded.kind !== 'refused') continue
      this.#reporter.emit({
        code: 'DOCUMENT_REFUSED',
        instance: name,
        message: this.#snapshot.entries.has(name)
          ? 'a stored document was refused and is not served: the last good copy keeps serving'
          : 'a stored document was refused and is not served: its instance serves its default',
        fields: {
          check: loaded.problem.rule,
          ...(loaded.problem.rule === 'size'
            ? {
                maxDocumentBytes: this.#limits.maxDocumentBytes,
                ...(loaded.sizeBytes === undefined ? {} : { sizeBytes: loaded.sizeBytes }),
              }
            : {}),
        },
      })
    }
  }

  /** Count the pass as successful or not, naming the documents at fault when only some are. */
  #count(pass: Pass & { readonly ok: true }, startedAt: number): void {
    const atFault = [...pass.refused.map(({ name }) => name), ...pass.unread].sort()
    const affected = atFault.length < pass.listed.size - pass.skipped.length ? atFault : []
    if (pass.failed !== undefined) {
      this.#fail(pass.failed.failure, affected)
    } else if (pass.refused.length > 0) {
      this.#fail('refused', affected)
    } else {
      const recovered = this.#staleness.success(this.#clock.now(), startedAt)
      if (recovered !== null) {
        this.#reporter.emit({
          code: 'CONFIG_RECOVERED',
          message: 'the store is being read again',
          fields: { staleMs: recovered.staleMs },
        })
      }
    }
  }

  /**
   * What a finished pass may install. A document this process wrote while the pass ran is newer
   * than anything the pass read, so for every instance whose current entry is no longer the one the
   * pass started from, the current entry stays and the pass's reading of it is dropped. The same goes
   * for an instance that `refreshInstance` took on or `releaseInstance` let go meanwhile.
   */
  #withoutWritten(pass: Pass & { readonly ok: true }): {
    readonly entries: ReadonlyMap<string, SnapshotEntry>
    readonly changed: readonly string[]
    readonly removed: readonly string[]
  } {
    const live = this.#snapshot.entries
    const written = new Set<string>()
    for (const name of new Set([...pass.base.keys(), ...live.keys()])) {
      if (live.get(name) !== pass.base.get(name)) written.add(name)
    }
    // Let go of while the pass was reading it.
    for (const name of pass.changed) if (!this.#isAsked(name)) written.add(name)
    if (written.size === 0) {
      return { entries: pass.entries, changed: pass.changed, removed: pass.removed }
    }
    const entries = new Map(pass.entries)
    for (const name of written) {
      const entry = live.get(name)
      if (entry === undefined) entries.delete(name)
      else entries.set(name, entry)
    }
    return {
      entries,
      changed: pass.changed.filter((name) => !written.has(name)),
      removed: pass.removed.filter((name) => !written.has(name)),
    }
  }

  #reportStale(ageMs: number | null, affected: readonly string[]): void {
    if (ageMs === null) return
    const more = affected.length - NAMES_IN_MESSAGE
    const names =
      affected.slice(0, NAMES_IN_MESSAGE).join(', ') + (more > 0 ? ` and ${more} more` : '')
    this.#reporter.emit({
      code: 'CONFIG_STALE',
      message:
        affected.length === 0
          ? 'the configuration has not been refreshed for a long time: the last good copy keeps serving, or the default where there is none'
          : `some instances have not been refreshed for a long time, their documents refused or unread: ${names}. The other instances are current`,
      fields: { ageMs, ...(affected.length === 0 ? {} : { instances: affected }) },
    })
  }

  getInstance<T>(name: string, options: InstanceOptions<T>): RuntimeInstance<T> {
    assertValidName(name, 'instance')
    const frozen = freezeJson(options?.default)
    if (!frozen.ok) {
      throw new ValidationError('INVALID_PAYLOAD', 'the default must be plain JSON data')
    }
    const existing = this.#instances.get(name)
    if (existing !== undefined) {
      if (!jsonEqual(existing.default as JsonValue, frozen.value)) {
        throw new ValidationError(
          'DEFAULT_MISMATCH',
          `getInstance was called again for '${name}' with a different default`,
        )
      }
      return existing as RuntimeInstance<T>
    }
    const { validate } = options
    if (validate !== undefined && typeof validate !== 'function') {
      throw new TypeError('validate must be a function')
    }
    const check = makeCheck(frozen.value, validate)
    if (validate !== undefined && !check(frozen.value)) {
      throw new ValidationError('INVALID_PAYLOAD', 'the default fails its own validate')
    }
    const instance = new RuntimeInstance<unknown>(
      name,
      frozen.value,
      check,
      (n) => this.#viewOf(n),
      (line) => this.#reporter.emitDeferred(line),
      this.#exposure,
      this.#managementContext(name, check),
      this.#inBackground || this.#asked !== undefined
        ? () => this.#explainDefault(name)
        : undefined,
    )
    this.#instances.set(name, instance)
    this.#swap(this.#snapshot.entries, [name])
    this.#reportNotFound(name)
    return instance as RuntimeInstance<T>
  }

  /**
   * The management calls for the instance called `name`, with no default and no payload check. Its
   * synchronous listings read this runtime's snapshot, which a write through it updates.
   */
  manage(name: string): ManagementHandle {
    assertValidName(name, 'instance')
    return new Management<JsonValue>(this.#managementContext(name, undefined))
  }

  #managementContext(name: string, check: PayloadCheck | undefined): ManagementContext {
    return {
      name,
      adapter: this.#adapter,
      limits: this.#limits,
      clock: this.#clock,
      ...(check === undefined ? {} : { check }),
      readOrder: () => ++this.#readOrder,
      held: () => this.#snapshot.entries.get(name),
      observed: (copy, order, wrote) => {
        if (wrote !== undefined) this.#remember(name, copy, order, wrote)
      },
    }
  }

  /**
   * A document this process just wrote is the freshest copy: serve it without waiting for a
   * refresh. Writes to one instance are compare-and-set, so each later write read the document its
   * predecessor wrote, after that write landed and so after the predecessor's own read came back:
   * the order the reads came back in is the order the writes landed in. A result that arrives
   * after a later write's result is older and is dropped. So is one that arrives after a refresh
   * which asked the store later than this write's own read did, and got something else than the
   * document this write replaced: it saw this write, or one after it. It never rejects the call whose
   * write already landed: if the copy cannot be installed the next refresh serves the document.
   */
  #remember(name: string, copy: StoredCopy, order: number, wrote: Replaced): void {
    if (order < (this.#rememberedOrder.get(name) ?? 0)) return
    const refreshed = (this.#refreshedOrder.get(name) ?? 0) > order
    if (refreshed && this.#snapshot.entries.get(name)?.version !== wrote.version) return
    try {
      const entries = new Map(this.#snapshot.entries)
      entries.set(name, entryOf(name, copy))
      this.#asked?.add(name)
      this.#swap(entries, [name])
      this.#rememberedOrder.set(name, order)
    } catch {
      // The write has landed and the store is unaffected; only this process's copy is behind.
    }
  }

  async refreshInstance(
    name: string,
    options?: { readonly configVersion?: string },
  ): Promise<{ readonly configVersion: string | null }> {
    assertValidName(name, 'instance')
    const asked = options?.configVersion
    if (asked !== undefined && typeof asked !== 'string') {
      throw new TypeError('configVersion must be a string')
    }
    if (asked !== undefined && this.#shown().get(name)?.configVersion === asked) {
      return { configVersion: asked }
    }
    if (this.#closed) return rejectLater(closedBeforeRead())
    return this.#instanceReads.get(name, ({ configVersion }) => configVersion === asked)
  }

  /** Read one instance's document, serve what came back, and say which version is held then. */
  async #readInstance(name: string): Promise<{ readonly configVersion: string | null }> {
    for (;;) {
      // Also for a call that waited for another one's read, which close() has ended.
      if (this.#closed) throw closedBeforeRead()
      const before = this.#snapshot.entries.get(name)
      const order = ++this.#readOrder
      const loaded = await this.#boundedRead(name, before?.version)
      // A refresh or a write of this process put another document in place meanwhile. Versions do not
      // say which of two documents is newer, so the store is asked again.
      if (this.#closed || this.#snapshot.entries.get(name) !== before) continue
      this.#refreshedOrder.set(name, order)
      if (loaded.kind === 'gone') {
        this.#install(name, undefined)
        return { configVersion: null }
      }
      const entry = loaded.kind === 'ok' ? loaded.entry : before
      if (entry === undefined || (loaded.kind !== 'ok' && loaded.kind !== 'unchanged')) {
        throw instanceReadError(name, loaded)
      }
      this.#readAlone.add(name)
      this.#asked?.add(name)
      if (entry !== before) this.#install(name, entry)
      return { configVersion: entry.configVersion }
    }
  }

  releaseInstance(name: string): void {
    assertValidName(name, 'instance')
    if (this.#asked === undefined) {
      throw new TypeError(
        'releaseInstance needs the instances option: without it a server holds every instance in the store',
      )
    }
    this.#asked.delete(name)
    this.#notLoadedSaid.delete(name)
    this.#readAlone.delete(name)
    this.#rememberedOrder.delete(name)
    this.#refreshedOrder.delete(name)
    this.#instances.get(name)?.letGo()
    this.#instances.delete(name)
    const entries = new Map(this.#snapshot.entries)
    const views = new Map(this.#snapshot.views)
    entries.delete(name)
    views.delete(name)
    this.#snapshot = { entries, views }
  }

  /** One read of one document that always answers: at the deadline or at `close()` as a failed read. */
  #boundedRead(name: string, known: string | undefined): Promise<Loaded> {
    return new Promise((resolve) => {
      const settle = (loaded: Loaded): void => {
        this.#clock.clearTimeout(timer)
        this.#giveUp.delete(giveUp)
        resolve(loaded)
      }
      const giveUp = (): void => {
        const cause = new Error(`the store did not answer within ${this.#deadlineMs} ms`)
        settle({ kind: 'failed', failure: 'unreachable', cause })
      }
      // Held: the caller is waiting, and the program may have nothing else running.
      const timer = this.#clock.setTimeout(giveUp, this.#deadlineMs, { hold: true })
      this.#giveUp.add(giveUp)
      loadDocument(this.#adapter, name, known, this.#limits).then(settle, () => giveUp())
    })
  }

  /** Put one instance's document in place, or take it away, outside a pass; tell the listeners. */
  #install(name: string, entry: SnapshotEntry | undefined): void {
    const entries = new Map(this.#snapshot.entries)
    if (entry !== undefined) entries.set(name, entry)
    else if (!entries.delete(name)) return
    this.#swap(entries, [name])
    if (entry === undefined) this.#reportRemoved([name])
    if (!this.#ready) return
    const names = Object.freeze([name])
    const none = Object.freeze([])
    this.#events.emit(
      'change',
      Object.freeze(
        entry === undefined ? { changed: none, removed: names } : { changed: names, removed: none },
      ),
    )
  }

  #viewOf(name: string): InstanceView {
    if (!this.#started && !this.#readAlone.has(name)) {
      return emptyView(name)
    }
    return this.#snapshot.views.get(name) ?? emptyView(name)
  }

  status(): RuntimeStatus {
    const at = this.#staleness.lastSuccess
    return {
      ready: this.#ready,
      lastGoodRefreshAt: at === null ? null : new Date(at).toISOString(),
      instances: versionsOf(this.#shown()),
    }
  }

  /**
   * Until a listing has answered, a document written by this process is held and not served, unless
   * `refreshInstance` has read it.
   */
  #shown(): ReadonlyMap<string, SnapshotEntry> {
    const { entries } = this.#snapshot
    return this.#started
      ? entries
      : new Map([...entries].filter(([name]) => this.#readAlone.has(name)))
  }

  getAllInstances(): readonly string[] {
    return [...this.#shown().keys()].sort()
  }

  getActiveInstances(): readonly string[] {
    return [...this.#shown().values()]
      .filter((entry) => entry.experiments.some((held) => held.view.state === 'live'))
      .map((entry) => entry.name)
      .sort()
  }

  close(): Promise<void> {
    this.#closed = true
    this.#events.close()
    for (const waiter of this.#waiters) waiter.reject(closedBeforeReady())
    this.#holdWhileAwaited()
    for (const giveUp of this.#giveUp) giveUp()
    if (this.#timer !== undefined) {
      this.#clock.clearTimeout(this.#timer)
      this.#timer = undefined
    }
    if (this.#fallback !== undefined) {
      systemClock.clearTimeout(this.#fallback)
      this.#fallback = undefined
    }
    if (this.#deadline !== undefined) {
      this.#clock.clearTimeout(this.#deadline)
      this.#deadline = undefined
    }
    return Promise.resolve()
  }
}
