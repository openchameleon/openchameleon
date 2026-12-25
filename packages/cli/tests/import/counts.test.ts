import { describe, expect, it } from 'vitest'
import { oldCounts, shares } from '@/import/counts.js'

const countsOf = (arms: number, splits: readonly unknown[]) => {
  const result = oldCounts(arms, splits)
  if (!result.ok) throw new Error(result.message)
  return result.counts
}

/** Written from the old library's loop, apart from the code under test. */
function oldLoop(position: number, arms: number, splits: readonly number[]): number {
  if (splits[0] && arms === splits.length) {
    let size = 0
    for (let i = 1; i <= arms; i += 1) {
      size += 10000 * ((splits[i - 1] as number) * 0.01)
      if (position <= size) return i - 1
    }
  } else {
    const bucket = 10000 / arms
    for (let i = 1; i <= arms; i += 1) if (position <= bucket * i) return i - 1
  }
  return -1
}

/** The arm of the new rule: half-open cumulative counts. */
function newArm(position: number, counts: readonly number[]): number {
  let end = 0
  return counts.findIndex((count) => position < (end += count))
}

/** Every position beside a bound of either rule, and both ends of the range. */
function edges(arms: number, splits: readonly number[], counts: readonly number[]): number[] {
  const marks = [0, 9999]
  let end = 0
  let percent = 0
  for (let i = 0; i < arms; i += 1) {
    end += counts[i] as number
    percent += splits[i] ?? 0
    marks.push(end, percent * 100, Math.floor((10000 / arms) * (i + 1)))
  }
  return marks
    .flatMap((mark) => [mark - 2, mark - 1, mark, mark + 1, mark + 2])
    .filter((position) => position >= 0 && position <= 9999)
}

describe('the counts that reproduce the old assignment', () => {
  it.each([
    [
      [50, 50],
      [5001, 4999],
    ],
    [
      [70, 30],
      [7001, 2999],
    ],
    [
      [100, 0],
      [10000, 0],
    ],
    [
      [0, 100],
      [5001, 4999],
    ],
    [
      [0, 50, 50],
      [3334, 3333, 3333],
    ],
    [
      [50, 50, 0],
      [5001, 4999, 0],
    ],
    [
      [50, 0, 50],
      [5001, 0, 4999],
    ],
    [
      [1, 99],
      [101, 9899],
    ],
    [
      [33, 33, 34],
      [3301, 3300, 3399],
    ],
  ])('%j gives %j', (splits, counts) => {
    expect(countsOf(splits.length, splits)).toEqual(counts)
  })

  it('splits equally when no table was stored, or one of another length', () => {
    expect(countsOf(3, [])).toEqual([3334, 3333, 3333])
    expect(countsOf(3, [50, 50])).toEqual([3334, 3333, 3333])
  })

  it('says why it split equally', () => {
    expect(oldCounts(2, [0, 100])).toMatchObject({ ok: true, equal: 'startsWithZero' })
    expect(oldCounts(2, [])).toMatchObject({ ok: true, equal: 'noTable' })
    expect(oldCounts(3, [50, 50])).toMatchObject({ ok: true, equal: 'otherLength' })
    expect(oldCounts(2, [50, 50])).toMatchObject({ ok: true, equal: undefined })
  })

  it('refuses a table that left users in no arm, naming how many positions', () => {
    const result = oldCounts(2, [50, 40])
    expect(result).toMatchObject({ ok: false })
    expect(result.ok ? '' : result.message).toContain('999 of 10,000 positions had no arm')
  })

  it.each([[[60, 60]], [[50.5, 49.5]], [['50', '50']]])('refuses %j', (splits) => {
    expect(oldCounts(2, splits)).toMatchObject({ ok: false })
  })

  it('carries percentages outside 0 to 100 that sum to 100, by the same rule', () => {
    expect(countsOf(2, [150, -50])).toEqual([10000, 0])
    expect(countsOf(3, [-10, 60, 50])).toEqual([0, 5001, 4999])
  })

  it('shows the shares the counts mean', () => {
    expect(shares([5001, 4999])).toBe('50.01/49.99')
    expect(shares([10000, 0])).toBe('100/0')
  })

  const check = (splits: readonly number[], arms: number) => {
    const counts = countsOf(arms, splits)
    expect(counts.reduce((a, b) => a + b, 0)).toBe(10000)
    for (const position of edges(arms, splits, counts)) {
      const [was, is] = [oldLoop(position, arms, splits), newArm(position, counts)]
      if (was !== is) throw new Error(`${splits.join('/')} at ${position}: ${was} became ${is}`)
    }
  }

  it('matches the old loop for every 2- and 3-arm table', () => {
    for (let a = 0; a <= 100; a += 1) {
      check([a, 100 - a], 2)
      for (let b = 0; a + b <= 100; b += 1) check([a, b, 100 - a - b], 3)
    }
  })

  it('matches the old loop for tables with percentages outside 0 to 100', () => {
    for (let a = -200; a <= 300; a += 1) {
      check([a, 100 - a], 2)
      check([a, 200, -100 - a], 3)
    }
  })

  it('matches the old loop for equal splits of 2 to 100 arms', () => {
    for (let arms = 2; arms <= 100; arms += 1) check([], arms)
  })
})
