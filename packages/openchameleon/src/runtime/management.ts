import { randomInt } from 'node:crypto'
import type {
  DocumentLimits,
  StoredArm,
  StoredDocument,
  StoredExperiment,
} from '../core/document.js'
import { serializeDocument, checkedLimits } from '../core/document.js'
import { ConflictError, StartupError, StorageError, ValidationError } from '../core/errors.js'
import type { StartupErrorCode } from '../core/errors.js'
import type { JsonValue } from '../core/json.js'
import { assertValidName } from '../core/names.js'
import { mergeOverlay } from '../core/overlay.js'
import {
  activateExperiment,
  archiveExperiment,
  createExperiment,
  deactivateExperiment,
  deleteExperiment,
  EMPTY_DOCUMENT,
  swapExperiment,
  unarchiveExperiment,
  updateExperiment,
  viewOf,
} from '../core/lifecycle.js'
import type { ChangeMeta } from '../core/lifecycle.js'
import type { IStorageAdapter } from '../storage/adapter.js'
import { configVersion } from '../storage/config-version.js'
import { instanceKey } from '../storage/instance-keys.js'
import { systemClock } from './clock.js'
import type { Clock } from './clock.js'
import { entryOf, readDocument, UNREACHABLE_MESSAGE } from './documents.js'
import type { StoredCopy } from './documents.js'
import { toExperiment } from './experiment.js'
import { writeCheck } from './payload-check.js'
import type { PayloadCheck, SnapshotEntry } from './snapshot.js'
import type {
  ArmInput,
  CreateExperimentOptions,
  Experiment,
  ExperimentChanges,
  ExperimentRef,
  ExperimentSpec,
  ExperimentsRead,
  ManageOptions,
  ManagementHandle,
  Swapped,
  WriteOptions,
} from './types.js'

/** What a write replaced: the version of the document that was there, `undefined` for none. */
export interface Replaced {
  readonly version: string | undefined
}

/** What a management handle needs from whoever owns it; the owner decides what "in memory" means. */
export interface ManagementContext {
  readonly name: string
  readonly adapter: IStorageAdapter
  readonly limits: DocumentLimits
  /** The time of a change; only `now` is used, so no timer is ever started. */
  readonly clock?: Pick<Clock, 'now'>
  /** Draws an experiment's seed: a whole number from 0 to 4,294,967,295. */
  readonly seed?: () => number
  /** Payloads written are checked with this, when the handle has a default or a `validate`. */
  readonly check?: PayloadCheck
  /** The instance's document as the handle's owner holds it in memory, when it holds one. */
  readonly held: () => SnapshotEntry | undefined
  /**
   * A number that grows with each call: taken the moment a call's read comes back, it orders the
   * writes of one instance, because each write read the document its predecessor wrote.
   */
  readonly readOrder: () => number
  /**
   * Told of every document a call read or wrote successfully, with the `readOrder` number taken when
   * that call's read came back.
   */
  readonly observed?: (copy: StoredCopy, order: number, wrote?: Replaced) => void
}

/** What tests, and only tests, inject: the clock behind each change's time and the seed source. */
export interface ManagementDeps {
  readonly clock?: Pick<Clock, 'now'>
  readonly seed?: () => number
}

// Every value equally likely. A seed is never derived from another one: some pairs of seeds one bit
// apart put short ids in measurably linked buckets.
const randomSeed = (): number => randomInt(0, 2 ** 32)

/** A document of the instance and its hash, for the results made from it. */
type Versioned = Pick<StoredCopy, 'document' | 'configVersion'>

function storageFailed(message: string, cause?: unknown): StorageError {
  return new StorageError('STORAGE_FAILED', message, cause === undefined ? undefined : { cause })
}

function staleVersion(): ConflictError {
  return new ConflictError('CONFLICT', 'another write landed first: read again and retry')
}

/** The name in `{ name }`. Plain JavaScript can pass the name alone, which must not read as unknown. */
function nameOf(ref: ExperimentRef): string {
  if (typeof ref !== 'object' || ref === null) {
    throw new TypeError("pass { name: '...' }, not a name on its own")
  }
  return ref.name
}

function find(document: StoredDocument, name: string): StoredExperiment {
  return document.experiments.find((candidate) => candidate.name === name) as StoredExperiment
}

function resultOf<T>(experiment: StoredExperiment, configVersion: string): Experiment<T> {
  return toExperiment<T>({ experiment, view: viewOf(experiment) }, configVersion)
}

/**
 * The management calls of one instance. Each change reads the instance's current document from the
 * store, applies the change with the pure lifecycle functions, and writes the result back with
 * compare-and-set. It resolves to the new state, or rejects with a typed error; it never works from
 * an in-memory copy. Which document the synchronous listings read is the owner's `held`.
 */
export class Management<T> implements ManagementHandle<T> {
  readonly name: string
  readonly #context: ManagementContext

  constructor(context: ManagementContext) {
    this.name = context.name
    this.#context = context
  }

  async createExperiment(
    spec: ExperimentSpec,
    control: ArmInput<T>,
    variations: readonly ArmInput<T>[],
    splits: readonly number[] | undefined,
    options?: CreateExperimentOptions,
  ): Promise<Experiment<T>> {
    const name = nameOf(spec)
    const changed = await this.#change(options, (document, meta) => {
      const made = createExperiment(
        document,
        {
          name,
          ...(spec.label === undefined ? {} : { label: spec.label }),
          ...(spec.notes === undefined ? {} : { notes: spec.notes }),
          ...(spec.unit === undefined ? {} : { unit: spec.unit }),
          ...(options?.continueFrom === undefined
            ? { seed: (this.#context.seed ?? randomSeed)() }
            : { continueFrom: options.continueFrom }),
          control: control as StoredArm,
          variations: variations as readonly StoredArm[],
          splits,
        },
        meta,
        this.#context.limits,
      )
      this.#checkPayloads(find(made, name), [control, ...variations])
      return made
    })
    return resultOf(find(changed.document, name), changed.configVersion)
  }

  async updateExperiment(
    ref: ExperimentRef,
    changes: ExperimentChanges<T>,
    options?: WriteOptions,
  ): Promise<Experiment<T>> {
    const name = nameOf(ref)
    const changed = await this.#change(options, (document, meta) => {
      const made = updateExperiment(
        document,
        name,
        {
          ...(changes.control === undefined ? {} : { control: changes.control as StoredArm }),
          ...(changes.variations === undefined
            ? {}
            : { variations: changes.variations as readonly StoredArm[] }),
          ...(changes.label === undefined ? {} : { label: changes.label }),
          ...(changes.notes === undefined ? {} : { notes: changes.notes }),
          ...(changes.splits === undefined ? {} : { splits: changes.splits }),
        },
        meta,
        this.#context.limits,
      )
      const written = [
        ...(changes.control === undefined ? [] : [changes.control]),
        ...(changes.variations ?? []),
      ]
      this.#checkPayloads(find(made, name), written)
      return made
    })
    return resultOf(find(changed.document, name), changed.configVersion)
  }

  activateExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>> {
    return this.#simple(ref, options, activateExperiment)
  }

  deactivateExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>> {
    return this.#simple(ref, options, deactivateExperiment)
  }

  async swapExperiment(
    from: ExperimentRef,
    to: ExperimentRef,
    options?: WriteOptions,
  ): Promise<Swapped<T>> {
    const names = { from: nameOf(from), to: nameOf(to) }
    const changed = await this.#change(options, (document, meta) =>
      swapExperiment(document, names.from, names.to, meta, this.#context.limits),
    )
    return {
      from: resultOf(find(changed.document, names.from), changed.configVersion),
      to: resultOf(find(changed.document, names.to), changed.configVersion),
    }
  }

  archiveExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>> {
    return this.#simple(ref, options, archiveExperiment)
  }

  unarchiveExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>> {
    return this.#simple(ref, options, unarchiveExperiment)
  }

  async deleteExperiment(ref: ExperimentRef, options?: WriteOptions): Promise<Experiment<T>> {
    const name = nameOf(ref)
    let before: StoredDocument | undefined
    const { configVersion } = await this.#change(options, (document) => {
      before = document
      return deleteExperiment(document, name, this.#context.limits)
    })
    return resultOf(find(before as StoredDocument, name), configVersion)
  }

  getActiveExperiment(): Experiment<T> | null {
    return this.getAllExperiments().find(({ state }) => state === 'live') ?? null
  }

  getAllExperiments(): readonly Experiment<T>[] {
    const held = this.#context.held()
    return held === undefined
      ? []
      : held.experiments.map((one) => toExperiment<T>(one, held.configVersion))
  }

  async getAllArchivedExperiments(): Promise<readonly Experiment<T>[]> {
    const { experiments } = await this.readExperiments()
    return experiments.filter(({ state }) => state === 'archived')
  }

  async readExperiments(): Promise<ExperimentsRead<T>> {
    const { copy } = await this.#read()
    if (copy === undefined) return { version: null, configVersion: null, experiments: [] }
    const { document, version, configVersion } = copy
    return {
      version,
      configVersion,
      experiments: document.experiments.map((one) => resultOf<T>(one, configVersion)),
    }
  }

  async #simple(
    ref: ExperimentRef,
    options: WriteOptions | undefined,
    change: (
      document: StoredDocument,
      name: string,
      meta: ChangeMeta,
      limits: DocumentLimits,
    ) => StoredDocument,
  ): Promise<Experiment<T>> {
    const name = nameOf(ref)
    const changed = await this.#change(options, (document, meta) =>
      change(document, name, meta, this.#context.limits),
    )
    return resultOf(find(changed.document, name), changed.configVersion)
  }

  /** A payload written must pass the handle's check, overlays merged over their base included. */
  #checkPayloads(experiment: StoredExperiment, written: readonly ArmInput<T>[]): void {
    const { check } = this.#context
    if (check === undefined) return
    const names = new Set(written.map((arm) => arm.name))
    for (const arm of [experiment.control, ...experiment.variations]) {
      if (!names.has(arm.name)) continue
      const merged = Object.values(arm.locales ?? {}).map((overlay) =>
        mergeOverlay(arm.data, overlay as JsonValue),
      )
      if (![arm.data, ...merged].every((payload) => check(payload))) {
        throw new ValidationError(
          'INVALID_PAYLOAD',
          'a payload does not match the instance default or fails its validate: nothing was written',
        )
      }
    }
  }

  /** Read the instance's current document from the store; `copy` is absent when there is none. */
  async #read(): Promise<{ readonly copy?: StoredCopy; readonly order: number }> {
    const { adapter, limits, observed, readOrder } = this.#context
    const read = await readDocument(adapter, this.name, undefined, limits)
    const order = readOrder()
    switch (read.kind) {
      case 'found':
        observed?.(read, order)
        return { copy: read, order }
      case 'gone':
        return { order }
      case 'refused':
        if (read.problem.rule === 'size') {
          // Every call reads first, so deleting cannot help: only a higher limit lets calls through.
          throw new ValidationError(
            'DOCUMENT_TOO_LARGE',
            `the stored document is already over the limit of ${limits.maxDocumentBytes} bytes, so no call can read it: raise maxDocumentBytes in code (the openchameleon command is capped at 1 MiB)`,
          )
        }
        if (read.problem.rule === 'mergedSize') {
          throw storageFailed(
            `the stored document is already over the limit, so no call can read it: ${read.problem.message}`,
          )
        }
        throw storageFailed(
          read.problem.rule === 'formatVersion'
            ? `the stored document has a format version that ${read.problem.message}`
            : `the stored document is invalid and cannot be changed: ${read.problem.message}`,
        )
      case 'failed':
        throw storageFailed(`the store could not be read (${read.failure})`, read.cause)
      case 'unchanged':
        throw storageFailed(
          'the store answered unchanged to a read that asked for the whole document',
        )
    }
  }

  /**
   * Read, apply, write with compare-and-set. Resolves to the document that was written and its
   * hash, or to the one read when the change leaves it as it was (nothing is written then).
   */
  async #change(
    options: WriteOptions | undefined,
    apply: (document: StoredDocument, meta: ChangeMeta) => StoredDocument,
  ): Promise<Versioned> {
    const { adapter, limits, observed, clock = systemClock } = this.#context
    if (!adapter.capabilities.conditionalWrites) {
      throw new StorageError(
        'CONDITIONAL_WRITES_UNSUPPORTED',
        'this storage adapter cannot compare-and-set, so management writes through it are refused',
      )
    }
    const { copy, order } = await this.#read()
    const at = new Date(clock.now()).toISOString()
    const meta: ChangeMeta =
      options?.operator === undefined ? { at } : { at, operator: options.operator }
    // A caller that names the version it worked from is told of a change in between as CONFLICT,
    // whatever the change would have done to the newer document.
    const expected = options?.expectedVersion
    const stale = expected !== undefined && expected !== (copy?.version ?? null)
    let next
    try {
      next = apply(copy?.document ?? EMPTY_DOCUMENT, meta)
    } catch (cause) {
      throw stale ? staleVersion() : cause
    }
    if (next === copy?.document) {
      if (stale) throw staleVersion()
      return copy
    }
    let bytes
    try {
      bytes = serializeDocument(next, limits)
    } catch (cause) {
      throw stale ? staleVersion() : cause
    }
    const key = instanceKey(this.name) as string
    // The write is conditional on the version the caller named, else on the one just read.
    const replaced = expected === undefined ? copy?.version : (expected ?? undefined)
    let result
    try {
      result = await adapter.write(key, bytes, replaced)
    } catch (cause) {
      throw storageFailed('the store could not be written', cause)
    }
    if (!result.ok) {
      switch (result.kind) {
        case 'conflict':
          throw staleVersion()
        case 'tooLarge':
          throw new ValidationError(
            'DOCUMENT_TOO_LARGE',
            `the store refused the document as too large, though it is within maxDocumentBytes (${limits.maxDocumentBytes} bytes): the store's own limit is lower (or that of a proxy in front of it). Delete archived experiments to make it smaller, or raise the store's limit and keep maxDocumentBytes no higher than it`,
          )
        default:
          throw storageFailed(`the store could not be written (${result.kind})`)
      }
    }
    const written = {
      document: next,
      version: result.version,
      configVersion: configVersion(bytes),
    }
    observed?.(written, order, { version: replaced })
    return written
  }
}

function startupError(code: StartupErrorCode, message: string, cause?: unknown): StartupError {
  return new StartupError(code, message, cause === undefined ? undefined : { cause })
}

/**
 * The static `OpenChameleon.manage`: a management handle for one instance that reads only that
 * instance's document, once, now. It lists nothing, starts no timer and logs nothing. Its
 * synchronous listings show the document as last read or written through this handle. Rejects with
 * a `StartupError` when the store cannot be read or the document is invalid, as `create` would.
 */
export async function openManagement<T = JsonValue>(
  name: string,
  options: ManageOptions<T>,
  deps: ManagementDeps = {},
): Promise<ManagementHandle<T>> {
  if (typeof options?.storage?.read !== 'function') {
    throw new TypeError('manage needs a storage adapter')
  }
  assertValidName(name, 'instance')
  const limits = checkedLimits(options)
  const check = writeCheck(options)
  const adapter = options.storage
  const first = await readDocument(adapter, name, undefined, limits)
  let held: SnapshotEntry | undefined
  let readOrder = 0
  let wroteOrder = 0
  switch (first.kind) {
    case 'found':
      held = entryOf(name, first)
      break
    case 'gone':
      break
    case 'refused':
      throw first.problem.rule === 'formatVersion'
        ? startupError(
            'UNKNOWN_FORMAT_VERSION',
            `the document of instance '${name}' has a format version that ${first.problem.message}`,
          )
        : startupError(
            'INVALID_DOCUMENT',
            `the document of instance '${name}' is invalid: ${first.problem.message}`,
          )
    case 'failed':
      throw first.failure === 'accessDenied'
        ? startupError(
            'STORE_ACCESS_DENIED',
            'the store refused access: the credentials need read on the document',
            first.cause,
          )
        : startupError('STORE_UNREACHABLE', UNREACHABLE_MESSAGE, first.cause)
    case 'unchanged':
      throw startupError('STORE_UNREACHABLE', 'the store did not return the document')
  }
  return new Management<T>({
    name,
    adapter,
    limits,
    ...(check === undefined ? {} : { check }),
    ...(deps.clock === undefined ? {} : { clock: deps.clock }),
    ...(deps.seed === undefined ? {} : { seed: deps.seed }),
    held: () => held,
    readOrder: () => ++readOrder,
    observed: (copy, order, wrote) => {
      if (wrote !== undefined) {
        if (order < wroteOrder) return
        wroteOrder = order
      }
      held = entryOf(name, copy)
    },
  })
}
