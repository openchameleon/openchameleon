import { isDeepStrictEqual } from 'node:util'
import { OpenChameleon, ValidationError } from 'openchameleon'
import type { Instance, JsonValue } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { scratchStore } from '../scratch-store.js'
import { SILENT } from './silent.js'
import {
  MAX_LOCALE_PAYLOAD_VALUES,
  MOST_DOCUMENT_BYTES,
  localeValues,
  type ConvertedExperiment,
} from './convert.js'

/** What building one experiment into a document came to. */
export type BuildOutcome =
  | { readonly status: 'ready' }
  /** The target already holds exactly this experiment. */
  | { readonly status: 'imported' }
  /** The target holds a different experiment under that name; `live` when it serves it. */
  | {
      readonly status: 'exists'
      readonly live: boolean
      /**
       * Why what the target holds may be another experiment's, when it may: more than one old name
       * takes this name, or it was not made from this old experiment.
       */
      readonly other: 'sharedName' | 'notThisOne' | undefined
    }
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
  /** New names that more than one old name of this instance, or of the store, can take. */
  readonly shared?: (newName: string) => boolean
}

/** More than any document the library accepts; the scratch store is in memory. */
const READ_LIMIT = 64 * 1024 * 1024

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
  }
}

interface StoredExperimentShape {
  name: string
  seed: number
  splits: readonly number[]
  history: { change: string; at: string }[]
  control: StoredArmShape
  variations: StoredArmShape[]
}

interface StoredArmShape {
  readonly data: unknown
  readonly locales?: Record<string, unknown>
}

interface StoredShape {
  readonly experiments: StoredExperimentShape[]
}

const parsed = (bytes: Uint8Array): StoredShape =>
  JSON.parse(new TextDecoder().decode(bytes)) as StoredShape

const encoded = (document: StoredShape): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(document))

/**
 * Put into the experiments the library just wrote what its public calls cannot say: the old seed,
 * the exact counts and the old times, entry for entry.
 */
function withOldValues(document: StoredShape, added: readonly ConvertedExperiment[]): StoredShape {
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

/** The live experiment of a document, as the library reads it; throws what opening it throws. */
export async function liveIn(instance: string, bytes: Uint8Array): Promise<string | undefined> {
  const key = instanceKey(instance) as string
  const handle = await OpenChameleon.manage(instance, { storage: scratchStore({ key, bytes }) })
  return handle.getAllExperiments().find((experiment) => experiment.state === 'live')?.name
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

/** One experiment created by the library and given its state, on a throwaway store of its own. */
async function createAlone(
  input: BuildInput,
  experiment: ConvertedExperiment,
): Promise<Uint8Array> {
  const key = instanceKey(input.instance) as string
  const store = scratchStore()
  // Its random seed and first history can be longer than what replaces them, so the size is held to
  // the limit afterwards, on the experiment as it will be written.
  const chameleon = await OpenChameleon.create({
    storage: store,
    logger: SILENT,
    maxDocumentBytes: READ_LIMIT,
  })
  try {
    const instance = chameleon.getInstance<JsonValue>(input.instance, {
      default: input.defaultValue,
      ...(input.ownValidate ? { validate: (_: unknown): _ is JsonValue => true } : {}),
    })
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
    await drive(instance, experiment)
    const written = await store.read(key, { maxBytes: READ_LIMIT })
    if (!written.ok || written.status !== 'found') {
      throw new Error('the throwaway copy lost its document')
    }
    return written.bytes
  } finally {
    await chameleon.close()
  }
}

/** The payload values across locales the library counts for a document: not the archived ones. */
function valuesOf(experiment: StoredExperimentShape): number {
  const filed = experiment.history.findLast(
    (entry) => entry.change === 'archive' || entry.change === 'unarchive',
  )
  if (filed?.change === 'archive') return 0
  return [experiment.control, ...experiment.variations].reduce(
    (sum, arm) => sum + localeValues(arm.data, Object.values(arm.locales ?? {})),
    0,
  )
}

/**
 * Create every experiment the library accepts, and put in one document those that are new, while it
 * stays inside both limits with what the target already holds. Each is built alone, so the time
 * grows with their number and not with its square.
 */
async function createOnScratch(
  input: BuildInput,
  outcomes: Map<string, BuildOutcome>,
  target: StoredShape | undefined,
  served: string | undefined,
): Promise<{ readonly made: ConvertedExperiment[]; readonly document: StoredShape | undefined }> {
  const made: ConvertedExperiment[] = []
  const experiments: StoredExperimentShape[] = []
  let envelope: StoredShape | undefined
  const held = target?.experiments ?? []
  const names = new Set(held.map((experiment) => experiment.name))
  let size = target === undefined ? 0 : encoded(target).length
  let count = held.length
  let values = held.reduce((sum, experiment) => sum + valuesOf(experiment), 0)
  const refuse = (experiment: ConvertedExperiment, code: string, message: string): void => {
    outcomes.set(experiment.oldKey, { status: 'skipped', code, message })
  }
  // The live one comes first, so it has room when the document reaches its size limit.
  for (const experiment of [...input.experiments].sort(
    (a, b) => Number(isLive(b)) - Number(isLive(a)),
  )) {
    let bytes
    try {
      bytes = await createAlone(input, experiment)
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error
      refuse(experiment, error.code, error.message)
      continue
    }
    // Measured as it will be written: with the old seed, counts and times.
    const alone = withOldValues(parsed(bytes), [experiment])
    const stored = alone.experiments[0] as StoredExperimentShape
    const empty = { ...alone, experiments: [] }
    const around = encoded(empty).length
    // One the target holds, or a second live one, is only compared: it takes no room.
    if (!names.has(experiment.newName) && !(isLive(experiment) && served !== undefined)) {
      const itself = encoded(alone).length - around
      if (around + itself > MOST_DOCUMENT_BYTES) {
        refuse(experiment, 'DOCUMENT_TOO_LARGE', 'the document would be over the size limit')
        continue
      }
      // What it adds to the document: itself, and the comma before it.
      const total = (size === 0 ? around : size) + itself + (count === 0 ? 0 : 1)
      const more = valuesOf(stored)
      if (total > MOST_DOCUMENT_BYTES || values + more > MAX_LOCALE_PAYLOAD_VALUES) {
        if (held.length === 0) {
          refuse(experiment, 'DOCUMENT_TOO_LARGE', 'the document would be over the size limit')
        } else {
          refuse(
            experiment,
            'NO_ROOM',
            'it does not fit the instance document beside what the new store already holds',
          )
        }
        continue
      }
      size = total
      count += 1
      values += more
    }
    envelope ??= empty
    experiments.push(stored)
    made.push(experiment)
  }
  return { made, document: envelope === undefined ? undefined : { ...envelope, experiments } }
}

/** Why the target's experiment of this name may be another one than the old one planned here. */
function otherThan(
  input: BuildInput,
  held: StoredExperimentShape,
  experiment: ConvertedExperiment,
): 'sharedName' | 'notThisOne' | undefined {
  if (input.shared?.(experiment.newName) === true) return 'sharedName'
  const created = experiment.plan.entries[0]
  // Every import of one old experiment records the same creation time.
  return created?.atImportTime !== true && held.history[0]?.at !== created?.at
    ? 'notThisOne'
    : undefined
}

async function attempt(
  input: BuildInput,
  outcomes: Map<string, BuildOutcome>,
): Promise<Uint8Array | undefined> {
  // The document the target already holds is opened with the library first: one that is invalid
  // stops the instance.
  const served =
    input.existing === undefined ? undefined : await liveIn(input.instance, input.existing)
  const target = input.existing === undefined ? undefined : parsed(input.existing)
  const scratch = await createOnScratch(input, outcomes, target, served)
  const ours = scratch.document
  if (ours === undefined) return undefined
  const theirs = target?.experiments ?? []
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
        : {
            status: 'exists',
            live: served === experiment.newName,
            other: otherThan(input, stored, experiment),
          }
    } else if (isLive(experiment) && served !== undefined) {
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
  const document: StoredShape =
    target === undefined
      ? { ...ours, experiments: fresh }
      : { ...target, experiments: [...theirs, ...fresh] }
  const bytes = encoded(document)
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
  return { bytes: await attempt(input, outcomes), outcomes }
}
