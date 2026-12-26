import { rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { ChameleonError, StartupError, StorageError } from 'openchameleon'
import type { JsonValue } from 'openchameleon'
import { instanceKey, type IStorageAdapter } from 'openchameleon/adapter-kit'
import type { Flags } from '../args.js'
import { endpointAdvice, type Target } from '../config/load.js'
import { EXIT, RefusedError, UsageError } from '../errors.js'
import { readJson } from '../experiment-file.js'
import { buildDocument, type BuildOutcome } from '../import/build.js'
import {
  convertInstance,
  type ConvertedExperiment,
  type ConvertedInstance,
} from '../import/convert.js'
import { shares } from '../import/counts.js'
import { uniqueKey, type MadeKey } from '../import/keys.js'
import { readOldLive, type Expected, type OldLive } from '../import/old-live.js'
import { firstMismatch } from '../import/shape-mismatch.js'
import { mergedOver } from '../import/translations.js'
import { readOldStore, type ReadInstance } from '../import/read-old.js'
import {
  mapCsv,
  mapJson,
  reportText,
  totalsOf,
  type Blocker,
  type Reason,
  type Report,
  type ReportExperiment,
  type ReportInstance,
  type Status,
} from '../import/report.js'
import { sourceOfBucket } from '../import/s3-source.js'
import { sourceOfDirectory, type OldSource } from '../import/source.js'
import { checkIds, prove, type Check, type Checkable } from '../import/verify.js'
import { safe } from '../text.js'
import type { Command, Context, Result } from './command.js'

/** The most one document already in the target may hold when the import reads it. */
const EXISTING_MAX_BYTES = 8 * 1024 * 1024

/** How many times a write that lost to another writer is built again from the document now there. */
const MOST_ATTEMPTS = 3

function checkFlags(flags: Flags): void {
  if ((flags.fromBucket === undefined) === (flags.fromDir === undefined)) {
    throw new UsageError('give the old store with exactly one of --from-bucket or --from-dir')
  }
  if (
    flags.fromDir !== undefined &&
    (flags.fromPrefix !== undefined ||
      flags.fromRegion !== undefined ||
      flags.fromEndpoint !== undefined)
  ) {
    throw new UsageError(
      '--from-prefix, --from-region and --from-endpoint go with --from-bucket, not --from-dir',
    )
  }
}

function openSource(context: Context): { source: OldSource; described: Report['source'] } {
  const { flags, io } = context
  if (flags.fromDir !== undefined) {
    return {
      source: sourceOfDirectory(resolve(io.cwd, flags.fromDir)),
      described: { kind: 'folder', path: flags.fromDir },
    }
  }
  const target: Target = {
    bucket: flags.fromBucket as string,
    prefix: flags.fromPrefix ?? '',
    ...(flags.fromRegion === undefined ? {} : { region: flags.fromRegion }),
    ...(flags.fromEndpoint === undefined ? {} : { endpoint: flags.fromEndpoint }),
  }
  if (target.endpoint !== undefined) {
    for (const warning of endpointAdvice(target.endpoint)) {
      io.stderr.write(`warning: ${safe(warning)}\n`)
    }
  }
  return {
    source: sourceOfBucket(target, io.sourceClient?.(target)),
    described: { kind: 'bucket', bucket: target.bucket, prefix: target.prefix },
  }
}

/** The defaults file: instance name (as the old folder was called) to the value the app served for `null`. */
async function readDefaults(cwd: string, argument: string): Promise<Record<string, unknown>> {
  const value = await readJson(cwd, argument)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RefusedError(
      `'${argument}' must hold a JSON object of instance names to the defaults the app served`,
    )
  }
  return value as Record<string, unknown>
}

/** What the target holds for an instance: the document and its version, or nothing. */
async function readExisting(
  adapter: IStorageAdapter,
  instance: string,
): Promise<{ readonly bytes: Uint8Array; readonly version: string } | undefined> {
  const result = await adapter.read(instanceKey(instance) as string, {
    maxBytes: EXISTING_MAX_BYTES,
  })
  if (result.ok && result.status === 'found') {
    return { bytes: result.bytes, version: result.version }
  }
  if (!result.ok && result.kind === 'notFound') return undefined
  if (!result.ok && result.kind === 'accessDenied') {
    throw new StartupError(
      'STORE_ACCESS_DENIED',
      'the store refused the read: the credentials need read on the prefix',
    )
  }
  if (!result.ok && result.kind === 'unreachable') {
    throw new StartupError('STORE_UNREACHABLE', 'the store could not be reached')
  }
  throw new StorageError('STORAGE_FAILED', 'the store could not be read')
}

const reasonOf = (error: unknown): Reason =>
  error instanceof ChameleonError
    ? { code: error.code, message: error.message }
    : { code: 'UNEXPECTED', message: 'an unexpected error stopped this instance' }

function experimentOf(
  converted: ConvertedExperiment,
  status: Status,
  reason?: Reason,
): ReportExperiment {
  return {
    oldKey: converted.oldKey,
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
  if (outcome.status === 'exists') {
    return experimentOf(converted, 'exists', {
      code: 'EXPERIMENT_EXISTS',
      message: 'a different experiment with that name is in the target: it is not overwritten',
    })
  }
  return experimentOf(converted, 'skipped', {
    code: outcome.code,
    message:
      outcome.code === 'INVALID_PAYLOAD'
        ? (shapeMessage(converted, defaultValue) ?? outcome.message)
        : outcome.message,
  })
}

/** Every experiment of a skipped instance, listed with the same reason, so the report is complete. */
function whole(
  experiments: readonly ConvertedExperiment[],
  status: Status,
  reason: Reason,
): ReportExperiment[] {
  return experiments.map((experiment) => experimentOf(experiment, status, reason))
}

/** The two map files, created empty before anything is read so the run cannot end on a map it cannot write. */
interface ReservedMap {
  readonly json: string
  readonly csv: string
}

/**
 * Create `<path>.json` and `<path>.csv` empty with the exclusive flag, before anything is read or
 * written: a folder that is not there, a file that exists or any other failure is a usage error
 * with no store call made, and neither file is left behind. The map never overwrites.
 */
async function reserveMap(cwd: string, base: string): Promise<ReservedMap> {
  const stem = resolve(cwd, base.replace(/\.(json|csv)$/i, ''))
  const folder = dirname(stem)
  const isFolder = await stat(folder).then(
    (info) => info.isDirectory(),
    () => false,
  )
  if (!isFolder) {
    throw new UsageError(`the folder of the map path '${folder}' is not there or is not a folder`)
  }
  const made: string[] = []
  for (const path of [`${stem}.json`, `${stem}.csv`]) {
    try {
      await writeFile(path, '', { flag: 'wx' })
      made.push(path)
    } catch {
      await Promise.all(made.map((file) => rm(file, { force: true })))
      throw new UsageError(
        `cannot create the map file '${path}': it already exists or cannot be created, and the map never overwrites, so remove it or pick another --map`,
      )
    }
  }
  return { json: `${stem}.json`, csv: `${stem}.csv` }
}

/** Fill the files `reserveMap` created. */
async function writeMap(reserved: ReservedMap, report: Report): Promise<void> {
  await writeFile(reserved.json, mapJson(report))
  await writeFile(reserved.csv, mapCsv(report))
}

interface WriteFailure {
  readonly exitCode: number
  readonly reason: Reason
}

/** Why a write the store refused stopped the import, and the exit code it gets. */
function writeFailureOf(kind: string): WriteFailure {
  switch (kind) {
    case 'conflict':
      return {
        exitCode: EXIT.conflict,
        reason: {
          code: 'CONFLICT',
          message: 'another write kept landing first: run the import again',
        },
      }
    case 'tooLarge':
      return {
        exitCode: EXIT.refused,
        reason: {
          code: 'DOCUMENT_TOO_LARGE',
          message: 'the store refused the document as too large',
        },
      }
    case 'accessDenied':
      return {
        exitCode: EXIT.storeUnusable,
        reason: {
          code: 'STORE_ACCESS_DENIED',
          message: 'the store refused the write: the credentials need write on the prefix',
        },
      }
    case 'unreachable':
      return {
        exitCode: EXIT.storeUnusable,
        reason: { code: 'STORE_UNREACHABLE', message: 'the store could not be reached' },
      }
    default:
      return {
        exitCode: EXIT.storeUnusable,
        reason: { code: 'STORAGE_FAILED', message: 'the store could not be written' },
      }
  }
}

/** The one thing no import can carry, said whenever there is a live experiment. */
const NUMBER_IDS =
  'arms are carried for ids your code passes as text of 1 to 256 bytes (UTF-8); a longer id now gets the default. The old library gave every id passed as a number one and the same arm, which cannot be carried: check what your code passes to getVariation'

const SKIP = 'or leave the instance out on purpose with --skip'
const COPY = 'in a copy of the old bucket imported with --from-dir'

/** What to do about a live experiment that cannot be carried. */
const ACTIONS: Readonly<Record<string, string>> = {
  INDEX_UNREADABLE: `repair or restore its index.json ${COPY}, ${SKIP}`,
  INSTANCE_MISSING: `copy the whole old bucket again, onto a disk that keeps upper and lower case, ${SKIP}`,
  ARCHIVE_UNREADABLE: `repair archive.json ${COPY}, or remove it from the copy to go on without its archived experiments, ${SKIP}`,
  EXPERIMENT_UNREADABLE: `repair the record ${COPY}, ${SKIP}`,
  SEED_NOT_CARRIED: `stop the experiment in the old library and start a new one, ${SKIP}`,
  SPLITS_NOT_CARRIED: `stop the experiment in the old library and start a new one, ${SKIP}`,
  NO_DEFAULT: `add the instance to the --defaults file, ${SKIP}`,
  INVALID_PAYLOAD: `give a default whose shape every payload and translation fits; or pass your own validate to getInstance in the code and add --custom-validate with this instance, ${SKIP}`,
  EXPERIMENT_EXISTS: `import into an empty prefix, or remove that experiment from the target, ${SKIP}`,
  ANOTHER_EXPERIMENT_LIVE: `deactivate the live experiment in the target, ${SKIP}`,
  PAYLOAD_DIFFERS: `change the payload or translation named ${COPY}, ${SKIP}`,
  LOCALES_COLLIDE: `keep one of the two tags, or make their translations the same, ${COPY}, ${SKIP}`,
  ASSIGNMENT_DIFFERS: `do not apply: report this as a defect of the import, ${SKIP}`,
  LIVE_NOT_PROVEN: `do not apply: report this as a defect of the import, ${SKIP}`,
}

const blockerOf = (instance: string, experiment: string | null, reason: Reason): Blocker => ({
  instance,
  experiment,
  code: reason.code,
  message: reason.message,
  action: ACTIONS[reason.code] ?? `fix what the message names, ${SKIP}`,
})

/** One instance, worked out but not written. */
interface Planned {
  readonly report: ReportInstance
  readonly blockers: readonly Blocker[]
  /** The document to write, when there is something new. */
  readonly write: { readonly bytes: Uint8Array; readonly version: string | undefined } | undefined
  /** The old live experiment and the document it would be served from. */
  readonly live: Checkable | undefined
  /** True when the proof ran and found no difference. */
  readonly proven: boolean
}

/** What every instance is planned with. */
interface Planning {
  readonly target: IStorageAdapter
  readonly defaults: Record<string, unknown>
  /** What each old instance served, read apart from the converter. */
  readonly served: ReadonlyMap<string, OldLive | undefined>
  readonly ownValidate: ReadonlySet<string>
}

interface Entry {
  readonly read: ReadInstance
  readonly made: MadeKey
  readonly converted: ConvertedInstance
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

function unreadableOf(converted: ConvertedInstance): ReportExperiment[] {
  return converted.skipped.map((entry) => ({
    oldKey: entry.oldKey,
    oldId: null,
    oldName: null,
    newName: null,
    renamed: false,
    oldState: null,
    newState: null,
    status: 'skipped',
    reason: { code: 'EXPERIMENT_UNREADABLE', message: entry.reason },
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
function notBuilt(entry: Entry, status: Status, reason: Reason): Planned {
  const { read, converted } = entry
  const live = liveOf(converted)
  return {
    report: {
      ...baseOf(entry),
      status,
      action: null,
      reason,
      experiments: [
        ...whole(converted.experiments, status, {
          code: reason.code,
          message: 'its instance was skipped: see the reason above',
        }),
        ...unreadableOf(converted),
      ],
    },
    blockers:
      live === undefined || status !== 'skipped'
        ? []
        : [blockerOf(read.old.folder, live.oldKey, live.refused ?? reason)],
    write: undefined,
    live: undefined,
    proven: false,
  }
}

/** The blockers the proof finds, one per kind of difference. */
async function proofBlockers(target: Checkable, experiment: string | null): Promise<Blocker[]> {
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
  return reasons.map((reason) => blockerOf(target.oldInstance, experiment, reason))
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
function unreadableLive(entry: Entry): Blocker[] {
  const { read, converted } = entry
  const found = converted.skipped.find((one) => one.oldKey === read.old.activeKey)
  // A readable record filed elsewhere under the same name-id is not the one that was served.
  return found === undefined || liveOf(converted)?.oldKey === found.oldKey
    ? []
    : [
        blockerOf(read.old.folder, found.oldKey, {
          code: 'EXPERIMENT_UNREADABLE',
          message: found.reason,
        }),
      ]
}

/**
 * Work out one instance: what its document would become, what blocks it and what to check. Reads the
 * target, writes nothing. Throws a store problem, or a defect.
 */
async function plan(planning: Planning, entry: Entry): Promise<Planned> {
  const { read, made, converted } = entry
  const folder = read.old.folder
  if (!Object.hasOwn(planning.defaults, folder)) {
    const planned = notBuilt(entry, 'skipped', noDefault(read.old))
    return { ...planned, blockers: [...planned.blockers, ...unreadableLive(entry)] }
  }
  const defaultValue = planning.defaults[folder] as JsonValue
  const existing = await readExisting(planning.target, made.key)
  let built
  try {
    built = await buildDocument({
      instance: made.key,
      defaultValue,
      ownValidate: planning.ownValidate.has(folder),
      experiments: converted.experiments.filter((experiment) => experiment.refused === undefined),
      existing: existing?.bytes,
    })
  } catch (error) {
    if (!(error instanceof ChameleonError)) throw error
    const planned = notBuilt(entry, 'skipped', reasonOf(error))
    return { ...planned, blockers: [...planned.blockers, ...unreadableLive(entry)] }
  }
  let experiments = converted.experiments.map((experiment) =>
    applyOutcome(experiment, built.outcomes.get(experiment.oldKey), defaultValue),
  )
  const live = liveOf(converted)
  const blockers = unreadableLive(entry)
  const at = live === undefined ? -1 : converted.experiments.indexOf(live)
  const reason = experiments[at]?.reason
  if (live !== undefined && reason !== undefined) {
    blockers.push(blockerOf(folder, live.oldKey, reason))
  }
  const old = planning.served.get(folder)
  let checkable: Checkable | undefined
  let proven = false
  if (old !== undefined) {
    checkable = {
      oldInstance: folder,
      instance: made.key,
      defaultValue,
      ownValidate: planning.ownValidate.has(folder),
      old,
      bytes: built.bytes ?? existing?.bytes,
    }
    if (blockers.length === 0) {
      const found = await proofBlockers(checkable, live?.oldKey ?? null)
      proven = found.length === 0
      blockers.push(...found)
      const first = found[0]
      if (first !== undefined) {
        experiments = experiments.map((one, i) =>
          i === at
            ? { ...one, status: 'skipped', reason: { code: first.code, message: first.message } }
            : one,
        )
      }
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
      experiments: [...experiments, ...unreadableOf(converted)],
    },
    blockers,
    write:
      built.bytes === undefined ? undefined : { bytes: built.bytes, version: existing?.version },
    live: checkable,
    proven,
  }
}

/** A store problem or a defect, as what stopped the run. */
function failureOfError(error: unknown): WriteFailure {
  const store =
    (error instanceof StartupError &&
      (error.code === 'STORE_ACCESS_DENIED' || error.code === 'STORE_UNREACHABLE')) ||
    (error instanceof StorageError && error.code === 'STORAGE_FAILED')
  return {
    exitCode: store ? EXIT.storeUnusable : EXIT.refused,
    reason: store
      ? reasonOf(error)
      : { code: 'UNEXPECTED', message: 'an unexpected error stopped the import' },
  }
}

const NOT_ATTEMPTED: Reason = {
  code: 'NOT_ATTEMPTED',
  message: 'an earlier step failed, so this instance was not attempted',
}

const BLOCKED: Reason = {
  code: 'BLOCKED',
  message: 'nothing was written: see the live experiments that cannot be carried, or the check',
}

/** The same instance, with what was ready marked as something else. */
function marked(report: ReportInstance, status: Status, reason?: Reason): ReportInstance {
  return {
    ...report,
    status,
    ...(reason === undefined ? {} : { reason }),
    experiments: report.experiments.map((one) =>
      one.status === 'ready'
        ? { ...one, status, ...(reason === undefined ? {} : { reason }) }
        : one,
    ),
  }
}

/**
 * Write one planned instance. The write creates the document when the target has none and otherwise
 * compares against the version read, so it never overwrites anything: a write that loses to another
 * writer is planned again from the document that is there now, up to three times.
 */
async function write(
  planning: Planning,
  entry: Entry,
  first: Planned,
): Promise<{ readonly report: ReportInstance; readonly failure?: WriteFailure }> {
  const key = instanceKey(entry.made.key) as string
  let planned = first
  for (let attempt = 1; ; attempt += 1) {
    if (planned.write === undefined) return { report: planned.report }
    let written
    try {
      written = await planning.target.write(key, planned.write.bytes, planned.write.version)
    } catch {
      written = { ok: false, kind: 'failed' } as const
    }
    if (written.ok) return { report: marked(planned.report, 'created') }
    let failure = writeFailureOf(written.kind)
    if (written.kind === 'conflict' && attempt < MOST_ATTEMPTS) {
      try {
        planned = await plan(planning, entry)
        if (planned.blockers.length === 0) continue
        failure = writeFailureOf('conflict')
      } catch (error) {
        failure = failureOfError(error)
      }
    }
    return { report: marked(planned.report, 'failed', failure.reason), failure }
  }
}

/** Compare the ids again, with each document as the target now holds it. */
async function checkWritten(
  target: IStorageAdapter,
  live: readonly Checkable[],
  file: string,
): Promise<Check> {
  const stored: Checkable[] = []
  for (const one of live) {
    stored.push({ ...one, bytes: (await readExisting(target, one.instance))?.bytes })
  }
  return checkIds(stored, file)
}

export const importCommand: Command = {
  name: 'import',
  usage: '--from-bucket <old> | --from-dir <dir>',
  summary:
    'import an aws-chameleon bucket into the store (a dry run unless --apply; every user keeps their arm)',
  arguments: { min: 0, max: 0 },
  async run(context) {
    const { flags, io } = context
    checkFlags(flags)
    const idsFile = flags.checkIds === undefined ? undefined : resolve(io.cwd, flags.checkIds)
    if (idsFile !== undefined) {
      const readable = await stat(idsFile).then(
        (info) => info.isFile(),
        () => false,
      )
      if (!readable) throw new UsageError(`cannot read the file '${flags.checkIds}'`)
    }
    const reserved = flags.map === undefined ? undefined : await reserveMap(io.cwd, flags.map)
    try {
      return await doImport(context, idsFile, reserved)
    } catch (error) {
      // The run ended without a report, so the empty map files are not left behind.
      if (reserved !== undefined) {
        await Promise.all([rm(reserved.json, { force: true }), rm(reserved.csv, { force: true })])
      }
      throw error
    }
  },
}

/**
 * Every old live experiment, counted from the old store, is proven, left out with `--skip`, or
 * named by a blocker: one that is none of these gets a blocker of its own.
 */
function coverageOf(
  expected: readonly Expected[],
  planned: readonly { readonly entry: Entry; readonly plan: Planned }[],
  skip: ReadonlySet<string>,
  blockers: readonly Blocker[],
): { readonly proof: Report['proof']; readonly blockers: readonly Blocker[] } {
  const proven = new Set(
    planned.filter(({ plan }) => plan.proven).map(({ entry }) => entry.read.old.folder),
  )
  const named = new Set(blockers.map((one) => one.instance))
  const missed = expected.filter(
    ({ folder }) => !skip.has(folder) && !proven.has(folder) && !named.has(folder),
  )
  return {
    proof: {
      live: expected.length,
      proven: expected.filter(({ folder }) => proven.has(folder)).length,
      leftOut: expected.filter(({ folder }) => skip.has(folder)).length,
    },
    blockers: missed.map(({ folder }) =>
      blockerOf(folder, null, {
        code: 'LIVE_NOT_PROVEN',
        message: 'the old store serves an experiment here that the import did not prove',
      }),
    ),
  }
}

async function doImport(
  context: Context,
  idsFile: string | undefined,
  reserved: ReservedMap | undefined,
): Promise<Result> {
  const { flags, io } = context
  const defaults = flags.defaults === undefined ? {} : await readDefaults(io.cwd, flags.defaults)
  const nowIso = new Date((io.now ?? Date.now)()).toISOString()

  const { source, described } = openSource(context)
  const old = await readOldStore(source)
  const expected = await readOldLive(source)
  const skip = new Set(flags.skip ?? [])
  const ownValidate = new Set(flags.customValidate ?? [])
  const planning: Planning = {
    target: await context.storage(),
    defaults,
    served: new Map(expected.map((one) => [one.folder, one.live])),
    ownValidate,
  }

  const folders = new Set([
    ...old.instances.map((entry) => entry.old.folder),
    ...old.unreadable.map((entry) => entry.folder),
  ])
  const notes: string[] = []
  for (const name of ownValidate) {
    if (!folders.has(name)) {
      notes.push(`--custom-validate names an instance the old store does not have: '${name}'`)
    }
  }
  for (const name of Object.keys(defaults)) {
    if (!folders.has(name)) {
      notes.push(`the defaults file names an instance the old store does not have: '${name}'`)
    }
  }
  for (const name of skip) {
    notes.push(
      folders.has(name)
        ? `left out on purpose (--skip): '${name}'`
        : `--skip names an instance the old store does not have: '${name}'`,
    )
  }

  const reports: ReportInstance[] = []
  const blockers: Blocker[] = []
  for (const folder of old.unreadable) {
    const reason = { code: folder.code, message: folder.reason }
    const leftOut = skip.has(folder.folder)
    reports.push({
      oldName: folder.folder,
      newName: null,
      renamed: false,
      status: leftOut ? 'leftOut' : 'skipped',
      action: null,
      reason,
      warnings: [],
      experiments: [],
    })
    // Whether it had a live experiment cannot be known, so it counts as one.
    if (!leftOut) blockers.push(blockerOf(folder.folder, null, reason))
  }

  // Every instance is planned, and checked, before the first write.
  const taken = new Set<string>()
  const planned: { readonly entry: Entry; readonly plan: Planned }[] = []
  let failure: WriteFailure | undefined
  for (const read of old.instances) {
    // Skipped instances take their names too, so --skip changes no other name.
    const entry: Entry = {
      read,
      made: uniqueKey(read.old.folder, taken),
      converted: convertInstance(read.old, nowIso),
    }
    let made: Planned
    if (skip.has(read.old.folder)) {
      made = notBuilt(entry, 'leftOut', {
        code: 'LEFT_OUT',
        message: 'left out on purpose with --skip',
      })
    } else if (failure !== undefined) {
      made = notBuilt(entry, 'notAttempted', NOT_ATTEMPTED)
    } else {
      try {
        made = await plan(planning, entry)
      } catch (error) {
        failure = failureOfError(error)
        made = notBuilt(entry, 'failed', failure.reason)
      }
    }
    planned.push({ entry, plan: made })
    blockers.push(...made.blockers)
  }

  // An archive that cannot be read may hold experiments: it stops the run until it is dealt with.
  for (const read of old.instances) {
    if (read.archiveProblem !== undefined && !skip.has(read.old.folder)) {
      const reason = { code: 'ARCHIVE_UNREADABLE', message: read.archiveProblem }
      blockers.push(blockerOf(read.old.folder, null, reason))
    }
  }
  const coverage = coverageOf(expected, planned, skip, blockers)
  blockers.push(...coverage.blockers)

  const live = planned.flatMap(({ plan }) => (plan.live === undefined ? [] : [plan.live]))
  if (live.length > 0) notes.push(NUMBER_IDS)
  let check: Check | undefined
  if (idsFile !== undefined && failure === undefined) check = await checkIds(live, idsFile)

  const blocked = blockers.length > 0 || check?.differs === true
  let wrote = false
  for (const { entry, plan: one } of planned) {
    if (!flags.apply || one.write === undefined) {
      reports.push(one.report)
    } else if (blocked || failure !== undefined) {
      reports.push(marked(one.report, 'notAttempted', blocked ? BLOCKED : NOT_ATTEMPTED))
    } else {
      const done = await write(planning, entry, one)
      failure = done.failure
      wrote = true
      reports.push(done.report)
    }
  }
  if (wrote && failure === undefined && idsFile !== undefined) {
    check = await checkWritten(planning.target, live, idsFile)
  }

  const report: Report = {
    mode: flags.apply ? 'apply' : 'dry-run',
    source: described,
    instances: reports,
    blockers,
    proof: coverage.proof,
    customValidate: planned.flatMap(({ entry }) =>
      ownValidate.has(entry.read.old.folder) && !skip.has(entry.read.old.folder)
        ? [{ oldName: entry.read.old.folder, newName: entry.made.key }]
        : [],
    ),
    ...(check === undefined ? {} : { check }),
    notes,
    totals: totalsOf(reports),
  }
  if (reserved !== undefined) await writeMap(reserved, report)

  const done: readonly Status[] = ['created', 'alreadyImported', 'leftOut']
  const incomplete =
    flags.apply &&
    reports.some(
      (instance) =>
        instance.status === 'skipped' ||
        instance.status === 'failed' ||
        instance.status === 'notAttempted' ||
        instance.experiments.some((experiment) => !done.includes(experiment.status)),
    )
  const refused = blockers.length > 0 || check?.differs === true || incomplete
  const exitCode = failure?.exitCode ?? (refused ? EXIT.refused : EXIT.ok)
  return {
    json: report,
    text: reportText(report),
    ...(exitCode === EXIT.ok ? {} : { exitCode }),
  }
}
