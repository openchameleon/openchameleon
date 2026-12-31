import { stat } from 'node:fs/promises'
import { normalize, resolve, sep } from 'node:path'
import { normalizePrefix } from 'openchameleon/adapter-kit'
import type { Flags } from '../args.js'
import { endpointAdvice, type Target } from '../config/load.js'
import { EXIT, RefusedError, UsageError } from '../errors.js'
import { readJson } from '../experiment-file.js'
import { leftOutAction, unreadAction } from '../import/advice.js'
import type { MapStores } from '../import/map-model.js'
import { reserveMap, writeMap, type ReservedMap } from '../import/map.js'
import { isTree } from '../import/old-json.js'
import { readOldLive, type Expected } from '../import/old-live.js'
import { askedPart, notAsked, requireInstances, selectionOf } from '../import/only.js'
import { exitCodeOf } from '../import/outcome.js'
import { planRun } from '../import/plan-run.js'
import type { Planning } from '../import/plan.js'
import { readOldStore } from '../import/read-old.js'
import {
  MAP_FAILED,
  quoteFlag,
  reportText,
  summaryOf,
  totalsOf,
  type Report,
} from '../import/report.js'
import { sourceOfBucket } from '../import/s3-source.js'
import { servedLeft, skipsOf } from '../import/skips.js'
import { sourceOfDirectory, type OldSource } from '../import/source.js'
import { checkIds, type Check } from '../import/verify.js'
import { wordingFor } from '../import/wording.js'
import { checkWritten, failureOfError, writeAll, type WriteFailure } from '../import/write.js'
import { safe } from '../text.js'
import type { Command, Context, Result } from './command.js'

/** The one thing no import can carry, said whenever there is a live experiment. */
const NUMBER_IDS =
  'arms are carried for ids your code passes as text of 1 to 256 bytes (UTF-8); a longer id now gets the default. The old library gave every id passed as a number one and the same arm, which cannot be carried: check what your code passes to getVariation'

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

/** `./old/` and `old` are one folder. */
const folderName = (path: string): string => normalize(path).replace(/(?<=.)[\\/]+$/, '') || sep

/**
 * The old store as the report and the map name it: nothing resolved, and each way of writing one
 * folder or prefix made the same.
 */
function describeSource(flags: Flags): Report['source'] {
  return flags.fromDir !== undefined
    ? { kind: 'folder', path: folderName(flags.fromDir) }
    : {
        kind: 'bucket',
        bucket: flags.fromBucket as string,
        prefix: normalizePrefix(flags.fromPrefix ?? ''),
      }
}

/** The flags that name the store, to put on a command the report prints. */
const storeFlags = (flags: Flags): string =>
  (['config', 'env', 'bucket', 'prefix', 'endpoint'] as const)
    .map((name) => {
      const value = flags[name]
      return value === undefined ? '' : ` --${name} ${quoteFlag(value)}`
    })
    .join('')

const UNNAMED =
  'without --map nothing protects the names: an instance whose new name is now that of one moved before can be written into its document. Give --map, with the same path, in every run'

async function storesOf({ flags, target }: Context): Promise<MapStores> {
  const { bucket, prefix, endpoint } = await target()
  return {
    source: describeSource(flags),
    target: {
      bucket,
      prefix: normalizePrefix(prefix),
      ...(endpoint === undefined ? {} : { endpoint }),
    },
  }
}

function openSource(context: Context): OldSource {
  const { flags, io } = context
  if (flags.fromDir !== undefined) return sourceOfDirectory(resolve(io.cwd, flags.fromDir))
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
  return sourceOfBucket(target, io.sourceClient?.(target))
}

/** The defaults file: instance name (as the old folder was called) to the value the app served for `null`. */
async function readDefaults(cwd: string, argument: string): Promise<Record<string, unknown>> {
  const value = await readJson(cwd, argument)
  if (!isTree(value)) {
    throw new RefusedError(
      `'${argument}' must hold a JSON object of instance names to the defaults the app served`,
    )
  }
  return value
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
    if (idsFile !== undefined && !(await isFile(idsFile))) {
      throw new UsageError(`cannot read the file '${flags.checkIds}'`)
    }
    const reserved =
      flags.map === undefined
        ? undefined
        : await reserveMap(
            io.cwd,
            flags.map,
            // With --only, the map that is there is added to.
            flags.only === undefined ? undefined : await storesOf(context),
          )
    return await doImport(context, idsFile, reserved)
  },
}

/** Whether `path` is a file that can be looked at: any failure says no. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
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

  const source = openSource(context)
  const only = flags.only === undefined ? undefined : new Set(flags.only)
  const selection = selectionOf(only, flags.skip ?? [])
  const read = await readOldStore(source, selection.reads)
  const old = askedPart(read, selection)
  const { expected, idle } = await readOldLive(source, selection.asks)
  const folders = new Set(read.folders)
  requireInstances('only', only ?? [], folders)
  const ownValidate = new Set(flags.customValidate ?? [])
  requireInstances('custom-validate', ownValidate, folders)
  // A `--skip` may name a record of an instance that was read only to look it up.
  const names = {
    folders,
    instances: read.instances,
    paths: new Map(read.unread.map((one) => [one.path, one.instance])),
    unchecked: read.unreadable.map(({ folder }) => folder).filter((one) => !selection.asks(one)),
  }
  const skipping = skipsOf(flags.skip ?? [], names, selection.asks)
  const skip = skipping.instances
  // The index names the live experiment even when its record cannot be read.
  const liveKeys = new Map(old.instances.map(({ old: one }) => [one.folder, one.activeKey]))
  const served = new Map(expected.map(({ folder }) => [folder, liveKeys.get(folder) ?? null]))
  const isLeftOut = ({ folder }: Expected): boolean =>
    skip.has(folder) || servedLeft(skipping.records.get(folder), served.get(folder) ?? null)
  // Skipped by its own path, or with its whole instance.
  const unread = old.unread.filter(
    ({ path, instance }) =>
      flags.skip?.includes(path) !== true && !(instance !== undefined && skip.has(instance)),
  )
  const planning: Planning = {
    target: await context.storage(),
    defaults,
    served: new Map(expected.map((one) => [one.folder, one.live])),
    ownValidate,
    leftOut: skipping.records,
    words: wordingFor(only !== undefined, storeFlags(flags)),
  }

  const notes: string[] = []
  for (const name of Object.keys(defaults)) {
    if (!folders.has(name)) {
      notes.push(`the defaults file names an instance the old store does not have: '${name}'`)
    }
  }
  notes.push(...skipping.notes)
  if (only !== undefined && reserved === undefined) notes.push(UNNAMED)
  for (const name of ownValidate) {
    if (!selection.asks(name)) notes.push(notAsked('custom-validate', name))
  }
  if (expected.length > 0) notes.push(NUMBER_IDS)

  const run = await planRun({
    planning,
    old,
    expected,
    skip,
    isLeftOut,
    nowIso,
    names,
    served,
    mapped: reserved?.names ?? new Map(),
  })
  const live = run.instances.flatMap(({ plan }) => (plan.live === undefined ? [] : [plan.live]))
  let check: Check | undefined
  if (idsFile !== undefined && run.failure === undefined) check = await checkIds(live, idsFile)
  const { reports, failure, wrote } = await writeAll(planning, run.instances, {
    apply: flags.apply === true,
    blocked: run.blockers.length > 0 || check?.differs === true,
    failure: run.failure,
  })
  let checkFailed: WriteFailure | undefined
  if (wrote && failure === undefined && idsFile !== undefined) {
    try {
      check = await checkWritten(planning.target, live, idsFile)
    } catch (error) {
      // What was written is written: the report and the map must still reach the operator.
      check = undefined
      checkFailed = failureOfError(error)
    }
  }

  // A blocked experiment is not compared: what it would differ by is not known to be what runs.
  const notCompared = {
    blocked: expected.filter((one) => !isLeftOut(one)).length - run.proof.proven,
    leftOut: run.proof.leftOut,
  }
  const instances = [...run.unreadable, ...reports]
  // The map is written before the summary is made, so the report's exit code is the process's.
  let mapFailed = false
  if (reserved !== undefined) {
    try {
      notes.push(...(await writeMap(reserved, await storesOf(context), instances)))
    } catch {
      // What was written is already written: the report must still reach the operator.
      mapFailed = true
      io.stderr.write(`warning: ${MAP_FAILED}\n`)
    }
  }
  const facts = {
    mode: flags.apply ? 'apply' : 'dry-run',
    source: describeSource(flags),
    instances,
    ...(only === undefined ? {} : { notAsked: folders.size - only.size }),
    blockers: run.blockers,
    proof: run.proof,
    customValidate: run.instances.flatMap(({ entry }) =>
      ownValidate.has(entry.read.old.folder) && !skip.has(entry.read.old.folder)
        ? [{ oldName: entry.read.old.folder, newName: entry.made.key }]
        : [],
    ),
    ...(check === undefined ? {} : { check: { ...check, notCompared } }),
    ...(checkFailed === undefined ? {} : { checkFailed: checkFailed.reason }),
    notes,
    totals: totalsOf(instances),
  } as const
  const judged = exitCodeOf(facts, failure, unread.length)
  const late = checkFailed?.exitCode ?? (mapFailed ? EXIT.refused : EXIT.ok)
  const exitCode = judged === EXIT.ok ? late : judged
  const report: Report = {
    ...facts,
    summary: summaryOf(facts, {
      exitCode,
      needsValidate: run.instances.flatMap(({ entry, plan: one }) =>
        one.needsValidate ? [entry.read.old.folder] : [],
      ),
      liveLeftOut: expected.filter(isLeftOut).map(({ folder }) => {
        const theirs = run.facts.theirs.get(folder)
        return {
          instance: folder,
          experiment: served.get(folder) ?? null,
          ...(theirs === undefined ? {} : { newStoreServes: theirs.experiment }),
        }
      }),
      renamed: run.instances.flatMap(({ entry: { read, made } }) =>
        made.renamed && served.has(read.old.folder) && !skip.has(read.old.folder)
          ? [{ oldName: read.old.folder, newName: made.key }]
          : [],
      ),
      unread: unread.map(({ path, kind }) => ({
        path,
        kind,
        do: unreadAction(path, names),
      })),
      mapFailed,
      idle: idle.filter((folder) => !skip.has(folder)),
      doFor: (code, instance, one) =>
        leftOutAction(
          code,
          instance,
          one === undefined ? undefined : { key: one.oldKey, inArchive: one.inArchive },
          run.facts,
        ),
    }),
  }
  return {
    json: report,
    text: reportText(report),
    ...(exitCode === EXIT.ok ? {} : { exitCode }),
  }
}
