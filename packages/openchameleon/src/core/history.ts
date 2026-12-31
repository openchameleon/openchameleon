import { ValidationError } from './errors.js'
import type { ValidationErrorCode } from './errors.js'

/** The nine kinds of history entry. */
export const HISTORY_CHANGES = [
  'create',
  'activate',
  'deactivate',
  'swap',
  'update',
  'label',
  'notes',
  'archive',
  'unarchive',
] as const

export type HistoryChange = (typeof HISTORY_CHANGES)[number]

/** One recorded change. Replaying the entries gives the experiment's state and revision. */
export interface HistoryEntry {
  readonly change: HistoryChange
  /** ISO 8601 in UTC with milliseconds: `2026-03-01T10:00:00.000Z`. */
  readonly at: string
  /** The revision the change produced or applied to: a positive safe integer. */
  readonly revision: number
  /** The other experiment of a `swap`; present only on a `swap`. */
  readonly with?: string
  readonly operator?: string
}

/** Where an experiment is in its life. Never stored: it comes from replaying the history. */
export const STATES = ['draft', 'live', 'stopped', 'archived'] as const

export type ExperimentState = (typeof STATES)[number]

/** Every change an experiment can go through after it exists; `create` has no state to start from. */
export const CHANGES = [
  'activate',
  'deactivate',
  'swap',
  'update',
  'label',
  'notes',
  'archive',
  'unarchive',
  'delete',
] as const

export type Change = (typeof CHANGES)[number]

/** What a change does from a state: moves to the next one (`gone` for a delete) or is refused. */
export type Transition =
  { readonly next: ExperimentState | 'gone' } | { readonly refuse: ValidationErrorCode }

const to = (next: ExperimentState | 'gone'): Transition => ({ next })
const refuse = (code: ValidationErrorCode): Transition => ({ refuse: code })

/**
 * The one table of (state, change) to next state or refusal. Replay and the change functions both
 * read it, so they cannot disagree. `swap` is read from the experiment's own side: the live one
 * stops, a draft or stopped one goes live. Document-level refusals (another experiment live,
 * locales that do not line up, a missing name) are checked by the callers, not here.
 */
export const TRANSITIONS: Readonly<Record<ExperimentState, Readonly<Record<Change, Transition>>>> =
  Object.freeze({
    draft: {
      activate: to('live'),
      deactivate: refuse('INVALID_STATE'),
      swap: to('live'),
      update: to('draft'),
      label: to('draft'),
      notes: to('draft'),
      archive: to('archived'),
      unarchive: refuse('INVALID_STATE'),
      delete: refuse('NOT_ARCHIVED'),
    },
    live: {
      activate: refuse('INVALID_STATE'),
      deactivate: to('stopped'),
      swap: to('stopped'),
      update: to('live'),
      label: to('live'),
      notes: to('live'),
      archive: refuse('EXPERIMENT_IS_LIVE'),
      unarchive: refuse('INVALID_STATE'),
      delete: refuse('NOT_ARCHIVED'),
    },
    stopped: {
      activate: to('live'),
      deactivate: refuse('INVALID_STATE'),
      swap: to('live'),
      update: to('stopped'),
      label: to('stopped'),
      notes: to('stopped'),
      archive: to('archived'),
      unarchive: refuse('INVALID_STATE'),
      delete: refuse('NOT_ARCHIVED'),
    },
    archived: {
      activate: refuse('INVALID_STATE'),
      deactivate: refuse('INVALID_STATE'),
      swap: refuse('INVALID_STATE'),
      update: refuse('INVALID_STATE'),
      label: to('archived'),
      notes: to('archived'),
      archive: refuse('INVALID_STATE'),
      unarchive: to('stopped'),
      delete: to('gone'),
    },
  })

/** The state after a change, or `gone` for a delete. Throws the refusal's `ValidationError`. */
export function applyChange(state: ExperimentState, change: Change): ExperimentState | 'gone' {
  const transition = TRANSITIONS[state][change]
  if ('refuse' in transition) {
    throw new ValidationError(
      transition.refuse,
      `cannot ${change} an experiment that is ${state === 'draft' ? 'a draft' : state}`,
    )
  }
  return transition.next
}

/** What replaying one experiment's history gives. All times are the entries' own. */
export interface ExperimentView {
  readonly state: ExperimentState
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly activatedAt: string | null
  readonly deactivatedAt: string | null
  /** Set only while the experiment is archived. */
  readonly archivedAt: string | null
}

/** Where a history stopped replaying: a path inside the history and the rule it broke. */
export interface HistoryProblem {
  readonly path: string
  readonly message: string
}

export type ReplayResult =
  | {
      readonly ok: true
      readonly view: ExperimentView
      /** The state after each entry, in order. */
      readonly states: readonly ExperimentState[]
    }
  | { readonly ok: false; readonly problem: HistoryProblem }

function bad(path: string, message: string): ReplayResult {
  return { ok: false, problem: { path, message } }
}

/**
 * Replay one experiment's history. The first entry must be a `create` at revision 1; every other
 * entry must be a change the table allows from the state so far, with the revision that follows (an
 * `update` adds one, nothing else changes it). Entries replay in the order stored; their times are
 * recorded as each writer gave them, so a writer whose clock is behind the last entry is not refused.
 * Never throws; a problem names the entry (`history[2].change`) and holds no text from the history.
 */
export function replayHistory(history: readonly HistoryEntry[]): ReplayResult {
  const first = history[0]
  if (first === undefined) return bad('history', 'a history needs at least a create entry')
  if (first.change !== 'create') {
    return bad('history[0].change', 'the first entry must be a create')
  }
  if (first.revision !== 1) return bad('history[0].revision', 'a create must be revision 1')
  let state: ExperimentState = 'draft'
  let revision = 1
  let updatedAt = first.at
  let activatedAt: string | null = null
  let deactivatedAt: string | null = null
  let archivedAt: string | null = null
  const states: ExperimentState[] = [state]
  for (let i = 1; i < history.length; i += 1) {
    const entry = history[i] as HistoryEntry
    const path = `history[${i}]`
    if (entry.change === 'create') return bad(`${path}.change`, 'only the first entry is a create')
    const transition: Transition = TRANSITIONS[state][entry.change]
    if (!('next' in transition) || transition.next === 'gone') {
      return bad(
        `${path}.change`,
        `the change '${entry.change}' does not follow the state '${state}'`,
      )
    }
    const expected = entry.change === 'update' ? revision + 1 : revision
    if (entry.revision !== expected) {
      return bad(
        `${path}.revision`,
        `must be ${expected === revision ? 'the current revision' : 'one more than the one before'}`,
      )
    }
    revision = expected
    state = transition.next
    updatedAt = entry.at
    if (entry.change === 'activate' || (entry.change === 'swap' && state === 'live')) {
      activatedAt = entry.at
    }
    if (entry.change === 'deactivate' || (entry.change === 'swap' && state === 'stopped')) {
      deactivatedAt = entry.at
    }
    if (state !== 'archived') archivedAt = null
    else if (entry.change === 'archive') archivedAt = entry.at
    states.push(state)
  }
  return {
    ok: true,
    view: {
      state,
      revision,
      createdAt: first.at,
      updatedAt,
      activatedAt,
      deactivatedAt,
      archivedAt,
    },
    states,
  }
}

/** One experiment's name and history: all `replayDocument` needs. */
export interface NamedHistory {
  readonly name: string
  readonly history: readonly HistoryEntry[]
}

export type DocumentReplay =
  | { readonly ok: true; readonly views: readonly ExperimentView[] }
  | {
      readonly ok: false
      /** The index of the experiment whose history does not replay. */
      readonly index: number
      readonly problem: HistoryProblem
    }

/**
 * Replay every experiment from its own history; a `swap` entry replays from its own side through
 * the transition table. A swap that names its own experiment is refused. Nothing is checked against
 * the partner: a swap is written to both experiments in one document, but the partner may since
 * have been deleted or its name reused, so the entries are not required to pair up on a read.
 */
export function replayDocument(experiments: readonly NamedHistory[]): DocumentReplay {
  const views: ExperimentView[] = []
  for (let index = 0; index < experiments.length; index += 1) {
    const { name, history } = experiments[index] as NamedHistory
    const replay = replayHistory(history)
    if (!replay.ok) return { ok: false, index, problem: replay.problem }
    for (let i = 0; i < history.length; i += 1) {
      const entry = history[i] as HistoryEntry
      if (entry.change === 'swap' && entry.with === name) {
        return {
          ok: false,
          index,
          problem: { path: `history[${i}].with`, message: 'a swap must name another experiment' },
        }
      }
    }
    views.push(replay.view)
  }
  return { ok: true, views }
}
