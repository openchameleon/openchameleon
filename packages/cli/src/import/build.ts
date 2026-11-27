import { OpenChameleon, ValidationError } from 'openchameleon'
import type { Instance, JsonValue, Logger } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { scratchStore } from '../scratch-store.js'
import type { ConvertedExperiment } from './convert.js'

/** What building one experiment into a document came to. */
export type BuildOutcome =
  | { readonly status: 'ready' }
  | { readonly status: 'exists' }
  | { readonly status: 'skipped'; readonly code: string; readonly message: string }

/** What `buildDocument` hands back. */
export interface BuiltDocument {
  /** The whole document to write, or `undefined` when no experiment was added to it. */
  readonly bytes: Uint8Array | undefined
  /** Per old `name-id`: whether the experiment is in `bytes`, already there, or refused and why. */
  readonly outcomes: ReadonlyMap<string, BuildOutcome>
}

export interface BuildInput {
  /** The new instance name. */
  readonly instance: string
  /** What the app served when `getVariation` returned `null`: the library checks every payload against it. */
  readonly defaultValue: JsonValue
  readonly experiments: readonly ConvertedExperiment[]
  /** The instance's document as the target holds it now, when it has one. */
  readonly existing: Uint8Array | undefined
  /** Recorded in the history entry the import itself makes (the pause of a live experiment). */
  readonly operator: string | undefined
}

const SILENT: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

/** More than any document the library accepts; the scratch store is in memory. */
const READ_LIMIT = 64 * 1024 * 1024

class LifecycleFailed extends Error {
  constructor(readonly oldKey: string) {
    super('a lifecycle call on the throwaway copy was refused')
  }
}

/** The history `change` strings a planned experiment must end up with, in order. */
const changesOf = (experiment: ConvertedExperiment): string[] =>
  experiment.plan.entries.map((entry) => entry.change)

async function drive(
  instance: Instance<JsonValue>,
  experiment: ConvertedExperiment,
  operator: string | undefined,
): Promise<void> {
  const ref = { name: experiment.newName }
  for (const entry of experiment.plan.entries.slice(1)) {
    const options = entry.byImport === true && operator !== undefined ? { operator } : {}
    try {
      switch (entry.change) {
        case 'activate':
          await instance.activateExperiment(ref, options)
          break
        case 'deactivate':
          await instance.deactivateExperiment(ref, options)
          break
        case 'archive':
          await instance.archiveExperiment(ref, options)
          break
        case 'unarchive':
          await instance.unarchiveExperiment(ref, options)
          break
        case 'create':
          break
      }
    } catch {
      throw new LifecycleFailed(experiment.oldKey)
    }
  }
}

interface StoredShape {
  readonly experiments: { name: string; history: { change: string; at: string }[] }[]
}

/** Put the planned times into the history entries the library just wrote, entry for entry. */
function withOldTimes(bytes: Uint8Array, added: readonly ConvertedExperiment[]): StoredShape {
  const document = JSON.parse(new TextDecoder().decode(bytes)) as StoredShape
  for (const experiment of added) {
    const stored = document.experiments.find((candidate) => candidate.name === experiment.newName)
    const wanted = changesOf(experiment)
    if (
      stored === undefined ||
      stored.history.length !== wanted.length ||
      stored.history.some((entry, i) => entry.change !== wanted[i])
    ) {
      throw new Error('the history the library wrote is not the one that was planned')
    }
    experiment.plan.entries.forEach((entry, i) => {
      ;(stored.history[i] as { at: string }).at = entry.at
    })
  }
  return document
}

/** The document `existing` holds with the experiments of `ours` added after its own. */
function appended(existing: Uint8Array, ours: StoredShape): StoredShape {
  const document = JSON.parse(new TextDecoder().decode(existing)) as StoredShape
  return { ...document, experiments: [...document.experiments, ...ours.experiments] }
}

/** The names of every experiment in a document, as the library reads it; throws what opening it throws. */
async function namesIn(instance: string, bytes: Uint8Array): Promise<Set<string>> {
  const key = instanceKey(instance) as string
  const handle = await OpenChameleon.manage(instance, { storage: scratchStore({ key, bytes }) })
  const all = [...handle.getAllExperiments(), ...(await handle.getAllArchivedExperiments())]
  return new Set(all.map((experiment) => experiment.name))
}

/** Open the finished document with the library, which reads it as any server would, and check the states. */
async function proveReadable(
  instance: string,
  bytes: Uint8Array,
  added: readonly ConvertedExperiment[],
): Promise<void> {
  const key = instanceKey(instance) as string
  const handle = await OpenChameleon.manage(instance, { storage: scratchStore({ key, bytes }) })
  const all = [...handle.getAllExperiments(), ...(await handle.getAllArchivedExperiments())]
  for (const experiment of added) {
    const found = all.find((candidate) => candidate.name === experiment.newName)
    if (
      found?.state !== experiment.newState ||
      found.createdAt !== experiment.plan.entries[0]?.at
    ) {
      throw new Error('the finished document does not read back as planned')
    }
  }
}

async function attempt(
  input: BuildInput,
  outcomes: Map<string, BuildOutcome>,
): Promise<Uint8Array | undefined> {
  const key = instanceKey(input.instance) as string
  // The document the target already holds is opened with the library first: one that is invalid
  // stops the instance, and the names in it are the ones that may not be used again.
  const taken =
    input.existing === undefined ? new Set<string>() : await namesIn(input.instance, input.existing)
  const store = scratchStore()
  const chameleon = await OpenChameleon.create({ storage: store, logger: SILENT })
  try {
    const instance = chameleon.getInstance<JsonValue>(input.instance, {
      default: input.defaultValue,
    })
    const added: ConvertedExperiment[] = []
    for (const experiment of input.experiments) {
      if (taken.has(experiment.newName)) {
        outcomes.set(experiment.oldKey, { status: 'exists' })
        continue
      }
      try {
        await instance.createExperiment(
          {
            name: experiment.newName,
            ...(experiment.label === undefined ? {} : { label: experiment.label }),
          },
          experiment.control,
          experiment.variations,
          experiment.splits,
        )
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error
        outcomes.set(experiment.oldKey, {
          status: 'skipped',
          code: error.code,
          message: error.message,
        })
        continue
      }
      await drive(instance, experiment, input.operator)
      outcomes.set(experiment.oldKey, { status: 'ready' })
      added.push(experiment)
    }
    if (added.length === 0) return undefined
    const written = await store.read(key, { maxBytes: READ_LIMIT })
    if (!written.ok || written.status !== 'found') {
      throw new Error('the throwaway copy lost its document')
    }
    const ours = withOldTimes(written.bytes, added)
    // The new experiments were built alone, so a live experiment already in the target cannot stop
    // their history from being recorded; they are appended to what the target holds.
    const document: StoredShape =
      input.existing === undefined ? ours : appended(input.existing, ours)
    const bytes = new TextEncoder().encode(JSON.stringify(document))
    await proveReadable(input.instance, bytes, added)
    return bytes
  } finally {
    await chameleon.close()
  }
}

/**
 * Build the instance's new experiments with the library itself, on a throwaway in-memory store, and
 * add them to the document the target already holds (if it holds one). Each experiment goes through `createExperiment` on an
 * instance that has the default, so the library checks the names, the splits, the locales, the
 * document size and every payload (overlays merged) against the default; then the lifecycle calls
 * that give it its state. The library stamps those changes with the current time, so the times of
 * the entries are then replaced with the planned ones, entry for entry, and the finished bytes are
 * opened with the library again to prove they read back. Nothing here touches a real store.
 * An experiment the library refuses is named in `outcomes` and left out; the rest are built.
 */
export async function buildDocument(input: BuildInput): Promise<BuiltDocument> {
  const outcomes = new Map<string, BuildOutcome>()
  try {
    const bytes = await attempt(input, outcomes)
    return { bytes, outcomes }
  } catch (error) {
    // A lifecycle call the library refused on one experiment: build again without that experiment.
    if (!(error instanceof LifecycleFailed)) throw error
    const rest = await buildDocument({
      ...input,
      experiments: input.experiments.filter((experiment) => experiment.oldKey !== error.oldKey),
    })
    const merged = new Map(rest.outcomes)
    merged.set(error.oldKey, {
      status: 'skipped',
      code: 'LIFECYCLE_REFUSED',
      message: 'the library refused a change to the experiment on the throwaway copy',
    })
    return { bytes: rest.bytes, outcomes: merged }
  }
}
