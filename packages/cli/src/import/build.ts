import { isDeepStrictEqual } from 'node:util'
import { OpenChameleon, ValidationError } from 'openchameleon'
import type { Instance, JsonValue } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { scratchStore } from '../scratch-store.js'
import { SILENT } from './silent.js'
import type { ConvertedExperiment } from './convert.js'

type Stopped = 'stopped' | 'stopped and started again'

/** What building one experiment into a document came to. */
export type BuildOutcome =
  | { readonly status: 'ready' }
  /** The target already holds exactly this experiment. */
  | { readonly status: 'imported' }
  /** The target holds a different experiment under that name; `since` when only a stop made it so. */
  | { readonly status: 'exists'; readonly since: Stopped | undefined }
  | { readonly status: 'skipped'; readonly code: string; readonly message: string }

/** What `buildDocument` hands back. */
export interface BuiltDocument {
  /** The whole document to write, or `undefined` when no experiment was added to it. */
  readonly bytes: Uint8Array | undefined
  /** Per old `name-id`: whether the experiment is new in `bytes`, already there, or refused and why. */
  readonly outcomes: ReadonlyMap<string, BuildOutcome>
}

export interface BuildInput {
  /** The new instance name. */
  readonly instance: string
  /** What the app served when `getVariation` returned `null`: the library checks every payload against it. */
  readonly defaultValue: JsonValue
  /** The application passes its own `validate`, so payloads are not held to the default's shape. */
  readonly ownValidate: boolean
  /** Only experiments that can be carried (no `refused`). */
  readonly experiments: readonly ConvertedExperiment[]
  /** The instance's document as the target holds it now, when it has one. */
  readonly existing: Uint8Array | undefined
}

/** More than any document the library accepts; the scratch store is in memory. */
const READ_LIMIT = 64 * 1024 * 1024

class LifecycleFailed extends Error {
  constructor(readonly oldKey: string) {
    super('a lifecycle call on the throwaway copy was refused')
  }
}

/** Whole-number percentages for `arms` arms, the extra points going to the first arms. */
function equalSplits(arms: number): number[] {
  const each = Math.floor(100 / arms)
  const extra = 100 - each * arms
  return Array.from({ length: arms }, (_, i) => each + (i < extra ? 1 : 0))
}

/** The history `change` strings a planned experiment must end up with, in order. */
const changesOf = (experiment: ConvertedExperiment): string[] =>
  experiment.plan.entries.map((entry) => entry.change)

async function drive(
  instance: Instance<JsonValue>,
  experiment: ConvertedExperiment,
): Promise<void> {
  const ref = { name: experiment.newName }
  for (const entry of experiment.plan.entries.slice(1)) {
    try {
      switch (entry.change) {
        case 'activate':
          await instance.activateExperiment(ref)
          break
        case 'deactivate':
          await instance.deactivateExperiment(ref)
          break
        case 'archive':
          await instance.archiveExperiment(ref)
          break
        case 'unarchive':
          await instance.unarchiveExperiment(ref)
          break
        case 'create':
          break
      }
    } catch {
      throw new LifecycleFailed(experiment.oldKey)
    }
  }
}

interface StoredExperimentShape {
  name: string
  seed: number
  splits: readonly number[]
  history: { change: string; at: string }[]
}

interface StoredShape {
  readonly experiments: StoredExperimentShape[]
}

const parsed = (bytes: Uint8Array): StoredShape =>
  JSON.parse(new TextDecoder().decode(bytes)) as StoredShape

/**
 * Put into the experiments the library just wrote what its public calls cannot say: the old seed,
 * the exact counts and the old times, entry for entry.
 */
function withOldValues(bytes: Uint8Array, added: readonly ConvertedExperiment[]): StoredShape {
  const document = parsed(bytes)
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
    stored.seed = experiment.seed as number
    stored.splits = experiment.counts as readonly number[]
    experiment.plan.entries.forEach((entry, i) => {
      ;(stored.history[i] as { at: string }).at = entry.at
    })
  }
  return document
}

/** True when the target's experiment is the one planned; a time that is the import's own may differ. */
function sameAsPlanned(
  held: StoredExperimentShape,
  planned: StoredExperimentShape,
  experiment: ConvertedExperiment,
): boolean {
  const times = experiment.plan.entries
  const history = planned.history.map((entry, i) =>
    times[i]?.atImportTime === true ? { ...entry, at: held.history[i]?.at } : entry,
  )
  return isDeepStrictEqual(held, { ...planned, history })
}

/** Whether the target's experiment is the planned one, stopped (and perhaps started) since. */
function stoppedSince(
  held: StoredExperimentShape,
  planned: StoredExperimentShape,
  experiment: ConvertedExperiment,
): Stopped | undefined {
  const later = held.history.slice(planned.history.length).map((entry) => entry.change)
  const before = { ...held, history: held.history.slice(0, planned.history.length) }
  if (
    !later.includes('deactivate') ||
    later.some((change) => change !== 'activate' && change !== 'deactivate') ||
    !sameAsPlanned(before, planned, experiment)
  ) {
    return undefined
  }
  return later.at(-1) === 'activate' ? 'stopped and started again' : 'stopped'
}

interface Held {
  readonly names: ReadonlySet<string>
  readonly live: string | undefined
}

/** What a document holds, as the library reads it; throws what opening it throws. */
export async function heldIn(instance: string, bytes: Uint8Array): Promise<Held> {
  const key = instanceKey(instance) as string
  const handle = await OpenChameleon.manage(instance, { storage: scratchStore({ key, bytes }) })
  const all = [...handle.getAllExperiments(), ...(await handle.getAllArchivedExperiments())]
  return {
    names: new Set(all.map((experiment) => experiment.name)),
    live: all.find((experiment) => experiment.state === 'live')?.name,
  }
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

const isLive = (experiment: ConvertedExperiment): boolean => experiment.newState === 'live'

/** Create the experiments with the library on an empty throwaway store and give each its state. */
async function createOnScratch(
  input: BuildInput,
  outcomes: Map<string, BuildOutcome>,
): Promise<{ readonly made: ConvertedExperiment[]; readonly bytes: Uint8Array | undefined }> {
  const key = instanceKey(input.instance) as string
  const store = scratchStore()
  const chameleon = await OpenChameleon.create({ storage: store, logger: SILENT })
  try {
    const instance = chameleon.getInstance<JsonValue>(input.instance, {
      default: input.defaultValue,
      ...(input.ownValidate ? { validate: (_: unknown): _ is JsonValue => true } : {}),
    })
    const made: ConvertedExperiment[] = []
    // The live one is created first, so it has room when the document reaches its size limit.
    for (const experiment of [...input.experiments].sort(
      (a, b) => Number(isLive(b)) - Number(isLive(a)),
    )) {
      try {
        await instance.createExperiment(
          {
            name: experiment.newName,
            ...(experiment.label === undefined ? {} : { label: experiment.label }),
          },
          experiment.control,
          experiment.variations,
          // Any valid table: the old counts replace it below.
          equalSplits(experiment.arms.length),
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
      made.push(experiment)
    }
    // The live one is activated last, so no earlier span of another finds it in the way.
    for (const experiment of [...made].sort((a, b) => Number(isLive(a)) - Number(isLive(b)))) {
      await drive(instance, experiment)
    }
    if (made.length === 0) return { made, bytes: undefined }
    const written = await store.read(key, { maxBytes: READ_LIMIT })
    if (!written.ok || written.status !== 'found') {
      throw new Error('the throwaway copy lost its document')
    }
    return { made, bytes: written.bytes }
  } finally {
    await chameleon.close()
  }
}

async function attempt(
  input: BuildInput,
  outcomes: Map<string, BuildOutcome>,
): Promise<Uint8Array | undefined> {
  // The document the target already holds is opened with the library first: one that is invalid
  // stops the instance.
  const held =
    input.existing === undefined ? undefined : await heldIn(input.instance, input.existing)
  const scratch = await createOnScratch(input, outcomes)
  if (scratch.bytes === undefined) return undefined
  const ours = withOldValues(scratch.bytes, scratch.made)
  const theirs = input.existing === undefined ? [] : parsed(input.existing).experiments
  const added: ConvertedExperiment[] = []
  const fresh: StoredExperimentShape[] = []
  for (const experiment of scratch.made) {
    const planned = ours.experiments.find((candidate) => candidate.name === experiment.newName)
    const stored = theirs.find((candidate) => candidate.name === experiment.newName)
    let outcome: BuildOutcome = { status: 'ready' }
    if (planned === undefined) throw new Error('the throwaway copy lost an experiment')
    if (stored !== undefined) {
      outcome = sameAsPlanned(stored, planned, experiment)
        ? { status: 'imported' }
        : { status: 'exists', since: stoppedSince(stored, planned, experiment) }
    } else if (isLive(experiment) && held?.live !== undefined) {
      outcome = {
        status: 'skipped',
        code: 'ANOTHER_EXPERIMENT_LIVE',
        message: 'the target instance already has another live experiment',
      }
    } else {
      added.push(experiment)
      fresh.push(planned)
    }
    outcomes.set(experiment.oldKey, outcome)
  }
  if (added.length === 0) return undefined
  // The new experiments were built alone, so what the target holds cannot stop their history from
  // being recorded; they are appended to it.
  const base = input.existing === undefined ? ours : parsed(input.existing)
  const document: StoredShape = {
    ...base,
    experiments: input.existing === undefined ? fresh : [...base.experiments, ...fresh],
  }
  const bytes = new TextEncoder().encode(JSON.stringify(document))
  await proveReadable(input.instance, bytes, added)
  return bytes
}

/**
 * Build the instance's new experiments with the library itself, on a throwaway in-memory store, and
 * add them to the document the target already holds (if it holds one). Each experiment goes through
 * `createExperiment` on an instance that has the default, so the library checks the names, the
 * locales, the document size and every payload (overlays merged) against the default; then the
 * lifecycle calls that give it its state. The old seed, counts and times are then put into the
 * stored experiment, and the finished bytes are opened with the library again, which checks every
 * rule. Nothing here touches a real store. An experiment that is refused, or that the target already
 * holds, is named in `outcomes` and not added.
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
