/**
 * One instance worked out: what its document would become, what blocks it and what to check. Reads
 * the target, writes nothing.
 */
import { ChameleonError } from 'openchameleon'
import type { JsonValue } from 'openchameleon'
import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import { foundOf, type Found } from './advice.js'
import { buildDocument, liveIn, type BuildOutcome } from './build.js'
import type { ConvertedExperiment, ConvertedInstance } from './convert.js'
import { shares } from './counts.js'
import { sharedKeys, toKey, type MadeKey } from './keys.js'
import type { OldLive } from './old-live.js'
import type { ReadInstance } from './read-old.js'
import { type Reason, type ReportExperiment, type ReportInstance, type Status } from './report.js'
import { firstMismatch } from './shape-mismatch.js'
import { isLeft, servedLeft, type Theirs } from './skips.js'
import { readExisting } from './target.js'
import { mergedOver } from './translations.js'
import { prove, type Checkable } from './verify.js'

/** The library's message names an option the import does not have, for a document over its limit. */
const sayable = (code: string, message: string): Reason => ({
  code,
  message:
    code === 'DOCUMENT_TOO_LARGE'
      ? 'the experiments of this instance do not fit one document (at most 1 MiB)'
      : message,
})

export const reasonOf = (error: unknown): Reason =>
  error instanceof ChameleonError
    ? sayable(error.code, error.message)
    : { code: 'UNEXPECTED', message: 'an unexpected error stopped this instance' }

function experimentOf(
  converted: ConvertedExperiment,
  status: Status,
  reason?: Reason,
): ReportExperiment {
  return {
    oldKey: converted.oldKey,
    inArchive: converted.source.inArchive,
    oldId: converted.oldId,
    oldName: converted.oldName,
    newName: converted.newName,
    renamed: converted.renamed,
    oldState: converted.oldState,
    newState: converted.newState,
    status,
    ...(reason === undefined ? {} : { reason }),
    warnings: converted.warnings,
    notCarried: converted.plan.notCarried,
    timesCarried: converted.plan.carried,
    arms: converted.arms,
    seed: converted.seed,
    counts: converted.counts,
    shares: converted.counts === null ? null : shares(converted.counts),
  }
}

/** The first place a payload, or an overlay merged over it, leaves the default's shape. */
function shapeMessage(converted: ConvertedExperiment, defaultValue: JsonValue): string | undefined {
  const arms = [converted.control, ...converted.variations]
  for (const arm of arms) {
    const payloads: [string, unknown][] = [['', arm.data]]
    for (const [tag, overlay] of Object.entries(arm.locales ?? {})) {
      payloads.push([` locale ${tag}`, mergedOver(arm.data, overlay as JsonValue)])
    }
    for (const [locale, payload] of payloads) {
      // An overlay that changes nothing serves the base, which is looked at once.
      if (locale !== '' && payload === arm.data) continue
      const found = firstMismatch(defaultValue, payload)
      if (found === undefined) continue
      return `arm '${arm.name}'${locale} does not match the shape of the default: at '${found.path}' the default has ${found.expected} and the payload has ${found.found}. A changed default is also what users see whenever no experiment is live`
    }
  }
  return undefined
}

function applyOutcome(
  converted: ConvertedExperiment,
  outcome: BuildOutcome | undefined,
  defaultValue: JsonValue,
): ReportExperiment {
  if (converted.refused !== undefined) return experimentOf(converted, 'skipped', converted.refused)
  if (outcome === undefined || outcome.status === 'ready') return experimentOf(converted, 'ready')
  if (outcome.status === 'imported') return experimentOf(converted, 'alreadyImported')
  if (outcome.status === 'exists' && outcome.other === 'notThisOne') {
    return experimentOf(converted, 'exists', {
      code: 'EXPERIMENT_EXISTS',
      message: `the target already has a different experiment '${converted.newName}', which was not made from this old one (it was created at another time), so it may be correct. Import into a new empty prefix`,
    })
  }
  if (outcome.status === 'exists' && outcome.other === 'sharedName') {
    return experimentOf(converted, 'exists', {
      code: 'NAME_SHARED',
      message: `the target already has a different experiment '${converted.newName}', and more than one old experiment can take that name: what is there may be another one, and correct. Import into a new empty prefix`,
    })
  }
  if (outcome.status === 'exists') {
    const replace = outcome.live
      ? 'deactivate, archive and delete it, then run again (it stops serving meanwhile)'
      : 'delete it there (archiving it first, if it is not archived), then run again'
    return experimentOf(converted, 'exists', {
      code: 'EXPERIMENT_EXISTS',
      message: `the target already has a different experiment '${converted.newName}': the old one or the new one changed after your first import. Import into a new empty prefix, or replace it in place: ${replace}`,
    })
  }
  return experimentOf(
    converted,
    'skipped',
    sayable(
      outcome.code,
      outcome.code === 'INVALID_PAYLOAD'
        ? (shapeMessage(converted, defaultValue) ?? outcome.message)
        : outcome.message,
    ),
  )
}

/** One instance, worked out but not written. */
export interface Planned {
  readonly report: ReportInstance
  readonly blockers: readonly Found[]
  /** The live experiment the target holds for this instance. */
  readonly theirs: Theirs | undefined
  /** The document to write, when there is something new. */
  readonly write: { readonly bytes: Uint8Array; readonly version: string | undefined } | undefined
  /** The old live experiment and the document it would be served from. */
  readonly live: Checkable | undefined
  /** True when the proof ran and found no difference. */
  readonly proven: boolean
  /** True when some payload of the instance does not fit the default's shape. */
  readonly needsValidate: boolean
}

/** An instance and its plan. */
export interface PlannedInstance {
  readonly entry: Entry
  readonly plan: Planned
}

/** What every instance is planned with. */
export interface Planning {
  readonly target: IStorageAdapter
  readonly defaults: Record<string, unknown>
  /** What each old instance served, read apart from the converter. */
  readonly served: ReadonlyMap<string, OldLive | undefined>
  readonly ownValidate: ReadonlySet<string>
  /** Per old instance, the records left out with `--skip`, as `recordOf` names them. */
  readonly leftOut: ReadonlyMap<string, ReadonlySet<string>>
}

export interface Entry {
  readonly read: ReadInstance
  readonly made: MadeKey
  /** True when what the target holds under the new name may be another old instance's. */
  readonly shared: boolean
  /** True when more than one old folder makes the key, so each experiment there may be another's. */
  readonly mayBeAnothers: boolean
  readonly converted: ConvertedInstance
}

/** The new experiment names that more than one old name of the instance can take. */
function sharedIn(converted: ConvertedInstance): ReadonlySet<string> {
  const names = converted.experiments.map((experiment) => ({
    key: experiment.newName,
    plain: toKey(experiment.oldName),
  }))
  const shared = sharedKeys(names)
  return new Set([...shared, ...names.flatMap((one) => (shared.has(one.plain) ? [one.key] : []))])
}

/**
 * True when the live experiment the target holds may be a correct one that carries a name more than
 * one old name can take: stopping it on the old name's word could lose it.
 */
function liveMayBeAnothers(entry: Entry, name: string): boolean {
  const live = liveOf(entry.converted)
  // The old live one's name, with or without a suffix: it may have been imported under that.
  const earlier =
    live !== undefined &&
    new RegExp(`^${toKey(live.oldName)}(-[0-9]+)?$`).test(name) &&
    name !== live.newName
  return entry.shared || earlier || sharedIn(entry.converted).has(name)
}

function baseOf({ read, made, converted }: Entry) {
  return {
    oldName: read.old.folder,
    newName: made.key,
    renamed: made.renamed,
    warnings: [
      ...(read.archiveProblem === undefined
        ? []
        : [`${read.archiveProblem}: the archived experiments of this instance are not imported`]),
      ...converted.warnings,
      ...(made.suffixed
        ? [`another instance already has the key '${made.plain}': this one became '${made.key}'`]
        : []),
    ],
  }
}

export const ON_PURPOSE: Reason = { code: 'LEFT_OUT', message: 'left out on purpose with --skip' }

const NONE: ReadonlySet<string> = new Set()

const filedTwice = new WeakMap<ConvertedInstance, ReadonlySet<string>>()

/** The name-ids an instance files more than once. */
function twiceIn(converted: ConvertedInstance): ReadonlySet<string> {
  let twice = filedTwice.get(converted)
  if (twice === undefined) {
    const seen = new Set<string>()
    const again = new Set<string>()
    for (const { oldKey } of [...converted.experiments, ...converted.skipped]) {
      if (seen.has(oldKey)) again.add(oldKey)
      seen.add(oldKey)
    }
    filedTwice.set(converted, (twice = again))
  }
  return twice
}

/** Why a record is left out: of a name-id filed twice, only the archived copy can be lost alone. */
function onPurpose(converted: ConvertedInstance, key: string, inArchive: boolean): Reason {
  return inArchive && twiceIn(converted).has(key)
    ? { code: ON_PURPOSE.code, message: `${ON_PURPOSE.message}: the archived copy is what is lost` }
    : ON_PURPOSE
}

function unreadableOf(
  converted: ConvertedInstance,
  left: (key: string, inArchive: boolean) => boolean,
  /** The whole instance is left out, so no record of it is lost alone. */
  whole = false,
): ReportExperiment[] {
  return converted.skipped.map((entry): ReportExperiment => ({
    oldKey: entry.oldKey,
    inArchive: entry.inArchive,
    oldId: null,
    oldName: null,
    newName: null,
    renamed: false,
    oldState: null,
    newState: null,
    status: left(entry.oldKey, entry.inArchive) ? 'leftOut' : 'skipped',
    reason: left(entry.oldKey, entry.inArchive)
      ? whole
        ? ON_PURPOSE
        : onPurpose(converted, entry.oldKey, entry.inArchive)
      : { code: entry.code, message: entry.reason },
    warnings: [],
    notCarried: [],
    timesCarried: 0,
    arms: [],
    seed: null,
    counts: null,
    shares: null,
  }))
}

const liveOf = (converted: ConvertedInstance): ConvertedExperiment | undefined =>
  converted.experiments.find((experiment) => experiment.newState === 'live')

/** An instance of which nothing is built, for one reason; its live experiment blocks the run. */
export function notBuilt(entry: Entry, status: Status, reason: Reason, left = NONE): Planned {
  const { read, converted } = entry
  const live = liveOf(converted)
  return {
    report: {
      ...baseOf(entry),
      status,
      action: null,
      reason,
      experiments: [
        ...converted.experiments.map((experiment) =>
          isLeft(left, experiment.oldKey, experiment.source.inArchive)
            ? experimentOf(
                experiment,
                'leftOut',
                onPurpose(converted, experiment.oldKey, experiment.source.inArchive),
              )
            : experimentOf(experiment, status, {
                code: reason.code,
                message: 'its instance was skipped: see the reason above',
              }),
        ),
        // A whole instance left out takes its unreadable and duplicate records with it.
        ...unreadableOf(
          converted,
          (key, inArchive) => status === 'leftOut' || isLeft(left, key, inArchive),
          status === 'leftOut',
        ),
      ],
    },
    blockers:
      live === undefined || status !== 'skipped' || servedLeft(left, read.old.activeKey)
        ? []
        : [foundOf(read.old.folder, live.oldKey, live.refused ?? reason)],
    theirs: undefined,
    write: undefined,
    live: undefined,
    proven: false,
    needsValidate: false,
  }
}

/** The live experiment the target holds under this name; `undefined` also when it is invalid. */
export async function theirsIn(
  instance: string,
  bytes: Uint8Array | undefined,
): Promise<Theirs | undefined> {
  if (bytes === undefined) return undefined
  try {
    const experiment = await liveIn(instance, bytes)
    return experiment === undefined ? undefined : { instance, experiment }
  } catch (error) {
    // The build reports a document the library cannot open.
    if (error instanceof ChameleonError) return undefined
    throw error
  }
}

/**
 * The blocker for a target that serves an experiment the old store does not serve: someone stopped
 * or replaced it in the old library, or started one in the new store. A run never stops it.
 */
function targetStillLive(entry: Entry, theirs: Theirs | undefined): Found | undefined {
  const live = liveOf(entry.converted)
  if (theirs === undefined || theirs.experiment === live?.newName) return undefined
  const ours = live === undefined ? 'no experiment' : `'${live.newName}'`
  return foundOf(entry.read.old.folder, live?.oldKey ?? null, {
    code: 'ANOTHER_EXPERIMENT_LIVE',
    message: `the new store has '${theirs.experiment}' live in '${theirs.instance}' and the old store serves ${ours} here`,
  })
}

/** The blockers the proof finds, one per kind of difference. */
async function proofBlockers(target: Checkable, experiment: string | null): Promise<Found[]> {
  const { assignment, different } = await prove(target)
  const reasons: Reason[] = []
  if (assignment !== undefined) reasons.push({ code: 'ASSIGNMENT_DIFFERS', message: assignment })
  if (different.length > 0) {
    reasons.push({
      code: 'PAYLOAD_DIFFERS',
      message: `the new document would not serve what the old library served: ${different
        .map((one) => `arm ${one.arm} ${one.locale ?? 'base'}`)
        .join(', ')}`,
    })
  }
  return reasons.map((reason) => foundOf(target.oldInstance, experiment, reason))
}

const noDefault = (instance: ReadInstance['old']): Reason => {
  const template = instance.hasTemplate
    ? instance.templateIsBlank
      ? ' The old template is only a blanked-out shape (every leaf empty, 0, false or []): do not use it as the default.'
      : ' The old template is a shape check, not what the app served: do not use it as the default.'
    : ''
  return {
    code: 'NO_DEFAULT',
    message: `no default was given: add this instance to the --defaults file, with the value the app served when getVariation returned null.${template}`,
  }
}

/** The live experiment the index names cannot be read at all. */
function unreadableLive(entry: Entry, left: ReadonlySet<string>): Found[] {
  const { read, converted } = entry
  // An archived record under the same name-id is not the one that was served.
  const found = converted.skipped.find((one) => !one.inArchive && one.oldKey === read.old.activeKey)
  return found === undefined || servedLeft(left, read.old.activeKey)
    ? []
    : [
        foundOf(read.old.folder, found.oldKey, {
          code: 'EXPERIMENT_UNREADABLE',
          message: found.reason,
        }),
      ]
}

/**
 * Work out one instance: what its document would become, what blocks it and what to check. Reads the
 * target, writes nothing. Throws a store problem, or a defect.
 */
export async function plan(planning: Planning, entry: Entry): Promise<Planned> {
  const { read, made, converted } = entry
  const folder = read.old.folder
  const left = planning.leftOut.get(folder) ?? NONE
  const existing = await readExisting(planning.target, made.key)
  const found = await theirsIn(made.key, existing?.bytes)
  const theirs =
    found !== undefined && liveMayBeAnothers(entry, found.experiment)
      ? { ...found, shared: true }
      : found
  const sharedNames = sharedIn(converted)
  const elsewhere = targetStillLive(entry, theirs)
  const stopped = (reason: Reason): Planned => {
    const planned = notBuilt(entry, 'skipped', reason, left)
    return {
      ...planned,
      theirs,
      blockers: [
        ...planned.blockers,
        ...unreadableLive(entry, left),
        ...(elsewhere === undefined ? [] : [elsewhere]),
      ],
    }
  }
  if (!Object.hasOwn(planning.defaults, folder)) return stopped(noDefault(read.old))
  const defaultValue = planning.defaults[folder] as JsonValue
  // A live experiment past the size limits stops its instance; any other is left out alone.
  const refused = liveOf(converted)?.refused
  if (refused?.code === 'DOCUMENT_TOO_LARGE') return stopped(refused)
  const wanted = converted.experiments.filter(
    (experiment) => !isLeft(left, experiment.oldKey, experiment.source.inArchive),
  )
  const needsValidate =
    !planning.ownValidate.has(folder) &&
    wanted.some((experiment) => shapeMessage(experiment, defaultValue) !== undefined)
  let built
  try {
    built = await buildDocument({
      instance: made.key,
      defaultValue,
      ownValidate: planning.ownValidate.has(folder),
      experiments: wanted.filter((experiment) => experiment.refused === undefined),
      existing: existing?.bytes,
      shared: (name) => entry.mayBeAnothers || sharedNames.has(name),
    })
  } catch (error) {
    if (!(error instanceof ChameleonError)) throw error
    return { ...stopped(reasonOf(error)), needsValidate }
  }
  let experiments = converted.experiments.map((experiment) => {
    const { inArchive } = experiment.source
    if (isLeft(left, experiment.oldKey, inArchive)) {
      return experimentOf(experiment, 'leftOut', onPurpose(converted, experiment.oldKey, inArchive))
    }
    const one = applyOutcome(experiment, built.outcomes.get(experiment.oldKey), defaultValue)
    const served = one.status === 'exists' || one.status === 'skipped'
    // The new store serves it: the blocker says what to do about it.
    return served && elsewhere !== undefined && one.newName === theirs?.experiment
      ? {
          ...one,
          reason: {
            code: 'ANOTHER_EXPERIMENT_LIVE',
            message: 'it is live in the new store: see what stops the run, below',
          },
        }
      : one
  })
  const live = liveOf(converted)
  const at = live === undefined ? -1 : converted.experiments.indexOf(live)
  const reason = experiments[at]?.reason
  const blockers = unreadableLive(entry, left)
  if (
    live !== undefined &&
    reason !== undefined &&
    !servedLeft(left, read.old.activeKey) &&
    !(elsewhere !== undefined && reason.code === 'ANOTHER_EXPERIMENT_LIVE')
  ) {
    blockers.push(foundOf(folder, live.oldKey, reason))
  }
  if (elsewhere !== undefined) blockers.push(elsewhere)
  const old = servedLeft(left, read.old.activeKey) ? undefined : planning.served.get(folder)
  let checkable: Checkable | undefined
  let proven = false
  if (old !== undefined && blockers.length === 0) {
    checkable = {
      oldInstance: folder,
      instance: made.key,
      defaultValue,
      ownValidate: planning.ownValidate.has(folder),
      old,
      bytes: built.bytes ?? existing?.bytes,
    }
    const found = await proofBlockers(checkable, live?.oldKey ?? null)
    proven = found.length === 0
    blockers.push(...found)
    const first = found[0]
    if (first !== undefined) {
      checkable = undefined
      experiments = experiments.map((one, i) =>
        i === at
          ? { ...one, status: 'skipped', reason: { code: first.code, message: first.message } }
          : one,
      )
    }
  }
  const has = (status: Status): boolean => experiments.some((one) => one.status === status)
  return {
    report: {
      ...baseOf(entry),
      status:
        built.bytes !== undefined
          ? 'ready'
          : has('alreadyImported')
            ? 'alreadyImported'
            : 'nothing',
      action:
        built.bytes === undefined
          ? null
          : existing === undefined
            ? 'new-document'
            : 'add-to-document',
      experiments: [
        ...experiments,
        ...unreadableOf(converted, (key, inArchive) => isLeft(left, key, inArchive)),
      ],
    },
    blockers,
    theirs,
    write:
      built.bytes === undefined ? undefined : { bytes: built.bytes, version: existing?.version },
    live: checkable,
    proven,
    needsValidate,
  }
}
