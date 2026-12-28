import { describe, expect, it } from 'vitest'
import { ALGORITHM_VERSION, assign } from '@/core/assign.js'
import type { AssignableExperiment } from '@/core/assign.js'
import { bucketFor } from '@/core/bucket.js'
import { N_BUCKETS, countsToRanges } from '@/core/splits.js'
import { CRITICAL_001, armCounts, goodnessOfFit, independence } from '../helpers/chi-square.js'

const SEED_A = 17
const SEED_B = 2903771455

const experiment = (
  seed: number,
  counts: readonly number[],
  variations: readonly string[] = ['control', 'a', 'b'],
): AssignableExperiment => ({
  seed,
  algorithmVersion: 2,
  table: countsToRanges(variations.slice(0, counts.length), counts),
})

const HALF = experiment(SEED_A, [5000, 5000])
const IDS = 100_000
const ids = Array.from({ length: IDS }, (_, i) => `user-${i}`)

describe('assign: invariants', () => {
  it('I1: the same id, seed and table give the same result on every call', () => {
    const first = assign('user-42', HALF)
    for (let i = 0; i < 50; i += 1) expect(assign('user-42', HALF)).toEqual(first)
    // The worked example in the core README: "alice" lands in bucket 8092 under seed 17.
    expect(assign('alice', HALF)).toEqual({ kind: 'assigned', variation: 'a', bucket: 8092 })
    expect(bucketFor(SEED_A, 'alice')).toBe(8092)
    // A numeric id and its decimal string are one id.
    expect(assign(123, HALF)).toEqual(assign('123', HALF))
  })

  it('I2: assign depends only on its arguments and does not modify them', () => {
    const frozen = Object.freeze({
      ...HALF,
      table: Object.freeze(HALF.table.map((r) => Object.freeze({ ...r }))),
    })
    const before = JSON.stringify(frozen)
    const results = [assign('u', frozen), assign('u', frozen)]
    expect(results[0]).toEqual(results[1])
    expect(JSON.stringify(frozen)).toBe(before)
    // An equal experiment built separately gives the same answer: no hidden state is consulted.
    expect(assign('u', experiment(SEED_A, [5000, 5000]))).toEqual(results[0])
  })

  it('I3: the seed is the experiment’s own and decides the bucket; assign never draws one', () => {
    const buckets = new Set<number>()
    for (const id of ids.slice(0, 200)) {
      const a = assign(id, HALF)
      const b = assign(id, experiment(SEED_B, [5000, 5000]))
      if (a.kind === 'assigned' && b.kind === 'assigned') {
        expect(a.bucket).toBe(bucketFor(SEED_A, id))
        expect(b.bucket).toBe(bucketFor(SEED_B, id))
        buckets.add(a.bucket - b.bucket)
      }
    }
    expect(buckets.size).toBeGreaterThan(100)
  })

  it('I4: arm shares are uniform within a chi-square bound at 0.001 (50/50, 33/33/34, 10/90)', () => {
    const cases: [number[], string[]][] = [
      [
        [5000, 5000],
        ['control', 'a'],
      ],
      [
        [3300, 3300, 3400],
        ['control', 'a', 'b'],
      ],
      [
        [1000, 9000],
        ['control', 'a'],
      ],
    ]
    for (const [counts, arms] of cases) {
      const observed = armCounts(experiment(SEED_A, counts, arms), arms, ids)
      const statistic = goodnessOfFit(observed, counts)
      expect(statistic, `counts ${counts.join('/')}: ${observed.join(',')}`).toBeLessThan(
        CRITICAL_001[arms.length - 1] as number,
      )
    }
  })

  it('I4: integer ids spread across arms like string ids do', () => {
    const counts = [0, 0]
    for (let i = 1; i <= IDS; i += 1) {
      const r = assign(i, HALF)
      // Every integer id here is valid and the table has no gap, so any other kind is a regression.
      if (r.kind !== 'assigned') throw new Error(`id ${i} was ${r.kind}, not assigned`)
      const slot = r.variation === 'control' ? 0 : 1
      counts[slot] = (counts[slot] as number) + 1
    }
    expect(goodnessOfFit(counts, [5000, 5000])).toBeLessThan(CRITICAL_001[1] as number)
  })

  it('I5: two experiments with different seeds choose arms independently (2x2 and 3x3)', () => {
    const two = independence(
      experiment(SEED_A, [5000, 5000]),
      experiment(SEED_B, [5000, 5000]),
      ['control', 'a'],
      ids,
    )
    expect(two.statistic).toBeLessThan(CRITICAL_001[two.df] as number)
    const three = independence(
      experiment(SEED_A, [3300, 3300, 3400]),
      experiment(SEED_B, [3300, 3300, 3400]),
      ['control', 'a', 'b'],
      ids,
    )
    expect(three.statistic).toBeLessThan(CRITICAL_001[three.df] as number)
  })

  it('I6: a bucket no range holds is unassigned, never the control', () => {
    // Built directly: stored counts cannot express a gap in this version.
    const gap: AssignableExperiment = {
      seed: SEED_A,
      algorithmVersion: 2,
      table: [
        { variation: 'control', start: 0, end: 2500 },
        { variation: 'a', start: 7500, end: N_BUCKETS },
      ],
    }
    const kinds = { control: 0, a: 0, unassigned: 0 }
    for (const id of ids.slice(0, 5000)) {
      const r = assign(id, gap)
      if (r.kind === 'unassigned') {
        expect(r.bucket).toBeGreaterThanOrEqual(2500)
        expect(r.bucket).toBeLessThan(7500)
        kinds.unassigned += 1
      } else if (r.kind === 'assigned') {
        kinds[r.variation as 'control' | 'a'] += 1
      }
    }
    expect(kinds.unassigned).toBeGreaterThan(2000)
    expect(kinds.control).toBeGreaterThan(0)
    expect(kinds.a).toBeGreaterThan(0)
  })

  it('I7 is the exposure item: assign returns the arm and bucket and records nothing', () => {
    expect(Object.keys(assign('user-1', HALF)).sort()).toEqual(['bucket', 'kind', 'variation'])
  })
})

describe('assign: bad input', () => {
  it('returns the invalid kind with the reason and never throws for a bad id', () => {
    const bad: [unknown, string][] = [
      ['', 'EMPTY'],
      [null, 'NOT_A_STRING_OR_NUMBER'],
      [1.5, 'UNSAFE_NUMBER'],
      ['\ud800', 'NOT_WELL_FORMED'],
      ['x'.repeat(257), 'TOO_LONG'],
    ]
    for (const [id, reason] of bad) {
      expect(assign(id, HALF)).toEqual({ kind: 'invalid', reason })
    }
  })

  it('refuses an algorithm version other than 2', () => {
    expect(ALGORITHM_VERSION).toBe(2)
    for (const version of [0, 1, 3, 2.5, NaN]) {
      expect(() => assign('user-1', { ...HALF, algorithmVersion: version })).toThrow(RangeError)
    }
  })

  it('splits 5001/4999 to the bucket: "user-6565" (bucket 5000) is control, 50/50 is not', () => {
    const at = (counts: number[]) => assign('user-6565', experiment(SEED_A, counts))
    expect(at([5001, 4999])).toEqual({ kind: 'assigned', variation: 'control', bucket: 5000 })
    expect(at([5000, 5000])).toEqual({ kind: 'assigned', variation: 'a', bucket: 5000 })
  })

  it('places the arm boundaries exactly: bucket 4999 is control, 5000 is the second arm', () => {
    const at = (bucket: number): string => {
      for (let i = 0; i < 1_000_000; i += 1) {
        const r = assign(`probe-${i}`, HALF)
        if (r.kind === 'assigned' && r.bucket === bucket) return r.variation
      }
      throw new Error('no probe id found')
    }
    expect(at(4999)).toBe('control')
    expect(at(5000)).toBe('a')
  })
})
