import { jsonText, safe } from '../text.js'
import type { ArmMap, OldState } from './convert.js'
import type { NewState } from './history-plan.js'
import type { Check, CheckedExperiment, PayloadDifference } from './verify.js'

/** What happened to an experiment (or, for an instance, to its document). */
export type Status =
  | 'ready'
  | 'created'
  | 'alreadyImported'
  | 'nothing'
  | 'skipped'
  | 'leftOut'
  | 'exists'
  | 'failed'
  | 'notAttempted'

/** A live experiment that cannot be carried exactly: while there is one, nothing is written. */
export interface Blocker {
  /** The old instance (folder) name, which `--skip` takes. */
  readonly instance: string
  /** The old `name-id`; `null` when the instance's index could not be read at all. */
  readonly experiment: string | null
  readonly code: string
  readonly message: string
  /** What to do about it. */
  readonly action: string
}

/** A reason an item was not imported: a stable code and a sentence that never holds payload text. */
export interface Reason {
  readonly code: string
  readonly message: string
}

export interface ReportExperiment {
  /** The `name-id` string the old index filed it under. */
  readonly oldKey: string
  readonly oldId: string | null
  /** The old free-text title (kept as the new label); `null` when the record could not be read. */
  readonly oldName: string | null
  /** The new experiment name; `null` when the record could not be read. */
  readonly newName: string | null
  readonly renamed: boolean
  readonly oldState: OldState | null
  readonly newState: NewState | null
  readonly status: Status
  readonly reason?: Reason
  readonly warnings: readonly string[]
  /** What the new history could not hold of the old record. */
  readonly notCarried: readonly string[]
  /** How many history entries carry a time from the old record. */
  readonly timesCarried: number
  readonly arms: readonly ArmMap[]
  /** The seed, counts and shares carried; `null` when the experiment cannot be carried. */
  readonly seed: number | null
  readonly counts: readonly number[] | null
  readonly shares: string | null
}

export interface ReportInstance {
  /** The old folder name. */
  readonly oldName: string
  /** The new instance name; `null` for a folder that could not be read at all. */
  readonly newName: string | null
  readonly renamed: boolean
  readonly status: Status
  /** Whether the instance's document is new, or experiments are added to one the target has. */
  readonly action: 'new-document' | 'add-to-document' | null
  readonly reason?: Reason
  readonly warnings: readonly string[]
  readonly experiments: readonly ReportExperiment[]
}

export interface Report {
  readonly mode: 'dry-run' | 'apply'
  readonly source:
    | { readonly kind: 'bucket'; readonly bucket: string; readonly prefix: string }
    | { readonly kind: 'folder'; readonly path: string }
  readonly instances: readonly ReportInstance[]
  readonly blockers: readonly Blocker[]
  /** What the proof made on every run covered, counted from the old store. */
  readonly proof: {
    /** Old instances that served an experiment, or may have (unreadable ones count). */
    readonly live: number
    readonly proven: number
    readonly leftOut: number
  }
  /** Old instances whose shape is not checked (`--custom-validate`): the code must pass `validate`. */
  readonly customValidate: readonly { readonly oldName: string; readonly newName: string }[]
  /** Present with `--check-ids`. */
  readonly check?: Check
  readonly notes: readonly string[]
  readonly totals: {
    readonly instances: Readonly<Record<string, number>>
    readonly experiments: Readonly<Record<string, number>>
  }
}

function count(statuses: readonly Status[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const status of statuses) counts[status] = (counts[status] ?? 0) + 1
  return counts
}

/** The totals of a report's instances and experiments, by status. */
export function totalsOf(instances: readonly ReportInstance[]): Report['totals'] {
  return {
    instances: count(instances.map((instance) => instance.status)),
    experiments: count(instances.flatMap((instance) => instance.experiments.map((e) => e.status))),
  }
}

/** The order statuses are counted in, so a summary line reads the same whatever the order they came in. */
const ORDER: readonly Status[] = [
  'created',
  'ready',
  'alreadyImported',
  'nothing',
  'exists',
  'skipped',
  'leftOut',
  'failed',
  'notAttempted',
]

const describe = (counts: Readonly<Record<string, number>>): string => {
  const parts = ORDER.filter((status) => counts[status] !== undefined).map(
    (status) => `${counts[status]} ${status}`,
  )
  return parts.length === 0 ? 'none' : parts.join(', ')
}

/** The most characters of an old name the text report prints; the JSON report and the map hold it whole. */
const MOST_SHOWN = 120

const quoted = (text: string): string => {
  const clean = safe(text)
  return `'${clean.length > MOST_SHOWN ? `${clean.slice(0, MOST_SHOWN)}...` : clean}'`
}

function experimentLines(experiment: ReportExperiment): string[] {
  const name =
    experiment.newName === null
      ? quoted(experiment.oldKey)
      : `${quoted(experiment.oldKey)} -> ${quoted(experiment.newName)}${experiment.renamed ? ' (renamed)' : ''}`
  const states =
    experiment.oldState === null
      ? ''
      : experiment.oldState === experiment.newState
        ? ` (${experiment.oldState})`
        : ` (was ${experiment.oldState}, arrives ${experiment.newState})`
  const lines = [`  experiment ${name}${states}: ${experiment.status}`]
  if (experiment.counts !== null) {
    lines.push(
      `    carried: seed ${experiment.seed}, counts ${experiment.counts.join('/')} (${experiment.shares} %)`,
    )
  }
  if (experiment.reason !== undefined) {
    lines.push(`    reason: ${safe(experiment.reason.message)} (${safe(experiment.reason.code)})`)
  }
  for (const warning of experiment.warnings) lines.push(`    warning: ${safe(warning)}`)
  for (const note of experiment.notCarried) lines.push(`    not carried: ${safe(note)}`)
  return lines
}

const places = (differences: readonly PayloadDifference[]): string =>
  differences
    .map((one) => `arm ${safe(one.arm)} ${one.locale === null ? 'base' : safe(one.locale)}`)
    .join(', ')

function checkedLines(one: CheckedExperiment): string[] {
  const lines = [
    `  ${quoted(one.instance)} ${quoted(one.experiment)}: ${one.compared} ids compared, ${one.movedIds} in another arm, ${one.different.length} payload${one.different.length === 1 ? '' : 's'} different`,
  ]
  if (one.different.length > 0) lines.push(`    different: ${places(one.different)}`)
  if (one.known.length > 0) {
    lines.push(`    known and intended, not counted (now translated): ${places(one.known)}`)
  }
  return lines
}

function checkLines(check: Check): string[] {
  const total = check.experiments.reduce((sum, one) => sum + one.movedIds, 0)
  const payloads = check.experiments.reduce((sum, one) => sum + one.different.length, 0)
  return [
    '',
    `check: ${check.ids} ids, ${check.experiments.length} live experiment${check.experiments.length === 1 ? '' : 's'}`,
    ...check.experiments.flatMap(checkedLines),
    check.ids === 0
      ? 'check: FAILED, the file held no id'
      : `check: ${check.differs ? 'FAILED' : 'passed'}, ${total} assignments and ${payloads} payloads differ`,
  ]
}

function blockerLines(blockers: readonly Blocker[]): string[] {
  if (blockers.length === 0) return []
  return [
    '',
    'NOTHING CAN BE WRITTEN: these live experiments cannot be carried exactly',
    ...blockers.flatMap((one) => [
      `  ${quoted(one.instance)}${one.experiment === null ? '' : ` ${quoted(one.experiment)}`}: ${safe(one.message)} (${safe(one.code)})`,
      `    do: ${safe(one.action)}`,
    ]),
    `  ${WAY_FORWARD}`,
  ]
}

/** The one way forward that always works. */
export const WAY_FORWARD =
  'to change anything old: copy the old bucket to a folder (on a disk that keeps upper and lower case), edit the copy, and import it with --from-dir; the old store stays as it is'

function proofLines(report: Report): string[] {
  const { live, proven, leftOut } = report.proof
  return [
    '',
    `proof: ${live} live in the old store, ${proven} proven, ${leftOut} left out with --skip, ${live - proven - leftOut} not proven`,
    ...(proven === 0
      ? []
      : [
          '  proven means: the same arm for every text id of 1 to 256 bytes, and the same payload from every arm, base and every old locale',
        ]),
  ]
}

function customLines(report: Report): string[] {
  if (report.customValidate.length === 0) return []
  return [
    '',
    'THE CODE MUST PASS validate TO getInstance FOR THESE, or every user gets the default:',
    ...report.customValidate.map(
      (one) => `  ${quoted(one.oldName)} -> getInstance(${quoted(one.newName)}, ...)`,
    ),
  ]
}

/**
 * The report for a person. It holds names, states, counts and times; never a payload, a default or
 * a translation. Every piece of text that came from the old store goes through `safe`.
 */
export function reportText(report: Report): string {
  const lines = [
    report.mode === 'dry-run'
      ? 'import: dry run, nothing was written (add --apply to create what is ready)'
      : 'import: applied',
    report.source.kind === 'bucket'
      ? `source: bucket ${quoted(report.source.bucket)}${report.source.prefix === '' ? '' : `, prefix ${quoted(report.source.prefix)}`}`
      : `source: folder ${quoted(report.source.path)}`,
  ]
  for (const note of report.notes) lines.push(`note: ${safe(note)}`)
  for (const instance of report.instances) {
    const name =
      instance.newName === null
        ? quoted(instance.oldName)
        : `${quoted(instance.oldName)} -> ${quoted(instance.newName)}${instance.renamed ? ' (renamed)' : ''}`
    const action =
      instance.action === null
        ? ''
        : instance.action === 'new-document'
          ? ', new document'
          : ', added to the existing document'
    lines.push('', `instance ${name}: ${instance.status}${action}`)
    if (instance.reason !== undefined) {
      lines.push(`  reason: ${safe(instance.reason.message)} (${safe(instance.reason.code)})`)
    }
    for (const warning of instance.warnings) lines.push(`  warning: ${safe(warning)}`)
    for (const experiment of instance.experiments) lines.push(...experimentLines(experiment))
  }
  lines.push(
    ...proofLines(report),
    ...(report.check === undefined ? [] : checkLines(report.check)),
    ...customLines(report),
    ...blockerLines(report.blockers),
    '',
    `instances: ${describe(report.totals.instances)}`,
    `experiments: ${describe(report.totals.experiments)}`,
  )
  return lines.join('\n')
}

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

function rowsOf(report: Report): MapRow[] {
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
export function mapJson(report: Report): string {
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
export function mapCsv(report: Report): string {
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
