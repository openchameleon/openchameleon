import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
})
afterEach(() => h.cleanup())

describe('swap', () => {
  it('stops one experiment and makes the other live in one write, for a person', async () => {
    const before = h.fake.calls.length
    const out = await h.run(
      'swap',
      'paywall',
      'live-one',
      'old-one',
      '--yes',
      '--operator',
      'alice',
    )
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      [
        "swap 'live-one' for 'old-one' in 'paywall': done",
        '  live-one.state: "live" -> "stopped"',
        '  old-one.state: "stopped" -> "live"',
        "  it stops the live experiment and makes another live: users move to 'old-one' with no gap",
        '',
      ].join('\n'),
    )
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('stopped')
    expect((await stored(h, 'paywall', 'old-one'))?.state).toBe('live')
    const puts = h.fake.calls.slice(before).filter((call) => call.command === 'PutObject')
    expect(puts).toHaveLength(1)
  })

  it('--json prints both experiments as they are now', async () => {
    const out = await h.run('swap', 'paywall', 'live-one', 'draft-one', '--yes', '--json')
    expect(out.json()).toMatchObject({
      action: 'swap',
      from: { name: 'live-one', state: 'stopped' },
      to: { name: 'draft-one', state: 'live' },
    })
  })

  it('refuses when the first is not the live one (exit 1) and writes nothing', async () => {
    const out = await h.run('swap', 'paywall', 'old-one', 'draft-one', '--yes')
    expect(out.code).toBe(1)
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('live')
  })

  it('exit 3 for an experiment that is not there', async () => {
    expect((await h.run('swap', 'paywall', 'live-one', 'nope', '--yes')).code).toBe(3)
    expect((await h.run('swap', 'paywall', 'nope', 'old-one', '--yes')).code).toBe(3)
  })
})
