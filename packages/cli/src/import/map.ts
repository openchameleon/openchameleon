/**
 * The map of old names to new: `<path>.json` and `<path>.csv`, written only when every instance has
 * its outcome, under temporary names first, and never over a file that is there.
 */
import { link, lstat, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { UsageError } from '../errors.js'
import { jsonText, safe } from '../text.js'
import type { Report, Status } from './report.js'

/** What of a report the map holds. */
type Mapped = Pick<Report, 'instances'>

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

function rowsOf(report: Mapped): MapRow[] {
  const rows: MapRow[] = []
  for (const instance of report.instances) {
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
        oldComposite: experiment.oldKey,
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
          oldComposite: arm.oldKey,
          newArm: arm.newName,
          ...NO_ASSIGNMENT,
        })
      }
    }
  }
  return rows
}

/** The map as JSON: every instance, experiment and arm, old names beside new, with the old `name-id` strings. */
function mapJson(report: Mapped): string {
  return `${jsonText({
    instances: report.instances.map((instance) => ({
      oldName: instance.oldName,
      newName: instance.newName,
      status: instance.status,
      experiments: instance.experiments.map((experiment) => ({
        oldComposite: experiment.oldKey,
        oldId: experiment.oldId,
        oldName: experiment.oldName,
        newName: experiment.newName,
        status: experiment.status,
        seed: experiment.seed,
        counts: experiment.counts,
        shares: experiment.shares,
        arms: experiment.arms.map((arm) => ({
          oldComposite: arm.oldKey,
          oldId: arm.oldId,
          oldName: arm.oldName,
          newName: arm.newName,
        })),
      })),
    })),
  })}\n`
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

/** The map as CSV: one row per instance, experiment and arm, under a header row. */
function mapCsv(report: Mapped): string {
  const lines = [COLUMNS.join(',')]
  for (const row of rowsOf(report)) {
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

/** The two map files a run will write. Neither exists until the report is whole. */
export interface ReservedMap {
  readonly json: string
  readonly csv: string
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

/**
 * Check, before anything is read or written, that `<path>.json` and `<path>.csv` can be made: the
 * folder is there and can be written to, and neither file exists, since the map never overwrites.
 */
export async function reserveMap(cwd: string, base: string): Promise<ReservedMap> {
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
  for (const path of [paths.json, paths.csv]) {
    if (await exists(path)) throw refuse(path)
  }
  const probe = `${stem}.${process.pid}.probe`
  try {
    // `wx`: a file or link already at this name is never written through.
    await writeFile(probe, '', { flag: 'wx' })
  } catch {
    throw refuse(paths.json)
  }
  await rm(probe, { force: true })
  return paths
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

/** Write each map file under a temporary name beside it, then give both their names. */
export async function writeMap(paths: ReservedMap, report: Mapped): Promise<void> {
  const files = [
    { path: paths.json, text: mapJson(report) },
    { path: paths.csv, text: mapCsv(report) },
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
      await moveInto(temporary, path)
      named.push(path)
    }
  } catch (error) {
    await Promise.all(named.map((path) => rm(path, { force: true })))
    throw error
  } finally {
    await Promise.all(made.map((temporary) => rm(temporary, { force: true })))
  }
}
