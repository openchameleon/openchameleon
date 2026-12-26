import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  FAKE_BUCKET,
  experimentFile,
  harness,
  type Harness,
  UNCHECKED,
} from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await h.write('e.json', experimentFile())
})
afterEach(() => h.cleanup())

describe('create', () => {
  it('writes a draft from the file, for a person', async () => {
    const out = await h.run('create', 'paywall', 'e.json', '--operator', 'alice')
    expect(out).toMatchObject({ code: 0, stderr: UNCHECKED })
    expect(out.stdout).toBe(
      [
        "create 'paywall-2026' in 'paywall': done",
        '  experiment: null -> {"name":"paywall-2026","state":"draft","splits":[50,50],"arms":["control","slideshow"]}',
        '',
      ].join('\n'),
    )
    const made = await stored(h, 'paywall', 'paywall-2026')
    expect(made).toMatchObject({
      state: 'draft',
      label: 'Paywall test, 2026',
      unit: 'user',
      splits: [50, 50],
      control: { data: { layout: 'classic' }, locales: { es: { layout: 'clásico' } } },
    })
  })

  it('--json prints the experiment as stored and needs no yes', async () => {
    const out = await h.run('create', 'paywall', 'e.json', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toMatchObject({
      ok: true,
      action: 'create',
      instance: 'paywall',
      experiment: { name: 'paywall-2026', state: 'draft', revision: 1 },
      change: { needsConfirmation: false },
    })
  })

  it('takes continueFrom from the file, and the library refuses arms that differ from it', async () => {
    await seedPaywall(h)
    await h.write(
      'next.json',
      experimentFile({
        name: 'live-next',
        control: { name: 'control', data: { n: 1 } },
        variations: [{ name: 'other-arm', data: { n: 1 } }],
        splits: undefined,
        continueFrom: 'old-one',
      }),
    )
    const refused = await h.run('create', 'paywall', 'next.json')
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('(CONTINUE_FROM_MISMATCH)')
    await h.write(
      'same.json',
      experimentFile({
        name: 'live-next',
        control: { name: 'control', data: { n: 1 } },
        variations: [{ name: 'b', data: { n: 1 } }],
        splits: undefined,
        continueFrom: 'old-one',
      }),
    )
    expect((await h.run('create', 'paywall', 'same.json')).code).toBe(0)
    expect((await stored(h, 'paywall', 'live-next'))?.continueFrom).toBe('old-one')
  })

  it('refuses splits in a file that has continueFrom, saying to leave them out', async () => {
    await seedPaywall(h)
    await h.write(
      'next.json',
      experimentFile({
        name: 'live-next',
        control: { name: 'control', data: { n: 1 } },
        variations: [{ name: 'b', data: { n: 1 } }],
        splits: [50, 50],
        continueFrom: 'old-one',
      }),
    )
    const refused = await h.run('create', 'paywall', 'next.json')
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('(CONTINUE_FROM_MISMATCH)')
    expect(refused.stderr).toContain('leave the splits out')
  })

  it('continueFrom_refuses_a_unit_mismatch: the library refuses a continuation that buckets another unit', async () => {
    await seedPaywall(h)
    await h.write(
      'next.json',
      experimentFile({
        name: 'live-next',
        control: { name: 'control', data: { n: 1 } },
        variations: [{ name: 'b', data: { n: 1 } }],
        unit: 'session',
        splits: undefined,
        continueFrom: 'old-one',
      }),
    )
    const refused = await h.run('create', 'paywall', 'next.json')
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('(CONTINUE_FROM_MISMATCH)')
    expect(refused.stderr).toContain('"session"')
    expect(refused.stderr).toContain('"user"')
  })

  it('refuses a name that exists (exit 1) and a bad split table (exit 1), writing nothing', async () => {
    expect((await h.run('create', 'paywall', 'e.json')).code).toBe(0)
    const again = await h.run('create', 'paywall', 'e.json')
    expect(again.code).toBe(1)
    expect(again.stderr).toContain('(EXPERIMENT_EXISTS)')
    await h.write('bad.json', experimentFile({ name: 'other', splits: [50, 40] }))
    const bad = await h.run('create', 'paywall', 'bad.json', '--json')
    expect(bad.code).toBe(1)
    expect(bad.json()).toMatchObject({ error: { code: 'INVALID_SPLIT_TABLE' } })
    expect(await stored(h, 'paywall', 'other')).toBeUndefined()
  })

  it('exit 1 for a file that is not an experiment, exit 64 for one that cannot be read', async () => {
    await h.write('junk.json', '{"nope": 1}')
    expect((await h.run('create', 'paywall', 'junk.json')).code).toBe(1)
    expect((await h.run('create', 'paywall', 'absent.json')).code).toBe(64)
  })

  it('exit 1 for an instance name that breaks the grammar, before anything is written', async () => {
    const out = await h.run('create', 'Bad Name', 'e.json')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('(INVALID_NAME)')
    expect(h.fake.calls.filter((call) => call.command === 'PutObject')).toEqual([])
  })
})
