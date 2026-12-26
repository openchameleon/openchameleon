/** Writing the planned documents, and saying what stopped a run. Nothing is ever overwritten. */
import { StartupError, StorageError } from 'openchameleon'
import { instanceKey, type IStorageAdapter } from 'openchameleon/adapter-kit'
import { EXIT } from '../errors.js'
import { plan, reasonOf, type Entry, type Planned, type Planning } from './plan.js'
import type { PlannedInstance } from './plan-run.js'
import type { Reason, ReportInstance, Status } from './report.js'
import { readExisting } from './target.js'
import { checkIds, type Check, type Checkable } from './verify.js'

/** How many times a write that lost to another writer is built again from the document now there. */
const MOST_ATTEMPTS = 3

export interface WriteFailure {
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

/** A store problem or a defect, as what stopped the run. */
export function failureOfError(error: unknown): WriteFailure {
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

export const NOT_ATTEMPTED: Reason = {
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
export async function checkWritten(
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

/** Write what was planned, unless something blocks the run or has already stopped it. */
export async function writeAll(
  planning: Planning,
  instances: readonly PlannedInstance[],
  how: {
    readonly apply: boolean
    readonly blocked: boolean
    readonly failure: WriteFailure | undefined
  },
): Promise<{
  readonly reports: readonly ReportInstance[]
  readonly failure: WriteFailure | undefined
  /** True when a write was attempted. */
  readonly wrote: boolean
}> {
  const reports: ReportInstance[] = []
  let { failure } = how
  let wrote = false
  for (const { entry, plan: one } of instances) {
    if (!how.apply || one.write === undefined) {
      reports.push(one.report)
    } else if (how.blocked || failure !== undefined) {
      reports.push(marked(one.report, 'notAttempted', how.blocked ? BLOCKED : NOT_ATTEMPTED))
    } else {
      const done = await write(planning, entry, one)
      failure = done.failure
      wrote = true
      reports.push(done.report)
    }
  }
  return { reports, failure, wrote }
}
