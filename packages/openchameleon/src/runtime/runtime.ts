import { StartupError, ValidationError } from '../core/errors.js'
import type { StartupErrorCode } from '../core/errors.js'
import { freezeJson } from '../core/json.js'
import type { JsonValue } from '../core/json.js'
import { assertValidName } from '../core/names.js'
import { jsonEqual } from '../core/lifecycle.js'
import { matchesShape } from '../core/shape.js'
import type { IStorageAdapter } from '../storage/adapter.js'
import { instanceNameFromKey } from '../storage/instance-keys.js'
import { systemClock } from './clock.js'
import type { Clock, Random, TimerHandle } from './clock.js'
import { exposureSink } from './exposure.js'
import { Management } from './management.js'
import type { ManagementContext, StoredCopy } from './management.js'
import type { Expose } from './exposure.js'
import { checkedMaxDocumentBytes, entryOf, loadDocument, mapLimit } from './documents.js'
import type { Loaded, StoreFailure } from './documents.js'
import { Reporter } from './reporter.js'
import type { Line } from './reporter.js'
import { serve } from './serve.js'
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
  CreateOptions,
  GetVariationOptions,
  Instance,
  InstanceOptions,
  Logger,
  ManagementHandle,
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

/**
 * Under `startup: 'serve-defaults'` the first pass is bounded at this long, or at the pass deadline
 * when that is shorter, so a hung store cannot hold `create()` past a typical readiness probe.
 */
export const SERVE_DEFAULTS_FIRST_PASS_MS = 5_000

/** Documents read at once. */
const READ_CONCURRENCY = 8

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

/** What one pass over the store found. */
type Pass =
  | { readonly ok: false; readonly failure: StoreFailure; readonly cause?: unknown }
  | {
      readonly ok: true
      /** The entries the pass started from: a write that lands during the pass replaces one of them. */
      readonly base: ReadonlyMap<string, SnapshotEntry>
      readonly entries: ReadonlyMap<string, SnapshotEntry>
      readonly changed: readonly string[]
      readonly removed: readonly string[]
      /** Every document the listing shows that is refused: new refusals and ones remembered. */
      readonly refused: readonly { readonly name: string; readonly loaded: Loaded }[]
      /** The refused documents' versions, kept so an unchanged one is not downloaded again. */
      readonly refusedVersions: ReadonlyMap<string, RefusedDocument>
      /** The instances whose stored name the adapter skipped because it is not a regular file. */
      readonly skipped: readonly string[]
      /** The first read that failed: its document keeps its last good copy. */
      readonly failed?: { readonly failure: StoreFailure; readonly cause?: unknown }
    }

interface RefusedDocument {
  readonly version: string
  readonly loaded: Loaded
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
  readonly #context: ServeContext

  constructor(
    name: string,
    defaultValue: T,
    readonly check: PayloadCheck,
    private readonly read: (name: string) => InstanceView,
    private readonly report: (line: Line) => void,
    private readonly expose: Expose | undefined,
    management: ManagementContext,
  ) {
    super(management)
    this.default = defaultValue
    this.#context = {
      name,
      default: defaultValue as JsonValue,
      report,
      ...(expose === undefined ? {} : { expose }),
    }
  }

  getVariation(id: string | number, options?: GetVariationOptions): Variation<T> {
    return serve(this.#context, this.view(), id, options) as unknown as Variation<T>
  }

  /** What the request path reads: the instance's current, immutable view. */
  view(): InstanceView {
    return this.read(this.name)
  }
}

function startupError(code: StartupErrorCode, message: string, cause?: unknown): StartupError {
  return new StartupError(code, message, cause === undefined ? undefined : { cause })
}

/**
 * The runtime behind `OpenChameleon.create`: it loads every instance's document, serves them from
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
  readonly #maxDocumentBytes: number
  readonly #instances = new Map<string, RuntimeInstance<unknown>>()
  readonly #staleness: Staleness
  readonly #exposure: Expose | undefined
  #snapshot: Snapshot = { entries: new Map(), views: new Map() }
  #timer: TimerHandle | undefined
  #deadline: TimerHandle | undefined
  #fallback: TimerHandle | undefined
  #refused: ReadonlyMap<string, RefusedDocument> = new Map()
  #readOrder = 0
  readonly #rememberedOrder = new Map<string, number>()
  #closed = false
  /** True from a startup the store failed (under `startup: 'serve-defaults'`) until the first good pass. */
  #degraded = false

  private constructor(options: CreateOptions, deps: RuntimeDeps) {
    this.#options = options
    this.#adapter = options.storage
    this.#clock = deps.clock ?? systemClock
    this.#random = deps.random ?? Math.random
    this.#intervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    this.#maxDocumentBytes = checkedMaxDocumentBytes(options.maxDocumentBytes)
    this.#reporter = new Reporter({
      logger: options.logger ?? consoleLogger,
      hooks: options,
      clock: this.#clock,
    })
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

  /** Load everything, call `onStart` and start the refresh loop; reject with a `StartupError` if the store fails. */
  static async start(options: CreateOptions, deps: RuntimeDeps = {}): Promise<Runtime> {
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
    checkedMaxDocumentBytes(options.maxDocumentBytes)
    const { startup } = options
    if (startup !== undefined && startup !== 'fail-fast' && startup !== 'serve-defaults') {
      throw new RangeError("startup must be 'fail-fast' or 'serve-defaults'")
    }
    const runtime = new Runtime(options, deps)
    await runtime.#load()
    runtime.#schedule()
    return runtime
  }

  async #load(): Promise<void> {
    const pass = await this.#boundedPass(
      this.#options.startup === 'serve-defaults' ? SERVE_DEFAULTS_FIRST_PASS_MS : undefined,
    )
    const failure = pass.ok ? pass.failed : pass
    if (failure !== undefined) {
      if (this.#options.startup === 'serve-defaults') {
        // The store failed, not the app's options: serve every default, record nothing, and let the
        // refresh loop find the store when it is back. The first failure raises the usual alerts.
        this.#degraded = true
        this.#warnIfNoExposure()
        this.#fail(failure.failure)
        return
      }
      const cause = 'cause' in failure ? failure.cause : undefined
      if (failure.failure === 'accessDenied') {
        throw startupError(
          'STORE_ACCESS_DENIED',
          'the store refused access: the credentials need read and list on the prefix',
          cause,
        )
      }
      throw startupError('STORE_UNREACHABLE', 'the store could not be reached or read', cause)
    }
    if (!pass.ok) return
    const first = pass.refused[0]
    if (first !== undefined && first.loaded.kind === 'refused') {
      const { problem } = first.loaded
      const where = problem.path === '' ? '' : ` at ${problem.path}`
      throw problem.rule === 'formatVersion'
        ? startupError(
            'UNKNOWN_FORMAT_VERSION',
            `the document of instance '${first.name}' has a format version newer than this library reads: upgrade openchameleon`,
          )
        : startupError(
            'INVALID_DOCUMENT',
            `the document of instance '${first.name}' is invalid: ${problem.message}${where}`,
          )
    }
    this.#swap(pass.entries, [])
    this.#reportSkipped(pass.skipped)
    this.#warnIfNoExposure()
    this.#callOnStart(pass.entries)
  }

  #warnIfNoExposure(): void {
    if (typeof this.#options.onExposure !== 'function') {
      this.#reporter.emit({
        code: 'EXPOSURES_NOT_RECORDED',
        message: 'onExposure is missing: no exposure will be recorded',
      })
    }
  }

  #callOnStart(entries: ReadonlyMap<string, SnapshotEntry>): void {
    const instances = [...entries.values()]
      .map(({ name, configVersion }) => ({ name, configVersion }))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
    const { onStart } = this.#options
    if (onStart !== undefined) this.#reporter.callHook('onStart', () => onStart({ instances }))
  }

  /**
   * One pass raced against its deadline on the injected clock. Never rejects: a throw, a hang past
   * the deadline or a misbehaving adapter comes back as a failed pass, and a result that arrives
   * after the deadline is ignored.
   */
  #boundedPass(boundMs?: number): Promise<Pass> {
    return new Promise<Pass>((resolve) => {
      let settled = false
      const abandoned = { aborted: false }
      const finish = (pass: Pass): void => {
        if (settled) return
        settled = true
        abandoned.aborted = true
        if (this.#deadline !== undefined) {
          this.#clock.clearTimeout(this.#deadline)
          this.#deadline = undefined
        }
        resolve(pass)
      }
      const deadline = Math.max(3 * this.#intervalMs, MIN_PASS_DEADLINE_MS)
      const limit = boundMs === undefined ? deadline : Math.min(boundMs, deadline)
      try {
        this.#deadline = this.#clock.setTimeout(() => {
          finish({
            ok: false,
            failure: 'unreachable',
            cause: new Error(`the store did not answer within ${limit} ms`),
          })
        }, limit)
        this.#readPass(abandoned).then(finish, (cause: unknown) =>
          finish({ ok: false, failure: 'failed', cause }),
        )
      } catch (cause) {
        finish({ ok: false, failure: 'failed', cause })
      }
    })
  }

  /** One listing, then a read of each document that is new or changed. Applies nothing. */
  async #readPass(abandoned: { readonly aborted: boolean }): Promise<Pass> {
    // The snapshot the pass starts from is taken before the listing, so a write that lands while
    // the listing is in flight shows as a change from this base and is kept at the finish.
    const current = this.#snapshot.entries
    let listed
    try {
      listed = await this.#adapter.list('', { maxBytes: this.#maxDocumentBytes })
    } catch (cause) {
      return { ok: false, failure: 'failed', cause }
    }
    if (!listed.ok) return { ok: false, failure: listed.kind }
    const skipped: string[] = []
    for (const key of listed.skipped ?? []) {
      const name = instanceNameFromKey(key)
      if (name !== null) skipped.push(name)
    }
    const versions = new Map<string, string>()
    for (const { key, version } of listed.entries) {
      const name = instanceNameFromKey(key)
      if (name !== null) versions.set(name, version)
    }
    const entries = new Map(current)
    const changed: string[] = []
    const removed = new Set<string>()
    for (const name of current.keys()) {
      if (!versions.has(name)) {
        entries.delete(name)
        removed.add(name)
      }
    }
    const refusedVersions = new Map<string, RefusedDocument>()
    const refused: { name: string; loaded: Loaded }[] = []
    const toRead: string[] = []
    for (const [name, version] of [...versions].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (current.get(name)?.version === version) continue
      const known = this.#refused.get(name)
      if (known !== undefined && known.version === version) {
        refusedVersions.set(name, known)
        refused.push({ name, loaded: known.loaded })
      } else {
        toRead.push(name)
      }
    }
    const results = await mapLimit(
      toRead,
      READ_CONCURRENCY,
      (name) =>
        loadDocument(this.#adapter, name, current.get(name)?.version, this.#maxDocumentBytes),
      () => abandoned.aborted,
    )
    let failed: { failure: StoreFailure; cause?: unknown } | undefined
    for (const [i, loaded] of results.entries()) {
      const name = toRead[i] as string
      if (loaded === undefined) continue
      switch (loaded.kind) {
        case 'failed':
          failed ??= {
            failure: loaded.failure,
            ...(loaded.cause === undefined ? {} : { cause: loaded.cause }),
          }
          break
        case 'ok':
          entries.set(name, loaded.entry)
          changed.push(name)
          break
        case 'gone':
          if (entries.delete(name)) removed.add(name)
          break
        case 'refused':
          refused.push({ name, loaded })
          refusedVersions.set(name, { version: versions.get(name) as string, loaded })
          break
        case 'unchanged':
          break
      }
    }
    refused.sort((a, b) => (a.name < b.name ? -1 : 1))
    return {
      ok: true,
      base: current,
      entries,
      changed,
      removed: [...removed].sort(),
      refused,
      refusedVersions,
      skipped: skipped.sort(),
      ...(failed === undefined ? {} : { failed }),
    }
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

  async #refresh(): Promise<void> {
    const pass = await this.#boundedPass()
    if (this.#closed) return
    try {
      this.#finish(pass)
    } catch {
      // Whatever went wrong after the read counts as a failed refresh.
      try {
        this.#fail('failed')
      } catch {
        // Nothing left to do: the loop goes on.
      }
    }
  }

  /** Count a refresh that failed: the streak, `REFRESH_FAILED` once per streak, `CONFIG_STALE`. */
  #fail(error: StoreFailure, refusedOnly = false): void {
    const { refreshFailed, staleAgeMs } = this.#staleness.failure(this.#clock.now(), !refusedOnly)
    if (refreshFailed) {
      this.#reporter.emit({
        code: 'REFRESH_FAILED',
        message: 'a refresh could not read the store: the last good copy keeps serving',
        fields: { error },
      })
    }
    this.#reportStale(staleAgeMs)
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

  #finish(pass: Pass): void {
    if (!pass.ok) {
      this.#fail(pass.failure)
      return
    }
    const failure = pass.failed?.failure
    if (this.#degraded && failure !== undefined) {
      // Still no complete read: nothing is installed, so no instance leaves its default.
      this.#fail(failure)
      return
    }
    const starting = this.#degraded
    this.#degraded = false
    // The refused-document memory and the DOCUMENT_REFUSED lines below use the pass's reading, even
    // for a name this process wrote during the pass: the next pass reads that name again and
    // corrects both, and what is served is already the written entry.
    this.#refused = pass.refusedVersions
    const { entries, changed, removed } = this.#withoutWritten(pass)
    if (changed.length > 0 || removed.length > 0) {
      this.#swap(entries, [...changed, ...removed])
    }
    for (const { name, loaded } of pass.refused) {
      if (loaded.kind !== 'refused') continue
      this.#reporter.emit({
        code: 'DOCUMENT_REFUSED',
        instance: name,
        message:
          'a stored document was refused and is not served: the last good copy keeps serving',
        fields: {
          check: loaded.problem.rule,
          ...(loaded.problem.rule === 'size'
            ? {
                maxDocumentBytes: this.#maxDocumentBytes,
                ...(loaded.sizeBytes === undefined ? {} : { sizeBytes: loaded.sizeBytes }),
              }
            : {}),
        },
      })
    }
    this.#reportSkipped(pass.skipped)
    if (pass.failed !== undefined) {
      this.#fail(pass.failed.failure)
    } else if (pass.refused.length > 0) {
      this.#fail('failed', true)
    } else {
      const recovered = this.#staleness.success(this.#clock.now())
      if (recovered !== null) {
        this.#reporter.emit({
          code: 'CONFIG_RECOVERED',
          message: 'the store is being read again',
          fields: { staleMs: recovered.staleMs },
        })
      }
    }
    if (starting) {
      // The first complete read is the start that `create` could not make: `onStart`, not `onRefresh`.
      this.#callOnStart(this.#snapshot.entries)
      return
    }
    // A refresh that failed to read a document is not a successful refresh: no `onRefresh`.
    const { onRefresh } = this.#options
    const info = { changed, removed }
    if (pass.failed === undefined && onRefresh !== undefined)
      this.#reporter.callHook('onRefresh', () => onRefresh(info))
  }

  /**
   * What a finished pass may install. A document this process wrote while the pass ran is newer
   * than anything the pass read, so for every instance whose current entry is no longer the one the
   * pass started from, the current entry stays and the pass's reading of it is dropped.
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

  #reportStale(ageMs: number | null): void {
    if (ageMs === null) return
    this.#reporter.emit({
      code: 'CONFIG_STALE',
      message:
        'the configuration has not been refreshed for a long time: the last good copy keeps serving',
      fields: { ageMs },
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
    )
    this.#instances.set(name, instance)
    this.#swap(this.#snapshot.entries, [name])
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
      maxDocumentBytes: this.#maxDocumentBytes,
      clock: this.#clock,
      ...(check === undefined ? {} : { check }),
      readOrder: () => ++this.#readOrder,
      held: () => this.#snapshot.entries.get(name)?.experiments ?? [],
      observed: (copy, wrote, order) => {
        if (wrote) this.#remember(name, copy, order)
      },
    }
  }

  /**
   * A document this process just wrote is the freshest copy: serve it without waiting for a
   * refresh. Writes to one instance are compare-and-set, so each later write read the document its
   * predecessor wrote, after that write landed and so after the predecessor's own read came back:
   * the order the reads came back in is the order the writes landed in. A result that arrives
   * after a later write's result is older and is dropped. It never rejects the call whose write
   * already landed: if the copy cannot be installed the next refresh serves the document.
   */
  #remember(name: string, copy: StoredCopy, order: number): void {
    if (order < (this.#rememberedOrder.get(name) ?? 0)) return
    try {
      const entries = new Map(this.#snapshot.entries)
      entries.set(name, entryOf(name, copy.document, copy.version, copy.bytes))
      this.#swap(entries, [name])
      this.#rememberedOrder.set(name, order)
    } catch {
      // The write has landed and the store is unaffected; only this process's copy is behind.
    }
  }

  #viewOf(name: string): InstanceView {
    if (this.#degraded) return compileInstance(name, undefined, () => true).view
    return this.#snapshot.views.get(name) ?? compileInstance(name, undefined, () => true).view
  }

  getAllInstances(): readonly string[] {
    return [...this.#snapshot.entries.keys()].sort()
  }

  getActiveInstances(): readonly string[] {
    return [...this.#snapshot.entries.values()]
      .filter((entry) => entry.experiments.some((held) => held.view.state === 'live'))
      .map((entry) => entry.name)
      .sort()
  }

  close(): Promise<void> {
    this.#closed = true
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
