import { describe, expect, it } from 'vitest'
import { SharedReads } from '@/runtime/shared-reads.js'

/** Reads a test finishes by hand, in the order they were started. */
function byHand() {
  const started: { key: string; resolve: (value: string) => void; reject: (e: Error) => void }[] =
    []
  const reads = new SharedReads<string>(
    (key) => new Promise((resolve, reject) => started.push({ key, resolve, reject })),
  )
  return { started, reads }
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const anything = (): boolean => true
const only = (wanted: string) => (value: string) => value === wanted

describe('SharedReads', () => {
  it('callers that wait together for what the running read brings share that one read', async () => {
    const { started, reads } = byHand()
    const all = [reads.get('a', anything), reads.get('a', only('new')), reads.get('a', only('new'))]
    expect(started).toHaveLength(1)
    started[0]?.resolve('new')
    expect(await Promise.all(all)).toEqual(['new', 'new', 'new'])
    expect(started).toHaveLength(1)
  })

  it('a caller that the running read does not satisfy gets one that began after it asked, and all of those share it', async () => {
    const { started, reads } = byHand()
    const first = reads.get('a', only('old'))
    const late = [
      reads.get('a', only('new')),
      reads.get('a', only('new')),
      reads.get('a', () => false),
    ]
    started[0]?.resolve('old')
    expect(await first).toBe('old')
    await settle()
    expect(started).toHaveLength(2)
    started[1]?.resolve('new')
    expect(await Promise.all(late)).toEqual(['new', 'new', 'new'])
    expect(started).toHaveLength(2)
  })

  it('a caller that comes while the second read runs does not get that one either, unless it will do', async () => {
    const { started, reads } = byHand()
    const first = reads.get('a', anything)
    const second = reads.get('a', () => false)
    started[0]?.resolve('1')
    await first
    await settle()
    const third = reads.get('a', () => false)
    started[1]?.resolve('2')
    expect(await second).toBe('2')
    await settle()
    expect(started).toHaveLength(3)
    started[2]?.resolve('3')
    expect(await third).toBe('3')
  })

  it('a read that fails fails for the caller that started it, and the ones waiting get a read of their own', async () => {
    const { started, reads } = byHand()
    const first = reads.get('a', anything)
    const second = reads.get('a', anything)
    started[0]?.reject(new Error('down'))
    await expect(first).rejects.toThrow('down')
    await settle()
    started[1]?.resolve('up')
    expect(await second).toBe('up')
  })

  it('reads of different keys run side by side, and a finished read is not kept', async () => {
    const { started, reads } = byHand()
    const a = reads.get('a', anything)
    const b = reads.get('b', anything)
    expect(started.map(({ key }) => key)).toEqual(['a', 'b'])
    started[1]?.resolve('b1')
    started[0]?.resolve('a1')
    expect(await Promise.all([a, b])).toEqual(['a1', 'b1'])
    const again = reads.get('a', anything)
    expect(started).toHaveLength(3)
    started[2]?.resolve('a2')
    expect(await again).toBe('a2')
  })
})
