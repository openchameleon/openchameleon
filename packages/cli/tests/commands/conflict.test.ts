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

/**
 * A store where another writer's change lands between the CLI's read and its write: the first write
 * the CLI makes finds the document already replaced.
 */
function withRival(rival: () => Promise<unknown>): IStorageAdapter {
  const real = createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: h.fake.client })
  let rivalled = false
  return {
    ...real,
    async write(key, bytes, ifMatch) {
      if (!rivalled) {
        rivalled = true
        await rival()
      }
      return real.write(key, bytes, ifMatch)
    },
  }
}

const otherWriter = async (): Promise<void> => {
  const handle = await h.manage('paywall')
  await handle.createExperiment({ name: 'rival' }, arm('control'), [arm('b')], [50, 50])
}

describe('two writers (exit 2)', () => {
  it('the second to write loses with CONFLICT, for a person, and its change is not applied', async () => {
    const out = await h.runWith(
      withRival(otherWriter),
      'deactivate',
      'paywall',
      'live-one',
      '--yes',
    )
    expect(out.code).toBe(2)
    expect(out.stdout).toBe('')
    expect(out.stderr).toBe('error: another write landed first: read again and retry (CONFLICT)\n')
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('live')
    expect(await stored(h, 'paywall', 'rival')).toBeDefined()
  })

  it('and as JSON', async () => {
    const out = await h.runWith(withRival(otherWriter), 'archive', 'paywall', 'draft-one', '--json')
    expect(out.code).toBe(2)
    expect(out.json()).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'another write landed first: read again and retry',
        exitCode: 2,
      },
    })
  })

  it('re-running it afterwards succeeds', async () => {
    await h.runWith(withRival(otherWriter), 'archive', 'paywall', 'draft-one')
    const again = await h.run('archive', 'paywall', 'draft-one')
    expect(again.code).toBe(0)
  })

  it.each([
    ['create', 'paywall', 'e.json'],
    ['update', 'paywall', 'old-one', '--label', 'x'],
    ['activate', 'paywall', 'draft-one'],
    ['unarchive', 'paywall', 'gone-one'],
    ['delete', 'paywall', 'gone-one'],
    ['swap', 'paywall', 'live-one', 'old-one'],
  ])('%s loses the same way', async (...args) => {
    await h.write(
      'e.json',
      JSON.stringify({
        name: 'brand-new',
        control: { name: 'control', data: 1 },
        variations: [{ name: 'v', data: 2 }],
        splits: [50, 50],
      }),
    )
    if (args[0] === 'activate') await h.run('deactivate', 'paywall', 'live-one', '--yes')
    const out = await h.runWith(withRival(otherWriter), ...args, '--yes')
    expect(out.code).toBe(2)
    expect(out.stderr).toContain('(CONFLICT)')
  })
})
