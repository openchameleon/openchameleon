import { safe } from '../text.js'
import type { ArmMap, OldState } from './convert.js'
import type { NewState } from './history-plan.js'
import type { Check, CheckedExperiment, PayloadDifference } from './verify.js'
import { wordingFor } from './wording.js'

/** One thing an operator has to act on. */
export interface SummaryEntry {
  readonly instance: string
  /** The old `name-id`, or `null` for the instance as a whole. */
  readonly experiment: string | null
  readonly code: string
  /** What to do, with the flag to paste. */
  readonly do: string
}

/** What the report comes to. */
export interface Summary {
  /** Experiments written, or in a dry run to be written, and the instances they are in. */
  readonly written: number
  readonly instances: number
  readonly alreadyImported: number
  /** What stops the run: nothing is written while there is one. */
  readonly blocked: readonly SummaryEntry[]
  /** What the run leaves out without being asked to: each makes it exit 1. */
  readonly leftOut: readonly SummaryEntry[]
  /** Live experiments left out with `--skip`; `experiment` is `null` when it cannot be read. */
  readonly liveLeftOut: readonly {
    readonly instance: string
    readonly experiment: string | null
    /** The experiment the new store has live in its place, which goes on serving. */
    readonly newStoreServes?: string
  }[]
  /** Instances with a live experiment whose name the code has to change. */
  readonly renamed: readonly { readonly oldName: string; readonly newName: string }[]
  /** What a folder copy holds and the import did not read: each makes it exit 1 until skipped. */
  readonly unread: readonly {
    readonly path: string
    readonly kind: 'experimentFolder' | 'link'
    readonly do: string
  }[]
  /** Instances the old root index lists as live whose own index names no live experiment. */
  readonly idle?: readonly string[]
  /** Present when `--map` could not be written completely. */
  readonly mapFailed?: true
  /** Every instance with a payload that does not fit its default, live or not. */
  readonly customValidate: readonly string[]
  readonly exitCode: number
}

/** A value as one word a shell reads back unchanged. */
export const quoteFlag = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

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
  /** True when the record is the one in `archive.json`. */
  readonly inArchive: boolean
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
  /** With `--only`: how many instances of the old store the run was not asked about. */
  readonly notAsked?: number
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
  readonly check?: Check & {
    /** Old live experiments that were not compared, and why. */
    readonly notCompared: { readonly blocked: number; readonly leftOut: number }
  }
  /** Why the check after the writes could not be made; then there is no `check`. */
  readonly checkFailed?: Reason
  readonly summary: Summary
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

/** Work out what the report comes to. */
export function summaryOf(
  report: Omit<Report, 'summary'>,
  more: {
    readonly exitCode: number
    readonly needsValidate: readonly string[]
    readonly liveLeftOut: Summary['liveLeftOut']
    readonly renamed: Summary['renamed']
    readonly unread: Summary['unread']
    readonly mapFailed: boolean
    readonly idle: NonNullable<Summary['idle']>
    readonly doFor: (code: string, instance: string, record?: ReportExperiment) => string
  },
): Summary {
  const stopped = report.blockers.length > 0 || report.check?.differs === true
  const wanted: Status = report.mode === 'apply' ? 'created' : 'ready'
  let written = 0
  let instances = 0
  let alreadyImported = 0
  const leftOut: SummaryEntry[] = []
  const blocked = new Set(report.blockers.map((one) => `${one.instance}\0${one.experiment}`))
  const blockedWhole = new Set(report.blockers.map((one) => one.instance))
  const add = (instance: string, code: string, record?: ReportExperiment): void => {
    const experiment = record?.oldKey ?? null
    leftOut.push({ instance, experiment, code, do: more.doFor(code, instance, record) })
  }
  for (const instance of report.instances) {
    const here = instance.experiments.filter((one) => one.status === wanted).length
    if (!(report.mode === 'dry-run' && stopped)) {
      written += here
      if (here > 0) instances += 1
    }
    alreadyImported += instance.experiments.filter((e) => e.status === 'alreadyImported').length
    if (instance.status === 'skipped') {
      // One line for the instance: its experiments have no reason of their own.
      if (!blockedWhole.has(instance.oldName)) {
        add(instance.oldName, instance.reason?.code ?? 'UNEXPECTED')
      }
      continue
    }
    for (const one of instance.experiments) {
      const undone = one.status === 'skipped' || one.status === 'exists'
      // Live in the new store: something serves it, and a blocker already says what to do.
      const served =
        one.reason?.code === 'ANOTHER_EXPERIMENT_LIVE' && blockedWhole.has(instance.oldName)
      if (undone && !served && !blocked.has(`${instance.oldName}\0${one.oldKey}`)) {
        add(instance.oldName, one.reason?.code ?? 'UNEXPECTED', one)
      }
    }
  }
  return {
    written,
    instances,
    alreadyImported,
    blocked: report.blockers.map((one) => ({
      instance: one.instance,
      experiment: one.experiment,
      code: one.code,
      do: one.action,
    })),
    leftOut,
    liveLeftOut: more.liveLeftOut,
    ...(more.idle.length === 0 ? {} : { idle: more.idle }),
    renamed: more.renamed,
    unread: more.unread,
    ...(more.mapFailed ? { mapFailed: true as const } : {}),
    customValidate: more.needsValidate,
    exitCode: more.exitCode,
  }
}

export const MAP_FAILED = 'the map may be partly written: run the same command again'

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

const NAME_FLAG = /--(skip|custom-validate) '(?:[^']|'\\'')*'/g

/** A `do:` line made safe to print, saying so when a flag on it can then no longer be pasted. */
function advice(text: string): string {
  const changed = [...text.matchAll(NAME_FLAG)].filter(([flag]) => safe(flag) !== flag)
  const names = [...new Set(changed.map(([, name]) => `--${name}`))].join(' and ')
  return changed.length === 0
    ? safe(text)
    : `${safe(text)} (a name is printed here with a replacement: take the ${names} value from --json)`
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

const some = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`

/** The last line of the check; it says "passed" only when every old live experiment was compared. */
function verdict(check: NonNullable<Report['check']>): string {
  const total = check.experiments.reduce((sum, one) => sum + one.movedIds, 0)
  const payloads = check.experiments.reduce((sum, one) => sum + one.different.length, 0)
  const { blocked, leftOut } = check.notCompared
  const missing = [
    ...(blocked > 0 ? [`${some(blocked, 'live experiment')} not compared (blocked above)`] : []),
    ...(leftOut > 0
      ? [`${some(leftOut, 'live experiment')} not compared (left out with --skip)`]
      : []),
  ].join(', ')
  if (check.ids === 0) return 'check: FAILED, the file held no id'
  const result = `${total} assignments and ${payloads} payloads differ`
  if (check.differs) return `check: FAILED, ${result}${missing === '' ? '' : `; ${missing}`}`
  return missing === ''
    ? `check: passed, ${result}`
    : `check: ${missing}; ${check.experiments.length} compared, 0 differ`
}

function checkLines(check: NonNullable<Report['check']>): string[] {
  return [
    '',
    `check: ${check.ids} ids, ${some(check.experiments.length, 'live experiment')} compared`,
    ...check.experiments.flatMap(checkedLines),
    verdict(check),
  ]
}

const named = (one: SummaryEntry): string =>
  `${quoted(one.instance)}${one.experiment === null ? '' : ` ${quoted(one.experiment)}`}`

const WAY_FORWARD =
  'to change anything old: copy the old bucket to a folder (on a disk that keeps upper and lower case), edit the copy, and import it with --from-dir; the old store stays as it is'

function blockerLines(blockers: readonly Blocker[]): string[] {
  if (blockers.length === 0) return []
  return [
    '',
    'NOTHING CAN BE WRITTEN until each of these is dealt with:',
    ...blockers.flatMap((one) => [
      `  ${quoted(one.instance)}${one.experiment === null ? '' : ` ${quoted(one.experiment)}`}: ${safe(one.message)} (${safe(one.code)})`,
      `    do: ${advice(one.action)}`,
    ]),
    `  ${WAY_FORWARD}`,
  ]
}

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

/** The live experiments left out, apart by what their users get. */
function liveLeftOutLines(left: Summary['liveLeftOut'], heading: string): string[] {
  const line = (one: Summary['liveLeftOut'][number]): string =>
    one.experiment === null
      ? `  ${quoted(one.instance)} (which one cannot be read)`
      : `  ${quoted(one.instance)} ${quoted(one.experiment)}`
  const toDefault = left.filter((one) => one.newStoreServes === undefined)
  const toTheirs = left.filter((one) => one.newStoreServes !== undefined)
  return [
    ...(toDefault.length === 0 ? [] : ['', heading, ...toDefault.map(line)]),
    ...(toTheirs.length === 0
      ? []
      : [
          '',
          'live experiments left out with --skip, where the new store has its own live, which goes on serving:',
          ...toTheirs.map((one) => `${line(one)}: ${quoted(one.newStoreServes as string)}`),
        ]),
  ]
}

function renamedLines(renamed: Summary['renamed']): string[] {
  if (renamed.length === 0) return []
  return [
    '',
    'renamed instances with a live experiment: your code must ask for the new name',
    ...renamed.map((one) => `  ${quoted(one.oldName)} -> getInstance(${quoted(one.newName)}, ...)`),
  ]
}

function unreadLines(unread: Summary['unread']): string[] {
  if (unread.length === 0) return []
  const what = {
    experimentFolder: 'files of an experiment that neither index.json nor archive.json lists',
    link: 'a symbolic link, which is never followed',
  }
  return [
    '',
    'WARNING, not read from the folder (the run exits 1 until each is dealt with):',
    ...unread.flatMap((one) => [
      `  ${quoted(one.path)}: ${what[one.kind]}`,
      `    do: ${advice(one.do)}`,
    ]),
  ]
}

function summaryLines(report: Report): string[] {
  const { summary } = report
  const words = wordingFor(report.notAsked !== undefined)
  const stopped = report.blockers.length > 0 || report.check?.differs === true
  const label = report.mode === 'apply' ? 'written' : 'to be written'
  const written =
    summary.written === 0 && stopped
      ? `${label}: nothing`
      : `${label}: ${some(summary.written, 'experiment')} in ${some(summary.instances, 'instance')}`
  const { live, proven, leftOut } = report.proof
  const elsewhere = report.blockers.filter((one) => one.code === 'ANOTHER_EXPERIMENT_LIVE').length
  const flags = summary.customValidate.map((one) => `--custom-validate ${quoteFlag(one)}`)
  return [
    '',
    'SUMMARY',
    `${written}; already there: ${summary.alreadyImported}`,
    `live experiments: ${live} in the old store, ${proven} proven, ${live - proven - leftOut} blocked, ${leftOut} left out with --skip`,
    ...(elsewhere === 0 ? [] : [`live only in the new store: ${elsewhere}, each stopping the run`]),
    ...liveLeftOutLines(summary.liveLeftOut, words.leftOutHeading),
    ...blockerLines(report.blockers),
    ...(summary.leftOut.length === 0
      ? []
      : [
          '',
          'LEFT OUT without being asked (nothing serves them; the run exits 1 until each is dealt with):',
          ...summary.leftOut.flatMap((one) => [
            `  ${named(one)} (${safe(one.code)})`,
            `    do: ${advice(one.do)}`,
          ]),
        ]),
    ...unreadLines(summary.unread),
    ...renamedLines(summary.renamed),
    ...(summary.idle === undefined
      ? []
      : [
          '',
          "WARNING, listed as live in the old store's root index, but its own index names no live experiment, so nothing arrives live:",
          ...summary.idle.map((one) => `  ${quoted(one)}`),
        ]),
    ...(report.checkFailed === undefined
      ? []
      : [
          '',
          `the check after writing could not be made: ${safe(report.checkFailed.message)} (${safe(report.checkFailed.code)}). What the report says was written is in the store`,
        ]),
    ...(flags.length === 0
      ? []
      : [
          '',
          'payloads that do not fit their default: fix the defaults, or pass your own validate in the code and add all of these at once:',
          `  ${advice(flags.join(' '))}`,
        ]),
    ...customLines(report),
    '',
    ...(report.notAsked === undefined
      ? []
      : [`${some(report.notAsked, 'instance')} not asked for (--only)`]),
    `instances: ${describe(report.totals.instances)}`,
    `experiments: ${describe(report.totals.experiments)}`,
    ...(summary.mapFailed === undefined ? [] : [MAP_FAILED]),
    `exit: ${summary.exitCode}`,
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
    for (const experiment of instance.experiments) {
      for (const line of experimentLines(experiment)) lines.push(line)
    }
  }
  // Joined as arrays: a long report is too many lines to pass as the arguments of one call.
  return [
    ...lines,
    ...proofLines(report),
    ...(report.check === undefined ? [] : checkLines(report.check)),
    ...summaryLines(report),
  ].join('\n')
}
