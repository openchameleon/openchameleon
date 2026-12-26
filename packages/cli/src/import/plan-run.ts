/**
 * The whole plan: every instance worked out, and checked, before the first write, with everything
 * that blocks the run.
 */
import { blockerOf } from './advice.js'
import { convertInstance } from './convert.js'
import { uniqueKey } from './keys.js'
import type { Expected } from './old-live.js'
import { notBuilt, ON_PURPOSE, plan, type Entry, type Planned, type Planning } from './plan.js'
import type { OldStore } from './read-old.js'
import type { Blocker, Report, ReportInstance } from './report.js'
import { failureOfError, NOT_ATTEMPTED, type WriteFailure } from './write.js'

export interface PlannedInstance {
  readonly entry: Entry
  readonly plan: Planned
}

export interface RunPlan {
  /** Folders that could not be read, as the report lists them. */
  readonly unreadable: readonly ReportInstance[]
  readonly instances: readonly PlannedInstance[]
  readonly blockers: readonly Blocker[]
  readonly proof: Report['proof']
  /** The store problem or defect that stopped the planning. */
  readonly failure: WriteFailure | undefined
}

export interface Run {
  readonly planning: Planning
  readonly old: OldStore
  /** Every old live experiment, counted from the old store. */
  readonly expected: readonly Expected[]
  /** Instances left out whole. */
  readonly skip: ReadonlySet<string>
  readonly isLeftOut: (one: Expected) => boolean
  readonly nowIso: string
}

/**
 * Every old live experiment, counted from the old store, is proven, left out with `--skip`, or
 * named by a blocker: one that is none of these gets a blocker of its own.
 */
function coverageOf(
  expected: readonly Expected[],
  planned: readonly { readonly entry: Entry; readonly plan: Planned }[],
  left: (one: Expected) => boolean,
  blockers: readonly Blocker[],
): { readonly proof: Report['proof']; readonly blockers: readonly Blocker[] } {
  const proven = new Set(
    planned.filter(({ plan }) => plan.proven).map(({ entry }) => entry.read.old.folder),
  )
  const named = new Set(blockers.map((one) => one.instance))
  const missed = expected.filter(
    (one) => !left(one) && !proven.has(one.folder) && !named.has(one.folder),
  )
  return {
    proof: {
      live: expected.length,
      proven: expected.filter(({ folder }) => proven.has(folder)).length,
      leftOut: expected.filter(left).length,
    },
    blockers: missed.map(({ folder }) =>
      blockerOf(folder, null, {
        code: 'LIVE_NOT_PROVEN',
        message: 'the old store serves an experiment here that the import did not prove',
      }),
    ),
  }
}

/** A folder that cannot be read; whether it had a live experiment cannot be known, so it counts as one. */
function unreadableFolders(run: Run): {
  readonly reports: ReportInstance[]
  readonly blockers: Blocker[]
} {
  const reports: ReportInstance[] = []
  const blockers: Blocker[] = []
  for (const folder of run.old.unreadable) {
    const reason = { code: folder.code, message: folder.reason }
    const leftOut = run.skip.has(folder.folder)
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
    if (!leftOut) blockers.push(blockerOf(folder.folder, null, reason))
  }
  return { reports, blockers }
}

export async function planRun(run: Run): Promise<RunPlan> {
  const { planning, old, expected, skip, isLeftOut, nowIso } = run
  const { reports, blockers } = unreadableFolders(run)
  const taken = new Set<string>()
  const instances: PlannedInstance[] = []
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
      made = notBuilt(entry, 'leftOut', ON_PURPOSE)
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
    instances.push({ entry, plan: made })
    blockers.push(...made.blockers)
  }

  // An archive that cannot be read may hold experiments: it stops the run until it is dealt with.
  for (const read of old.instances) {
    if (read.archiveProblem !== undefined && !skip.has(read.old.folder)) {
      const reason = { code: 'ARCHIVE_UNREADABLE', message: read.archiveProblem }
      blockers.push(blockerOf(read.old.folder, null, reason))
    }
  }
  const coverage = coverageOf(expected, instances, isLeftOut, blockers)
  return {
    unreadable: reports,
    instances,
    // A run that a store problem or a defect stopped proved nothing: that is not a bug to report.
    blockers: [...blockers, ...(failure === undefined ? coverage.blockers : [])],
    proof: coverage.proof,
    failure,
  }
}
