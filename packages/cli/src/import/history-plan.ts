import type { OldExperiment, OldPeriod } from './old-format.js'

/** One change the new history will hold, in order, with the time to record for it. */
export interface PlannedEntry {
  readonly change: 'create' | 'activate' | 'deactivate' | 'archive' | 'unarchive'
  /** ISO 8601 in UTC with milliseconds. */
  readonly at: string
  /** Set when `at` is the time of the import, because the old record holds no usable one. */
  readonly atImportTime?: true
}

/** Where an imported experiment ends up: where it was. */
export type NewState = 'draft' | 'live' | 'stopped' | 'archived'

/** The history an imported experiment gets, and what could not be carried into it. */
export interface HistoryPlan {
  readonly entries: readonly PlannedEntry[]
  readonly finalState: NewState
  /** Plain-language notes on old times the new history could not hold. */
  readonly notCarried: readonly string[]
  /** How many of the entries carry a time from the old record rather than the import's own. */
  readonly carried: number
}

const LATEST_MS = 253402300799999

/** The time as the new format writes it, or `undefined` when it is not a time the format can hold. */
export function isoOf(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0 || ms > LATEST_MS) return undefined
  return new Date(Math.trunc(ms)).toISOString()
}

type Change = PlannedEntry['change']

interface Event {
  readonly change: Exclude<Change, 'create'>
  readonly ms: number
  readonly order: number
}

/** The state after a change, or `undefined` when the lifecycle does not allow it from `state`. */
function next(state: NewState, change: Change): NewState | undefined {
  switch (change) {
    case 'activate':
      return state === 'draft' || state === 'stopped' ? 'live' : undefined
    case 'deactivate':
      return state === 'live' ? 'stopped' : undefined
    case 'archive':
      return state === 'draft' || state === 'stopped' ? 'archived' : undefined
    case 'unarchive':
      return state === 'archived' ? 'stopped' : undefined
    case 'create':
      return undefined
  }
}

/**
 * Work out the history an old experiment gets. The old record keeps, per experiment, when it was
 * created, each span it was live (start and end) and each span it was archived; those become
 * `create`, `activate`/`deactivate` and `archive`/`unarchive` entries with the old times. The
 * experiment ends in the state it was in: one the index names as live ends live, whatever its own
 * times say, because the old library served it; one that was not live never ends live. A span with
 * no usable time, an open span that cannot be true, or a change the lifecycle would not allow at
 * that point is left out and named in `notCarried`.
 */
export function planHistory(old: OldExperiment, isLive: boolean, nowIso: string): HistoryPlan {
  const notCarried: string[] = []
  const note = (text: string): void => {
    notCarried.push(text)
  }

  let created = isoOf(old.createdAt)
  if (created === undefined) note('the creation time was missing, so the import time is recorded')
  else if (created > nowIso) {
    note('the creation time is later than the import time, so the import time is recorded')
    created = undefined
  }

  let carried = created === undefined ? 0 : 1
  const events: Event[] = []
  let order = 0
  const add = (change: Event['change'], ms: number): void => {
    events.push({ change, ms, order: order++ })
  }

  const liveSpans: readonly OldPeriod[] =
    old.activations.length > 0
      ? old.activations
      : old.activatedAt === undefined
        ? []
        : [{ start: old.activatedAt, end: null }]
  for (const span of liveSpans) {
    const start = isoOf(span.start)
    if (start === undefined) {
      note('a time live had no usable start time and was not carried')
      continue
    }
    if (span.end === null) {
      if (isLive) add('activate', span.start)
      else note(`the activation at ${start} had no end time and was not carried`)
      continue
    }
    const end = isoOf(span.end)
    if (end === undefined) {
      note(`the activation at ${start} had no usable end time and was not carried`)
      continue
    }
    add('activate', span.start)
    add('deactivate', span.end)
  }

  const archivedSpans = old.archivals
  for (const span of archivedSpans) {
    const start = isoOf(span.start)
    if (start === undefined) {
      note('a time archived had no usable start time and was not carried')
      continue
    }
    if (span.end === null) {
      if (old.inArchive) add('archive', span.start)
      else
        note(
          `the archiving at ${start} had no end time, yet the experiment is not archived, and was not carried`,
        )
      continue
    }
    const end = isoOf(span.end)
    if (end === undefined) {
      note(`the archiving at ${start} had no usable end time and was not carried`)
      continue
    }
    add('archive', span.start)
    add('unarchive', span.end)
  }

  events.sort((a, b) => a.ms - b.ms || a.order - b.order)

  const entries: PlannedEntry[] = [
    created === undefined
      ? { change: 'create', at: nowIso, atImportTime: true }
      : { change: 'create', at: created },
  ]
  let state: NewState = 'draft'
  for (const event of events) {
    if ((isoOf(event.ms) as string) > nowIso) {
      note(
        `the change '${event.change}' at ${isoOf(event.ms) as string} is later than the import time and was not carried`,
      )
      continue
    }
    const to = next(state, event.change)
    if (to === undefined) {
      note(
        `the change '${event.change}' at ${isoOf(event.ms) as string} did not fit the order of states and was not carried`,
      )
      continue
    }
    state = to
    entries.push({ change: event.change, at: isoOf(event.ms) as string })
    carried += 1
  }

  if (isLive && state !== 'live') {
    const at = isoOf(old.activatedAt)
    const last = (entries[entries.length - 1] as PlannedEntry).at
    if (at !== undefined && at <= nowIso && at >= last) {
      entries.push({ change: 'activate', at })
      carried += 1
    } else {
      note('the time it was activated was not usable, so the import time is recorded')
      entries.push({ change: 'activate', at: nowIso, atImportTime: true })
    }
    state = 'live'
  }
  if (!isLive && state === 'live') {
    note('it was not live, yet its times end live, so a deactivate at the import time is recorded')
    entries.push({ change: 'deactivate', at: nowIso, atImportTime: true })
    state = 'stopped'
  }
  if (old.inArchive && state !== 'archived') {
    const at = isoOf(old.archivedAt)
    if (at === undefined) {
      note('the time it was archived was missing, so the import time is recorded')
      entries.push({ change: 'archive', at: nowIso, atImportTime: true })
    } else {
      carried += 1
      entries.push({ change: 'archive', at })
    }
    state = 'archived'
  }
  return { entries, finalState: state, notCarried, carried }
}
