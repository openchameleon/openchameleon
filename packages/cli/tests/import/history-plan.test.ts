import { describe, expect, it } from 'vitest'
import { isoOf, planHistory } from '@/import/history-plan.js'
import type { OldExperiment } from '@/import/old-format.js'
import { T } from '../helpers/old-bucket.js'

const NOW = '2026-12-01T12:00:00.000Z'
const arm = { name: 'a', id: '1', key: 'a-1', data: {} }

function old(over: Partial<OldExperiment> = {}): OldExperiment {
  return {
    key: 'e-1',
    name: 'e',
    id: '1',
    control: arm,
    variations: [{ ...arm, name: 'b', key: 'b-1' }],
    splits: [],
    texts: {},
    served: {},
    createdAt: T.created,
    activatedAt: undefined,
    archivedAt: undefined,
    activations: [],
    archivals: [],
    inArchive: false,
    ...over,
  }
}

const changes = (plan: ReturnType<typeof planHistory>) =>
  plan.entries.map((entry) => `${entry.change}@${entry.at}`)

describe('the time format', () => {
  it('writes milliseconds as the format holds them and refuses times it cannot hold', () => {
    expect(isoOf(T.created)).toBe('2021-01-05T10:00:00.123Z')
    expect(isoOf(undefined)).toBeUndefined()
    expect(isoOf(Number.NaN)).toBeUndefined()
    expect(isoOf(-1)).toBeUndefined()
    expect(isoOf(253402300800000)).toBeUndefined()
  })
})

describe('planning the history of an imported experiment', () => {
  it('gives a never-live experiment a create entry at the old creation time and leaves it a draft', () => {
    const plan = planHistory(old(), false, NOW)
    expect(changes(plan)).toEqual(['create@2021-01-05T10:00:00.123Z'])
    expect(plan.finalState).toBe('draft')
    expect(plan.carried).toBe(1)
    expect(plan.notCarried).toEqual([])
  })

  it('carries each span it was live, and leaves it stopped', () => {
    const plan = planHistory(
      old({
        activations: [
          { start: T.activated, end: T.deactivated },
          { start: T.activatedAgain, end: T.archived },
        ],
      }),
      false,
      NOW,
    )
    expect(changes(plan)).toEqual([
      'create@2021-01-05T10:00:00.123Z',
      'activate@2021-01-06T09:30:00.000Z',
      'deactivate@2021-01-20T17:45:00.500Z',
      'activate@2021-02-02T08:00:00.000Z',
      'deactivate@2021-03-01T12:00:00.000Z',
    ])
    expect(plan.finalState).toBe('stopped')
    expect(plan.carried).toBe(5)
  })

  it('leaves a live experiment live, with its activation time and no entry of the import', () => {
    const plan = planHistory(old({ activations: [{ start: T.activated, end: null }] }), true, NOW)
    expect(changes(plan)).toEqual([
      'create@2021-01-05T10:00:00.123Z',
      'activate@2021-01-06T09:30:00.000Z',
    ])
    expect(plan.finalState).toBe('live')
    expect(plan.carried).toBe(2)
    expect(plan.entries.some((entry) => entry.atImportTime)).toBe(false)
  })

  it('makes an experiment the index names live, live, when its own times show it stopped', () => {
    const plan = planHistory(
      old({ activations: [{ start: T.activated, end: T.deactivated }] }),
      true,
      NOW,
    )
    expect(plan.finalState).toBe('live')
    expect(plan.entries.at(-1)).toEqual({ change: 'activate', at: NOW, atImportTime: true })
    expect(plan.notCarried.join(' ')).toContain('activated was not usable')
  })

  it('reads a single activation time when the old record has no map of spans', () => {
    const plan = planHistory(old({ activatedAt: T.activated }), true, NOW)
    expect(changes(plan)).toEqual([
      'create@2021-01-05T10:00:00.123Z',
      'activate@2021-01-06T09:30:00.000Z',
    ])
  })

  it('carries archive and unarchive times, and ends archived for an experiment filed in the archive', () => {
    const plan = planHistory(
      old({
        inArchive: true,
        activations: [{ start: T.activated, end: T.deactivated }],
        archivals: [
          { start: T.archived, end: T.unarchived },
          { start: T.unarchived + 1000, end: null },
        ],
      }),
      false,
      NOW,
    )
    expect(plan.entries.map((entry) => entry.change)).toEqual([
      'create',
      'activate',
      'deactivate',
      'archive',
      'unarchive',
      'archive',
    ])
    expect(plan.finalState).toBe('archived')
  })

  it('archives an archived experiment that has no archive time at the import time, and says so', () => {
    const plan = planHistory(old({ inArchive: true }), false, NOW)
    expect(changes(plan)).toEqual(['create@2021-01-05T10:00:00.123Z', `archive@${NOW}`])
    expect(plan.notCarried.join(' ')).toContain('archived was missing')
  })

  it('records the import time for a missing creation time and says so', () => {
    const plan = planHistory(old({ createdAt: undefined }), false, NOW)
    expect(changes(plan)).toEqual([`create@${NOW}`])
    expect(plan.carried).toBe(0)
    expect(plan.notCarried.join(' ')).toContain('creation time was missing')
  })

  it('leaves out a span that was never closed on an experiment that was not live', () => {
    const plan = planHistory(old({ activations: [{ start: T.activated, end: null }] }), false, NOW)
    expect(changes(plan)).toEqual(['create@2021-01-05T10:00:00.123Z'])
    expect(plan.finalState).toBe('draft')
    expect(plan.notCarried.join(' ')).toContain('had no end time')
  })

  it('leaves out a span with a time the format cannot hold', () => {
    const plan = planHistory(
      old({
        activations: [
          { start: Number.NaN, end: T.deactivated },
          { start: T.activated, end: -5 },
        ],
      }),
      false,
      NOW,
    )
    expect(plan.entries).toHaveLength(1)
    expect(plan.notCarried).toHaveLength(2)
  })

  it('leaves out a change the lifecycle would not allow at that point, instead of refusing the experiment', () => {
    // Two overlapping spans: the second activation lands while the experiment is still live.
    const plan = planHistory(
      old({
        activations: [
          { start: T.activated, end: T.archived },
          { start: T.deactivated, end: T.unarchived },
        ],
      }),
      false,
      NOW,
    )
    expect(plan.notCarried.length).toBeGreaterThan(0)
    expect(plan.notCarried.join(' ')).toMatch(
      /the change '\w+' at \S+ did not fit the order of states/,
    )
    expect(plan.finalState).toBe('stopped')
  })

  it('records the import time for an activation dated later than it, and leaves it live', () => {
    const later = Date.parse(NOW) + 86_400_000
    const plan = planHistory(old({ activations: [{ start: later, end: null }] }), true, NOW)
    expect(changes(plan)).toEqual(['create@2021-01-05T10:00:00.123Z', `activate@${NOW}`])
    expect(plan.finalState).toBe('live')
    expect(plan.notCarried.join(' ')).toMatch(
      /the change '\w+' at \S+ is later than the import time/,
    )
  })

  it('never leaves an experiment live that was not: the deactivate is later than the import', () => {
    const later = Date.parse(NOW) + 86_400_000
    const plan = planHistory(old({ activations: [{ start: T.activated, end: later }] }), false, NOW)
    expect(plan.finalState).toBe('stopped')
    expect(plan.entries.at(-1)).toEqual({ change: 'deactivate', at: NOW, atImportTime: true })
  })

  it('records the import time for a creation time later than it, and says so', () => {
    const plan = planHistory(old({ createdAt: Date.parse(NOW) + 1000 }), false, NOW)
    expect(changes(plan)).toEqual([`create@${NOW}`])
    expect(plan.notCarried.join(' ')).toContain('creation time is later than the import time')
  })

  it('does not keep an archive span that never closed on an experiment that is not archived', () => {
    const plan = planHistory(old({ archivals: [{ start: T.archived, end: null }] }), false, NOW)
    expect(plan.finalState).toBe('draft')
    expect(plan.notCarried.join(' ')).toContain('is not archived')
  })
})
