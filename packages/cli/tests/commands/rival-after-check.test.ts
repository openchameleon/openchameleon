import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { createStorage } from '@/storage.js'
import { arm, seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
})
afterEach(() => h.cleanup())

/** A store where another writer's change lands just before the CLI's first write, once. */
function rivalBeforeFirstWrite(): IStorageAdapter {
  const real = createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: h.fake.client })
  let rivalled = false
  return {
    ...real,
    async write(key, bytes, ifMatch) {
      if (!rivalled) {
        rivalled = true
        const handle = await h.manage('paywall')
        await handle.createExperiment({ name: 'rival' }, arm('control'), [arm('b')], [50, 50])
      }
      return real.write(key, bytes, ifMatch)
    },
  }
}

describe('a change that lands after the answer was given', () => {
  it('is refused by the write, and the new diff is shown and asked again in a terminal', async () => {
    const terminal = h.terminal('y', 'y')
    const out = await h.runWith(rivalBeforeFirstWrite(), 'deactivate', 'paywall', 'live-one')
    expect(out.code).toBe(0)
    expect(terminal.questions).toHaveLength(2)
    expect(out.stderr).toContain(
      'the document changed while the question was open; the change now is:',
    )
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('stopped')
    expect(await stored(h, 'paywall', 'rival')).toBeDefined()
  })

  it('a no to the second question applies nothing of the CLI', async () => {
    h.terminal('y', 'n')
    const out = await h.runWith(rivalBeforeFirstWrite(), 'deactivate', 'paywall', 'live-one')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('(DECLINED)')
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('live')
  })
})
