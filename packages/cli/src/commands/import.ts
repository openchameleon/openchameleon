import { rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { ChameleonError, StartupError, StorageError } from 'openchameleon'
import type { JsonValue } from 'openchameleon'
import { instanceKey, type IStorageAdapter } from 'openchameleon/adapter-kit'
import type { Flags } from '../args.js'
import { endpointAdvice, type Target } from '../config/load.js'
import { EXIT, RefusedError, UsageError } from '../errors.js'
import { readJson } from '../experiment-file.js'
import { buildDocument, type BuildOutcome, type BuiltDocument } from '../import/build.js'
import { convertInstance, type ConvertedExperiment } from '../import/convert.js'
import { uniqueKey } from '../import/keys.js'
import { readOldStore } from '../import/read-old.js'
import {
  mapCsv,
  mapJson,
  reportText,
  totalsOf,
  type Reason,
  type Report,
  type ReportExperiment,
  type ReportInstance,
  type Status,
} from '../import/report.js'
import { sourceOfBucket } from '../import/s3-source.js'
import { sourceOfDirectory, type OldSource } from '../import/source.js'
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
  }
}

function applyOutcome(
  converted: ConvertedExperiment,
  outcome: BuildOutcome | undefined,
): ReportExperiment {
  if (outcome === undefined || outcome.status === 'ready') return experimentOf(converted, 'ready')
  if (outcome.status === 'exists') {
    return experimentOf(converted, 'exists', {
      code: 'EXPERIMENT_EXISTS',
      message: 'an experiment with that name is already in the target: it is not overwritten',
    })
  }
  return experimentOf(converted, 'skipped', {
    code: outcome.code,
    message:
      outcome.code === 'INVALID_PAYLOAD'
        ? 'a payload, or a locale overlay merged over it, does not match the shape of the default'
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

interface Done {
  readonly built: BuiltDocument
  readonly action: ReportInstance['action']
  /** Set when the store refused the write and the import stopped. */
  readonly failure: WriteFailure | undefined
}

/**
 * Build one instance's document and, with `apply`, write it. The write creates the document when the
 * target has none and otherwise compares against the version read, so it never overwrites anything:
 * a write that loses to another writer is built again from the document that is there now, up to
 * three times. Throws a store problem (exit 4) or a library refusal of this instance's document.
 */
async function buildAndWrite(
  context: Context,
  target: IStorageAdapter,
  name: string,
  defaultValue: JsonValue,
  experiments: readonly ConvertedExperiment[],
): Promise<Done> {
  const key = instanceKey(name) as string
  for (let attempt = 1; ; attempt += 1) {
    const existing = await readExisting(target, name)
    const built = await buildDocument({
      instance: name,
      defaultValue,
      experiments,
      existing: existing?.bytes,
      operator: context.operator,
    })
    const action = existing === undefined ? 'new-document' : 'add-to-document'
    if (!context.flags.apply || built.bytes === undefined)
      return { built, action, failure: undefined }
    let written
    try {
      written = await target.write(key, built.bytes, existing?.version)
    } catch {
      written = { ok: false, kind: 'failed' } as const
    }
    if (written.ok) return { built, action, failure: undefined }
    if (written.kind !== 'conflict' || attempt >= MOST_ATTEMPTS) {
      return { built, action, failure: writeFailureOf(written.kind) }
    }
  }
}

export const importCommand: Command = {
  name: 'import',
  usage: '--from-bucket <old> | --from-dir <dir>',
  summary:
    'import an aws-chameleon bucket into the store (a dry run unless --apply; imported experiments arrive stopped or draft)',
  arguments: { min: 0, max: 0 },
  async run(context) {
    const { flags, io } = context
    checkFlags(flags)
    const reserved = flags.map === undefined ? undefined : await reserveMap(io.cwd, flags.map)
    try {
      return await doImport(context, reserved)
    } catch (error) {
      // The run ended without a report, so the empty map files are not left behind.
      if (reserved !== undefined) {
        await Promise.all([rm(reserved.json, { force: true }), rm(reserved.csv, { force: true })])
      }
      throw error
    }
  },
}

async function doImport(context: Context, reserved: ReservedMap | undefined): Promise<Result> {
  const { flags, io } = context
  const defaults = flags.defaults === undefined ? {} : await readDefaults(io.cwd, flags.defaults)
  const nowIso = new Date((io.now ?? Date.now)()).toISOString()

  const { source, described } = openSource(context)
  const old = await readOldStore(source)
  const target = await context.storage()

  const notes = [...old.notes]
  for (const name of Object.keys(defaults)) {
    if (!old.instances.some((entry) => entry.old.folder === name)) {
      notes.push(`the defaults file names an instance the old store does not have: '${name}'`)
    }
  }

  const takenInstances = new Set<string>()
  const instances: ReportInstance[] = []
  let failure: WriteFailure | undefined

  for (const folder of old.unreadable) {
    instances.push({
      oldName: folder.folder,
      newName: null,
      renamed: false,
      status: 'skipped',
      action: null,
      reason: { code: 'INDEX_UNREADABLE', message: folder.reason },
      warnings: [],
      experiments: [],
    })
  }

  for (const { old: instance, warnings } of old.instances) {
    const made = uniqueKey(instance.folder, takenInstances)
    const converted = convertInstance(instance, nowIso)
    const base = {
      oldName: instance.folder,
      newName: made.key,
      renamed: made.renamed,
      warnings: [
        ...warnings,
        ...converted.warnings,
        ...(made.suffixed
          ? [`another instance already has the key '${made.plain}': this one became '${made.key}'`]
          : []),
      ],
    }
    const unreadable: ReportExperiment[] = converted.skipped.map((entry) => ({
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
    }))

    if (failure !== undefined) {
      instances.push({
        ...base,
        status: 'notAttempted',
        action: null,
        experiments: [
          ...whole(converted.experiments, 'notAttempted', {
            code: 'NOT_ATTEMPTED',
            message: 'an earlier write failed, so this instance was not attempted',
          }),
          ...unreadable,
        ],
      })
      continue
    }

    if (!Object.hasOwn(defaults, instance.folder)) {
      const template = instance.hasTemplate
        ? instance.templateIsBlank
          ? ' The old template is only a blanked-out shape (every leaf empty, 0, false or []): do not use it as the default.'
          : ' The old template is a shape check, not what the app served: do not use it as the default.'
        : ''
      const reason: Reason = {
        code: 'NO_DEFAULT',
        message: `no default was given: add this instance to the --defaults file, with the value the app served when getVariation returned null.${template}`,
      }
      instances.push({
        ...base,
        status: 'skipped',
        action: null,
        reason,
        experiments: [
          ...whole(converted.experiments, 'skipped', {
            code: reason.code,
            message: 'its instance was skipped: see the reason above',
          }),
          ...unreadable,
        ],
      })
      continue
    }

    let done: Done
    try {
      done = await buildAndWrite(
        context,
        target,
        made.key,
        defaults[instance.folder] as JsonValue,
        converted.experiments,
      )
    } catch (error) {
      const store =
        (error instanceof StartupError &&
          (error.code === 'STORE_ACCESS_DENIED' || error.code === 'STORE_UNREACHABLE')) ||
        (error instanceof StorageError && error.code === 'STORAGE_FAILED')
      if (store || !(error instanceof ChameleonError)) {
        // A store problem or a defect stops the import like a refused write: this instance failed,
        // the rest are not attempted, and the report of what was already written is still printed.
        failure = {
          exitCode: store ? EXIT.storeUnusable : EXIT.refused,
          reason: store
            ? reasonOf(error)
            : { code: 'UNEXPECTED', message: 'an unexpected error stopped the import' },
        }
        instances.push({
          ...base,
          status: 'failed',
          action: null,
          reason: failure.reason,
          experiments: [...whole(converted.experiments, 'failed', failure.reason), ...unreadable],
        })
        continue
      }
      const reason = reasonOf(error)
      instances.push({
        ...base,
        status: 'skipped',
        action: null,
        reason,
        experiments: [
          ...whole(converted.experiments, 'skipped', {
            code: reason.code,
            message: 'its instance was skipped: see the reason above',
          }),
          ...unreadable,
        ],
      })
      continue
    }
    const { built } = done
    failure = done.failure
    const { action } = done

    const outcomes = built.outcomes
    let experiments = converted.experiments.map((experiment) =>
      applyOutcome(experiment, outcomes.get(experiment.oldKey)),
    )
    let status: Status = built.bytes === undefined ? 'nothing' : 'ready'
    if (failure !== undefined) {
      status = 'failed'
      const reason = failure.reason
      experiments = experiments.map((experiment) =>
        experiment.status === 'ready' ? { ...experiment, status: 'failed', reason } : experiment,
      )
    } else if (flags.apply && built.bytes !== undefined) {
      status = 'created'
      experiments = experiments.map((experiment) =>
        experiment.status === 'ready' ? { ...experiment, status: 'created' } : experiment,
      )
    }
    instances.push({
      ...base,
      status,
      action: built.bytes === undefined ? null : action,
      ...(failure === undefined ? {} : { reason: failure.reason }),
      experiments: [...experiments, ...unreadable],
    })
  }

  const report: Report = {
    mode: flags.apply ? 'apply' : 'dry-run',
    source: described,
    instances,
    notes,
    totals: totalsOf(instances),
  }
  if (reserved !== undefined) await writeMap(reserved, report)

  const incomplete =
    flags.apply &&
    instances.some(
      (instance) =>
        instance.status === 'skipped' ||
        instance.status === 'failed' ||
        instance.status === 'notAttempted' ||
        instance.experiments.some((experiment) => experiment.status !== 'created'),
    )
  const exitCode = failure?.exitCode ?? (incomplete ? EXIT.refused : EXIT.ok)
  const result: Result = {
    json: report,
    text: reportText(report),
    ...(exitCode === EXIT.ok ? {} : { exitCode }),
  }
  return result
}
