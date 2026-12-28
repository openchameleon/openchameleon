import { randomInt } from 'node:crypto'
import type * as NodeCrypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { OpenChameleon } from '@/api/open-chameleon.js'
import { control, emptyHarness, slideshow, stored } from '../helpers/management-kit.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>()
  return { ...actual, randomInt: vi.fn(actual.randomInt) }
})

describe('how createExperiment draws a seed', () => {
  it('asks for the whole 32-bit range and stores what was drawn, one draw per experiment', async () => {
    const draw = vi.mocked(randomInt) as unknown as ReturnType<
      typeof vi.fn<(min: number, max: number) => number>
    >
    draw.mockClear()
    draw.mockReturnValueOnce(4_294_967_295).mockReturnValueOnce(2_147_483_648)
    const { adapter } = await emptyHarness()
    const admin = await OpenChameleon.manage('paywall', { storage: adapter })
    await admin.createExperiment({ name: 'a' }, control, [slideshow], [50, 50])
    await admin.createExperiment({ name: 'b' }, control, [slideshow], [50, 50])
    expect(draw.mock.calls).toEqual([
      [0, 2 ** 32],
      [0, 2 ** 32],
    ])
    const seeds = (await stored(adapter))?.experiments.map((e) => e.seed)
    expect(seeds).toEqual([4_294_967_295, 2_147_483_648])
  })
})
