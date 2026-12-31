/**
 * The map of old names to new: `<path>.json` and `<path>.csv`, written only when every instance has
 * its outcome, under temporary names first. A new map never goes over a file that is there; a run
 * with `--only` adds to the map that is there.
 */
import { link, lstat, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { UsageError } from '../errors.js'
import { jsonText, safe } from '../text.js'
import { addTo, mapOf, namesIn, parseMap, type ImportMap, type MapStores } from './map-model.js'
import type { Report, Status } from './report.js'

/** One row of the map: an instance, an experiment or an arm, old names beside new ones. */
interface MapRow {
  readonly kind: 'instance' | 'experiment' | 'arm'
  readonly oldInstance: string
  readonly oldExperimentId: string
  readonly oldExperimentName: string
  readonly oldVariationId: string
  readonly oldVariationName: string
  /** The `name-id` string the old library used for the experiment or the arm. */
  readonly oldComposite: string
  readonly newInstance: string
  readonly newExperiment: string
  readonly newArm: string
  readonly status: Status
  /** Filled on experiment rows: what reproduces the old assignment. */
  readonly seed: string
  readonly counts: string
  readonly shares: string
}

const NO_ASSIGNMENT = { seed: '', counts: '', shares: '' }

const COLUMNS = [
  'kind',
  'old_instance',
  'old_experiment_id',
  'old_experiment_name',
  'old_variation_id',
  'old_variation_name',
  'old_composite',
  'new_instance',
  'new_experiment',
  'new_arm',
  'status',
  'seed',
  'counts',
  'shares',
] as const

function rowsOf(map: ImportMap): MapRow[] {
  const rows: MapRow[] = []
  for (const instance of map.instances) {
    const base = {
      oldInstance: instance.oldName,
      newInstance: instance.newName ?? '',
    }
    rows.push({
      kind: 'instance',
      ...base,
      oldExperimentId: '',
      oldExperimentName: '',
      oldVariationId: '',
      oldVariationName: '',
      oldComposite: '',
      newExperiment: '',
      newArm: '',
      status: instance.status,
      ...NO_ASSIGNMENT,
    })
    for (const experiment of instance.experiments) {
      const experimentColumns = {
        ...base,
        oldExperimentId: experiment.oldId ?? '',
        oldExperimentName: experiment.oldName ?? '',
        newExperiment: experiment.newName ?? '',
        status: experiment.status,
      }
      rows.push({
        kind: 'experiment',
        ...experimentColumns,
        oldVariationId: '',
        oldVariationName: '',
        oldComposite: experiment.oldComposite,
        newArm: '',
        seed: experiment.seed === null ? '' : String(experiment.seed),
        counts: experiment.counts?.join('/') ?? '',
        shares: experiment.shares ?? '',
      })
      for (const arm of experiment.arms) {
        rows.push({
          kind: 'arm',
          ...experimentColumns,
          oldVariationId: arm.oldId,
          oldVariationName: arm.oldName,
          oldComposite: arm.oldComposite,
          newArm: arm.newName,
          ...NO_ASSIGNMENT,
        })
      }
    }
  }
  return rows
}

/**
 * A cell as CSV: quoted, quotes doubled, a terminal-driving character replaced, and a cell that a
 * spreadsheet would read as a formula (it starts with `=`, `+`, `-` or `@`) given a leading `'`.
 * The JSON map holds the exact values.
 */
function cell(value: string): string {
  const clean = safe(value)
  const guarded = /^[=+\-@]/.test(clean) ? `'${clean}` : clean
  return `"${guarded.replaceAll('"', '""')}"`
}

const HEADER = COLUMNS.join(',')

/** The map as CSV: one row per instance, experiment and arm, under a header row. */
function mapCsv(map: ImportMap): string {
  const lines = [HEADER]
  for (const row of rowsOf(map)) {
    lines.push(
      [
        row.kind,
        row.oldInstance,
        row.oldExperimentId,
        row.oldExperimentName,
        row.oldVariationId,
        row.oldVariationName,
        row.oldComposite,
        row.newInstance,
        row.newExperiment,
        row.newArm,
        row.status,
        row.seed,
        row.counts,
        row.shares,
      ]
        .map(cell)
        .join(','),
    )
  }
  return `${lines.join('\n')}\n`
}

/** The two map files a run will write. Neither is touched until the report is whole. */
export interface ReservedMap {
  readonly json: string
  readonly csv: string
  /** True when the run adds to the map at these paths, as `--only` does. */
  readonly adds: boolean
  /** The new name under which that map says each old instance is in the new store. */
  readonly names: ReadonlyMap<string, string>
}

/** Whether anything, a link included, is at `path`. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

const notAdded = (path: string, why: string): UsageError =>
  new UsageError(`cannot add to the map file '${path}': ${why}, so pick another --map`)

/** The text of the plain file at `path`, `undefined` when nothing is there. */
async function heldText(path: string): Promise<string | undefined> {
  if (!(await exists(path))) return undefined
  try {
    if ((await lstat(path)).isFile()) return await readFile(path, 'utf8')
  } catch {
    // Refused below, like anything else that is not a file to read.
  }
  throw notAdded(path, 'it is not a file that can be read')
}

/**
 * The map at these paths, to add to; `undefined` when neither file is there. Anything but a map of
 * this command for the same target is refused, and so is one made from another old store. A run from
 * a folder may add to a map made from a bucket: a copy is how an old store is repaired.
 */
async function heldMap(
  paths: Pick<ReservedMap, 'json' | 'csv'>,
  { source, target }: MapStores,
): Promise<ImportMap | undefined> {
  const json = await heldText(paths.json)
  const csv = await heldText(paths.csv)
  if (csv !== undefined && (json === undefined || !csv.startsWith(`${HEADER}\n`))) {
    throw notAdded(paths.csv, 'it is not the CSV of a map this command wrote')
  }
  if (json === undefined) return undefined
  const map = parseMap(json)
  if (map === undefined) {
    throw notAdded(paths.json, 'it is not a map that release 0.4.0 or later of this command wrote')
  }
  const fromCopy = map.source.kind === 'bucket' && source.kind === 'folder'
  if (!fromCopy && !isDeepStrictEqual(map.source, source)) {
    throw notAdded(paths.json, 'it was made from another old store')
  }
  if (!isDeepStrictEqual(map.target, target)) {
    throw notAdded(
      paths.json,
      'it was made for another store that the documents went to (use one map for each target)',
    )
  }
  return map
}

/**
 * Check, before anything is read or written, that `<path>.json` and `<path>.csv` can be made: the
 * folder is there and can be written to, and neither file exists, since a new map never
 * overwrites. With `addsTo`, the stores of the run, the files may instead hold their map.
 */
export async function reserveMap(
  cwd: string,
  base: string,
  addsTo?: MapStores,
): Promise<ReservedMap> {
  const stem = resolve(cwd, base.replace(/\.(json|csv)$/i, ''))
  const folder = dirname(stem)
  if (!(await isFolder(folder))) {
    throw new UsageError(`the folder of the map path '${folder}' is not there or is not a folder`)
  }
  const refuse = (path: string): UsageError =>
    new UsageError(
      `cannot create the map file '${path}': it already exists or cannot be created, and the map never overwrites, so remove it or pick another --map`,
    )
  const paths = { json: `${stem}.json`, csv: `${stem}.csv` }
  let held: ImportMap | undefined
  if (addsTo === undefined) {
    for (const path of [paths.json, paths.csv]) {
      if (await exists(path)) throw refuse(path)
    }
  } else {
    held = await heldMap(paths, addsTo)
  }
  const probe = `${stem}.${process.pid}.probe`
  try {
    // `wx`: a file or link already at this name is never written through.
    await writeFile(probe, '', { flag: 'wx' })
  } catch {
    if (held === undefined) throw refuse(paths.json)
    throw new UsageError(
      `cannot add to the map file '${paths.json}': its folder cannot be written to; keep the map, make the folder writable and run again`,
    )
  }
  await rm(probe, { force: true })
  const names = held === undefined ? new Map<string, string>() : namesIn(held)
  return { ...paths, adds: addsTo !== undefined, names }
}

/**
 * Give a whole temporary file its final name, never over another file. A link does both at once;
 * where the disk has no links, the name is checked and the file renamed.
 */
async function moveInto(temporary: string, path: string): Promise<void> {
  try {
    await link(temporary, path)
  } catch (error) {
    if (await exists(path)) throw error
    await rename(temporary, path)
  }
}

/**
 * Write each map file under a temporary name beside it, then give both their names. A map added to
 * is read again here, so that what was written to it during the run is kept. Returns what is to be
 * said of the entries that were there.
 */
export async function writeMap(
  paths: Pick<ReservedMap, 'json' | 'csv' | 'adds'>,
  stores: MapStores,
  instances: Report['instances'],
): Promise<readonly string[]> {
  const run = mapOf(stores, instances)
  const held = paths.adds ? await heldMap(paths, stores) : undefined
  const { map, notes } = held === undefined ? { map: run, notes: [] } : addTo(held, run)
  const files = [
    { path: paths.json, text: `${jsonText(map)}\n` },
    { path: paths.csv, text: mapCsv(map) },
  ].map((file) => ({ ...file, temporary: `${file.path}.${process.pid}.tmp` }))
  const named: string[] = []
  // Only what this run created is removed again.
  const made: string[] = []
  try {
    for (const { temporary, text } of files) {
      const handle = await open(temporary, 'wx')
      made.push(temporary)
      try {
        await handle.writeFile(text)
      } finally {
        await handle.close()
      }
    }
    for (const { temporary, path } of files) {
      if (held === undefined) await moveInto(temporary, path)
      // A rename replaces the file whole: a reader sees the earlier map or the new one.
      else await rename(temporary, path)
      named.push(path)
    }
  } catch (error) {
    // A file that replaced an earlier one stays: removing it would lose the earlier map too.
    if (held === undefined) await Promise.all(named.map((path) => rm(path, { force: true })))
    throw error
  } finally {
    await Promise.all(made.map((temporary) => rm(temporary, { force: true })))
  }
  return notes
}
