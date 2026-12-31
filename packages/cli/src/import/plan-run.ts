/**
 * The whole plan: every instance worked out, and checked, before the first write, with everything
 * that blocks the run.
 */
import { actionOf, foundOf, type Found } from './advice.js'
import { convertInstance } from './convert.js'
import { sharedKeys, uniqueKeys, type MadeKey } from './keys.js'
import type { Expected } from './old-live.js'
import {
  notBuilt,
  ON_PURPOSE,
  plan,
  theirsIn,
  type Entry,
  type Planned,
  type PlannedInstance,
  type Planning,
} from './plan.js'
import type { OldStore, ReadInstance } from './read-old.js'
import type { Blocker, Reason, Report, ReportInstance } from './report.js'
import { isLeft, type OfferFacts, type Theirs } from './skips.js'
import { readExisting } from './target.js'
import { failureOfError, NOT_ATTEMPTED, type WriteFailure } from './write.js'

export interface RunPlan {
  /** Folders that could not be read, as the report lists them. */
  readonly unreadable: readonly ReportInstance[]
  readonly instances: readonly PlannedInstance[]
  readonly blockers: readonly Blocker[]
  /** What any `--skip` offer is made from. */
  readonly facts: OfferFacts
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
  readonly names: OfferFacts['names']
  readonly served: OfferFacts['served']
  /** The new name under which the map added to says each old instance is in the new store. */
  readonly mapped: ReadonlyMap<string, string>
}

/**
 * Why writing under `name` would put one instance into another's document, or a second document
 * beside the one the application reads: the map says so. Nothing is written while it does.
 */
function mapConflict(mapped: Run['mapped'], folder: string, name: string): Reason | undefined {
  const own = mapped.get(folder)
  if (own !== undefined && own !== name) {
    return {
      code: 'NAME_IN_MAP',
      message: `the map says this instance is in the new store as '${own}', and this run would name it '${name}': the names in the old store changed since`,
    }
  }
  const other = [...mapped].find(([old, taken]) => taken === name && old !== folder)?.[0]
  return other === undefined
    ? undefined
    : {
        code: 'NAME_IN_MAP',
        message: `the map says '${name}' is the document of the old instance '${other}', and this run would write this one into it`,
      }
}

/**
 * Every old live experiment, counted from the old store, is proven, left out with `--skip`, or
 * named by a blocker: one that is none of these gets a blocker of its own.
 */
function coverageOf(
  expected: readonly Expected[],
  planned: readonly { readonly entry: Entry; readonly plan: Planned }[],
  left: (one: Expected) => boolean,
  blockers: readonly Found[],
): { readonly proof: Report['proof']; readonly blockers: readonly Found[] } {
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
      foundOf(folder, null, {
        code: 'LIVE_NOT_PROVEN',
        message: 'the old store serves an experiment here that the import did not prove',
      }),
    ),
  }
}

/** A folder that cannot be read; whether it had a live experiment cannot be known, so it counts as one. */
function unreadableFolders(run: Run): {
  readonly reports: ReportInstance[]
  readonly blockers: Found[]
} {
  const reports: ReportInstance[] = []
  const blockers: Found[] = []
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
    if (!leftOut) blockers.push(foundOf(folder.folder, null, reason))
  }
  return { reports, blockers }
}

/**
 * The new name of every old folder. A folder that cannot be read holds its name too, so that
 * repairing it changes no other name.
 */
function namesFor({ folders }: OldStore): ReadonlyMap<string, MadeKey> {
  const made = uniqueKeys(folders)
  return new Map(folders.map((folder, i) => [folder, made[i] as MadeKey]))
}

const CHANGED: Reason = {
  code: 'OLD_STORE_CHANGED',
  message: 'the old store changed while it was read: freeze edits and run again',
}

/** The live name-id the conversion took from an index, `null` when it saw none. */
function convertedLive({ old }: ReadInstance): string | null {
  const served = [...old.experiments, ...old.unreadable].some(
    (one) => !one.inArchive && one.key === old.activeKey,
  )
  return served ? old.activeKey : null
}

/**
 * The instances whose live experiment the conversion and the proof did not read the same: the index
 * is read once for each, and the old store may have changed between. One the conversion did not read
 * at all is left to the coverage check.
 */
function changedIn(run: Run): ReadonlySet<string> {
  const proof = new Map(run.expected.map((one) => [one.folder, one.key]))
  return new Set(
    run.old.instances
      .filter((one) => (proof.get(one.old.folder) ?? null) !== convertedLive(one))
      .map((one) => one.old.folder)
      .filter((folder) => !run.skip.has(folder)),
  )
}

export async function planRun(run: Run): Promise<RunPlan> {
  const { planning, old, expected, skip, isLeftOut, nowIso } = run
  const { reports, blockers } = unreadableFolders(run)
  let failure: WriteFailure | undefined
  const made = namesFor(old)
  const sharedNames = sharedKeys([...made.values()])
  const theirs = new Map<string, Theirs>()
  // What the target serves in place of a live experiment that is left out.
  const note = async (folder: string, key: string): Promise<void> => {
    try {
      const found = await theirsIn(key, (await readExisting(planning.target, key))?.bytes)
      if (found !== undefined) theirs.set(folder, found)
    } catch (error) {
      failure ??= failureOfError(error)
    }
  }
  for (const { folder } of old.unreadable) {
    const key = made.get(folder)?.key
    if (key !== undefined) await note(folder, key)
  }
  const instances: PlannedInstance[] = []
  for (const read of old.instances) {
    // Skipped instances take their names too, so --skip changes no other name.
    const folder = read.old.folder
    const name = made.get(folder) as MadeKey
    const mayBeAnothers = sharedNames.has(name.key)
    const entry: Entry = {
      read,
      made: name,
      // A name that is not the old one can be another old name's, one that is gone included.
      shared: name.renamed || mayBeAnothers,
      mayBeAnothers,
      // What --skip leaves out gets no overlays built, so it cannot count against the limits.
      converted: convertInstance(
        read.old,
        nowIso,
        (key, inArchive) =>
          skip.has(folder) || isLeft(planning.leftOut.get(folder), key, inArchive),
      ),
    }
    let planned: Planned
    const conflict = mapConflict(run.mapped, folder, name.key)
    if (skip.has(folder)) {
      planned = notBuilt(entry, 'leftOut', ON_PURPOSE)
    } else if (conflict !== undefined) {
      // Blocked whether or not it has a live experiment: any write would go to the wrong place.
      const blocker = foundOf(folder, null, conflict)
      planned = { ...notBuilt(entry, 'skipped', conflict), blockers: [blocker] }
    } else if (failure !== undefined) {
      planned = notBuilt(entry, 'notAttempted', NOT_ATTEMPTED)
    } else {
      try {
        planned = await plan(planning, entry)
      } catch (error) {
        failure = failureOfError(error)
        planned = notBuilt(entry, 'failed', failure.reason)
      }
    }
    if (planned.theirs !== undefined) theirs.set(folder, planned.theirs)
    if (skip.has(folder) && run.served.has(folder)) await note(folder, entry.made.key)
    instances.push({ entry, plan: planned })
    blockers.push(...planned.blockers)
  }

  // An archive that cannot be read may hold experiments: it stops the run until it is dealt with.
  for (const read of old.instances) {
    if (read.archiveProblem !== undefined && !skip.has(read.old.folder)) {
      const reason = { code: 'ARCHIVE_UNREADABLE', message: read.archiveProblem }
      blockers.push(foundOf(read.old.folder, null, reason))
    }
  }
  const changed = changedIn(run)
  // What else was found about them compares two different stores.
  const settled = [
    ...blockers.filter((one) => !changed.has(one.instance)),
    ...[...changed].map((folder) => foundOf(folder, null, CHANGED)),
  ]
  const read = instances.map(({ entry, plan: one }) => ({
    entry,
    plan: changed.has(entry.read.old.folder) ? { ...one, proven: false } : one,
  }))
  const coverage = coverageOf(expected, read, isLeftOut, settled)
  const { words } = planning
  const documents = new Map(
    [...made].map(([folder, { key, renamed }]) => [
      folder,
      { name: key, shared: renamed || sharedNames.has(key) },
    ]),
  )
  const facts: OfferFacts = { names: run.names, served: run.served, theirs, documents, words }
  // A run that a store problem or a defect stopped proved nothing: that is not a bug to report.
  const found = [...settled, ...(failure === undefined ? coverage.blockers : [])]
  return {
    unreadable: reports,
    instances,
    blockers: found.map((one) => ({ ...one, action: actionOf(one.code, one.instance, facts) })),
    facts,
    proof: coverage.proof,
    failure,
  }
}
