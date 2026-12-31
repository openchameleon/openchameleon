import { describe, expect, it } from 'vitest'
import { ValidationError } from '@/core/errors.js'
import {
  applyChange,
  CHANGES,
  HISTORY_CHANGES,
  replayDocument,
  replayHistory,
  STATES,
  TRANSITIONS,
} from '@/core/history.js'
import type { Change, ExperimentState, HistoryEntry } from '@/core/history.js'

const at = (n: number): string => `2026-03-${String(n).padStart(2, '0')}T10:00:00.000Z`

function entry(
  change: HistoryEntry['change'],
  day: number,
  revision: number,
  extra: { with?: string; operator?: string } = {},
): HistoryEntry {
  return { change, at: at(day), revision, ...extra }
}

const CREATE = entry('create', 1, 1)

/** A history that replays to each state, ending on the first day it can. */
const REACHING: Record<ExperimentState, HistoryEntry[]> = {
  draft: [CREATE],
  live: [CREATE, entry('activate', 2, 1)],
  stopped: [CREATE, entry('activate', 2, 1), entry('deactivate', 3, 1)],
  archived: [CREATE, entry('archive', 2, 1)],
}

function replayed(history: HistoryEntry[]) {
  const result = replayHistory(history)
  if (!result.ok) throw new Error(`did not replay: ${result.problem.path}`)
  return result.view
}

function problemAt(history: HistoryEntry[]): string {
  const result = replayHistory(history)
  if (result.ok) throw new Error('expected the history not to replay')
  return result.problem.path
}

describe('the transition table: every (state, change) pair', () => {
  // Written out by hand from the lifecycle spec, so the table in the code is checked against it.
  const EXPECTED: Record<ExperimentState, Record<Change, string>> = {
    draft: {
      activate: 'live',
      deactivate: 'INVALID_STATE',
      swap: 'live',
      update: 'draft',
      label: 'draft',
      notes: 'draft',
      archive: 'archived',
      unarchive: 'INVALID_STATE',
      delete: 'NOT_ARCHIVED',
    },
    live: {
      activate: 'INVALID_STATE',
      deactivate: 'stopped',
      swap: 'stopped',
      update: 'live',
      label: 'live',
      notes: 'live',
      archive: 'EXPERIMENT_IS_LIVE',
      unarchive: 'INVALID_STATE',
      delete: 'NOT_ARCHIVED',
    },
    stopped: {
      activate: 'live',
      deactivate: 'INVALID_STATE',
      swap: 'live',
      update: 'stopped',
      label: 'stopped',
      notes: 'stopped',
      archive: 'archived',
      unarchive: 'INVALID_STATE',
      delete: 'NOT_ARCHIVED',
    },
    archived: {
      activate: 'INVALID_STATE',
      deactivate: 'INVALID_STATE',
      swap: 'INVALID_STATE',
      update: 'INVALID_STATE',
      label: 'archived',
      notes: 'archived',
      archive: 'INVALID_STATE',
      unarchive: 'stopped',
      delete: 'gone',
    },
  }

  const pairs = STATES.flatMap((state) => CHANGES.map((change) => [state, change] as const))

  it('covers every pair exactly once', () => {
    expect(pairs).toHaveLength(36)
    expect(Object.keys(TRANSITIONS)).toEqual([...STATES])
    for (const state of STATES) expect(Object.keys(TRANSITIONS[state])).toEqual([...CHANGES])
  })

  it('a refusal says what cannot be done to an experiment in which state', () => {
    expect(() => applyChange('live', 'activate')).toThrow(
      'cannot activate an experiment that is live',
    )
    expect(() => applyChange('draft', 'delete')).toThrow(
      'cannot delete an experiment that is a draft',
    )
  })

  it.each(pairs)('applyChange from %s with %s', (state, change) => {
    const want = EXPECTED[state][change]
    if (want === 'gone' || (STATES as readonly string[]).includes(want)) {
      expect(applyChange(state, change)).toBe(want)
      return
    }
    let thrown: unknown
    try {
      applyChange(state, change)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ValidationError)
    expect((thrown as ValidationError).code).toBe(want)
  })

  it.each(pairs.filter(([, change]) => change !== 'delete'))(
    'replay agrees with the table from %s with %s',
    (state, change) => {
      const history = [...REACHING[state]]
      const last = history[history.length - 1] as HistoryEntry
      history.push(
        entry(
          change as HistoryEntry['change'],
          9,
          change === 'update' ? last.revision + 1 : last.revision,
        ),
      )
      const want = EXPECTED[state][change]
      const result = replayHistory(history)
      if ((STATES as readonly string[]).includes(want)) {
        expect(result.ok && result.view.state).toBe(want)
      } else {
        expect(result.ok).toBe(false)
      }
    },
  )
})

describe('replay: one test per entry kind', () => {
  it('there are nine kinds of entry, and every one but create is a change the table knows', () => {
    expect([...HISTORY_CHANGES]).toEqual([
      'create',
      'activate',
      'deactivate',
      'swap',
      'update',
      'label',
      'notes',
      'archive',
      'unarchive',
    ])
    for (const kind of HISTORY_CHANGES.filter((k) => k !== 'create')) {
      expect(CHANGES).toContain(kind)
    }
  })

  it('create gives a draft at revision 1', () => {
    expect(replayed([CREATE])).toMatchObject({ state: 'draft', revision: 1 })
  })

  it('activate gives live', () => {
    expect(replayed(REACHING.live).state).toBe('live')
  })

  it('deactivate gives stopped', () => {
    expect(replayed(REACHING.stopped).state).toBe('stopped')
  })

  it('update raises the revision by one and keeps the state', () => {
    const view = replayed([...REACHING.live, entry('update', 3, 2), entry('update', 4, 3)])
    expect(view).toMatchObject({ state: 'live', revision: 3 })
  })

  it('label keeps the revision and the state', () => {
    const view = replayed([CREATE, entry('update', 2, 2), entry('label', 3, 2)])
    expect(view).toMatchObject({ state: 'draft', revision: 2 })
  })

  it('archive gives archived', () => {
    expect(replayed(REACHING.archived).state).toBe('archived')
  })

  it('unarchive gives stopped', () => {
    expect(replayed([...REACHING.archived, entry('unarchive', 3, 1)]).state).toBe('stopped')
  })

  it('swap stops the experiment that was live', () => {
    expect(replayed([...REACHING.live, entry('swap', 3, 1, { with: 'b' })]).state).toBe('stopped')
  })

  it('swap makes a draft or a stopped experiment live', () => {
    expect(replayed([CREATE, entry('swap', 3, 1, { with: 'a' })]).state).toBe('live')
    expect(replayed([...REACHING.stopped, entry('swap', 4, 1, { with: 'a' })]).state).toBe('live')
  })

  it('a label on an archived experiment keeps it archived', () => {
    expect(replayed([...REACHING.archived, entry('label', 3, 1)]).state).toBe('archived')
  })
})

describe('replay: both sides of a swap, across the document', () => {
  const a = (extra: HistoryEntry[] = []) => ({
    name: 'a',
    history: [
      CREATE,
      entry('activate', 2, 1),
      entry('swap', 3, 1, { with: 'b', operator: 'sk' }),
      ...extra,
    ],
  })
  const b = (swap: HistoryEntry = entry('swap', 3, 1, { with: 'a', operator: 'sk' })) => ({
    name: 'b',
    history: [CREATE, swap],
  })

  it('stops the live experiment and starts the other, and the pair replays', () => {
    const result = replayDocument([a(), b()])
    expect(result.ok && result.views.map((view) => view.state)).toEqual(['stopped', 'live'])
  })

  it('a swap whose partner is no longer in the document replays from its own side', () => {
    const left = replayDocument([a()])
    expect(left.ok && left.views[0]).toMatchObject({
      state: 'stopped',
      revision: 1,
      deactivatedAt: entry('swap', 3, 1).at,
    })
    const right = replayDocument([b()])
    expect(right.ok && right.views[0]).toMatchObject({
      state: 'live',
      revision: 1,
      activatedAt: entry('swap', 3, 1).at,
    })
  })

  it('a swap in a document whose partner was deleted still refuses a swap that is not allowed', () => {
    const result = replayDocument([
      { name: 'b', history: [CREATE, entry('archive', 2, 1), entry('swap', 3, 1, { with: 'a' })] },
    ])
    expect(result).toMatchObject({ ok: false, index: 0, problem: { path: 'history[2].change' } })
  })

  it('a swap with itself does not replay', () => {
    const result = replayDocument([
      { name: 'a', history: [CREATE, entry('swap', 3, 1, { with: 'a' })] },
    ])
    expect(result.ok).toBe(false)
  })

  it('accepts a swap whose partner holds no matching entry (another time)', () => {
    const result = replayDocument([a(), b(entry('swap', 4, 1, { with: 'a', operator: 'sk' }))])
    expect(result.ok).toBe(true)
  })

  it('accepts a swap whose partner entry has another operator', () => {
    const result = replayDocument([a(), b(entry('swap', 3, 1, { with: 'a', operator: 'xy' }))])
    expect(result.ok).toBe(true)
  })

  it('accepts a swap whose partner entry has no operator', () => {
    const result = replayDocument([a(), b(entry('swap', 3, 1, { with: 'a' }))])
    expect(result.ok).toBe(true)
  })

  it('accepts two swaps that both go the same way at replay level', () => {
    const both = replayDocument([
      { name: 'a', history: [CREATE, entry('swap', 3, 1, { with: 'b' })] },
      { name: 'b', history: [CREATE, entry('swap', 3, 1, { with: 'a' })] },
    ])
    expect(both.ok).toBe(true)
  })

  it('accepts a swap whose partner names a third experiment', () => {
    const result = replayDocument([
      a(),
      b(entry('swap', 3, 1, { with: 'c', operator: 'sk' })),
      { name: 'c', history: [CREATE] },
    ])
    expect(result.ok).toBe(true)
  })

  it('replays two swaps at the same time with the same partner', () => {
    const history = (first: string, second: string): HistoryEntry[] => [
      CREATE,
      entry('activate', 2, 1),
      entry('swap', 3, 1, { with: first }),
      entry('swap', 3, 1, { with: second }),
    ]
    const result = replayDocument([
      { name: 'a', history: history('b', 'b') },
      {
        name: 'b',
        history: [CREATE, entry('swap', 3, 1, { with: 'a' }), entry('swap', 3, 1, { with: 'a' })],
      },
    ])
    expect(result.ok).toBe(true)
  })

  it('a history that does not replay is reported with the experiment index', () => {
    const result = replayDocument([
      { name: 'a', history: [CREATE] },
      { name: 'b', history: [] },
    ])
    expect(result).toMatchObject({ ok: false, index: 1, problem: { path: 'history' } })
  })
})

describe('replay: histories that do not replay', () => {
  it.each([
    ['an empty history', [], 'history'],
    ['a first entry that is not a create', [entry('activate', 1, 1)], 'history[0].change'],
    ['a create that is not revision 1', [entry('create', 1, 2)], 'history[0].revision'],
    ['a second create', [CREATE, entry('create', 2, 1)], 'history[1].change'],
    [
      'a revision that skips',
      [CREATE, entry('update', 2, 2), entry('update', 3, 4)],
      'history[2].revision',
    ],
    [
      'a revision that goes backwards',
      [CREATE, entry('update', 2, 2), entry('update', 3, 1)],
      'history[2].revision',
    ],
    [
      'an update that does not raise the revision',
      [CREATE, entry('update', 2, 1)],
      'history[1].revision',
    ],
    ['a label that changes the revision', [CREATE, entry('label', 2, 2)], 'history[1].revision'],
    [
      'an activate that changes the revision',
      [CREATE, entry('activate', 2, 2)],
      'history[1].revision',
    ],
    ['an activate while live', [...REACHING.live, entry('activate', 3, 1)], 'history[2].change'],
    ['a deactivate of a draft', [CREATE, entry('deactivate', 2, 1)], 'history[1].change'],
    [
      'an archive of a live experiment',
      [...REACHING.live, entry('archive', 3, 1)],
      'history[2].change',
    ],
    [
      'an update of an archived experiment',
      [...REACHING.archived, entry('update', 3, 2)],
      'history[2].change',
    ],
    [
      'an unarchive of a stopped experiment',
      [...REACHING.stopped, entry('unarchive', 4, 1)],
      'history[3].change',
    ],
    [
      'a swap of an archived experiment',
      [...REACHING.archived, entry('swap', 3, 1, { with: 'b' })],
      'history[2].change',
    ],
  ] as [string, HistoryEntry[], string][])('%s', (_name, history, path) => {
    expect(problemAt(history)).toBe(path)
  })

  it('allows two entries at the same time', () => {
    expect(replayHistory([CREATE, entry('label', 1, 1)]).ok).toBe(true)
  })

  it('never puts text from the history in a problem', () => {
    const result = replayHistory([
      CREATE,
      { ...entry('activate', 2, 1), operator: 'secret-marker' },
      entry('activate', 3, 1),
    ])
    expect(JSON.stringify(result)).not.toContain('secret-marker')
  })
})

describe('replay: times are kept as each writer gave them', () => {
  it('replays entries in the order stored even when a later entry has an earlier time', () => {
    // A second operator whose clock is a day behind deactivates after the first one activated.
    const history = [CREATE, entry('activate', 3, 1), entry('deactivate', 2, 1)]
    const view = replayed(history)
    expect(view.state).toBe('stopped')
    expect(view.updatedAt).toBe(at(2))
    expect(view.deactivatedAt).toBe(at(2))
  })
})

describe('replay: the worked example in the README', () => {
  it('create, activate, update, label and deactivate replay to stopped at revision 2', () => {
    const view = replayed([
      CREATE,
      entry('activate', 2, 1),
      entry('update', 3, 2),
      entry('label', 4, 2),
      entry('deactivate', 5, 2),
    ])
    expect(view).toEqual({
      state: 'stopped',
      revision: 2,
      createdAt: at(1),
      updatedAt: at(5),
      activatedAt: at(2),
      deactivatedAt: at(5),
      archivedAt: null,
    })
  })
})

describe('replay: one test per derived timestamp', () => {
  const history = [
    CREATE,
    entry('activate', 2, 1),
    entry('update', 3, 2),
    entry('deactivate', 4, 2),
    entry('activate', 5, 2),
    entry('deactivate', 6, 2),
    entry('archive', 7, 2),
    entry('label', 8, 2),
  ]

  it('createdAt is the create entry', () => {
    expect(replayed(history).createdAt).toBe(at(1))
  })

  it('updatedAt is the last entry of any kind', () => {
    expect(replayed(history).updatedAt).toBe(at(8))
    expect(replayed(history.slice(0, 3)).updatedAt).toBe(at(3))
  })

  it('activatedAt is the last activate, or null before the first', () => {
    expect(replayed(history).activatedAt).toBe(at(5))
    expect(replayed([CREATE]).activatedAt).toBeNull()
  })

  it('deactivatedAt is the last deactivate, or null before the first', () => {
    expect(replayed(history).deactivatedAt).toBe(at(6))
    expect(replayed(history.slice(0, 3)).deactivatedAt).toBeNull()
  })

  it('archivedAt is the archive entry while archived, and null once unarchived', () => {
    expect(replayed(history).archivedAt).toBe(at(7))
    expect(replayed([...history, entry('unarchive', 9, 2)]).archivedAt).toBeNull()
    expect(replayed([CREATE]).archivedAt).toBeNull()
  })

  it('a swap is deactivatedAt for the experiment it stops and activatedAt for the one it starts', () => {
    const stopped = replayed([...REACHING.live, entry('swap', 5, 1, { with: 'b' })])
    expect(stopped.deactivatedAt).toBe(at(5))
    expect(stopped.activatedAt).toBe(at(2))
    const started = replayed([CREATE, entry('swap', 5, 1, { with: 'a' })])
    expect(started.activatedAt).toBe(at(5))
    expect(started.deactivatedAt).toBeNull()
  })
})
