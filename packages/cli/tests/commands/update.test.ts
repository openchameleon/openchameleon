import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness, UNCHECKED } from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
})
afterEach(() => h.cleanup())

const fix = JSON.stringify({
  variations: [{ name: 'slideshow', data: { layout: 'carousel' } }],
})

describe('update with a file', () => {
  it('fixes a payload as a new revision, for a person (a stopped experiment needs no yes)', async () => {
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    await h.write('fix.json', fix)
    const out = await h.run('update', 'paywall', 'live-one', 'fix.json', '--operator', 'alice')
    expect(out).toMatchObject({ code: 0, stderr: UNCHECKED })
    expect(out.stdout).toBe(
      [
        "update 'live-one' in 'paywall': done",
        '  variations.slideshow: {"name":"slideshow","data":{"layout":"slideshow"},"locales":{}} -> {"name":"slideshow","data":{"layout":"carousel"},"locales":{}}',
        '',
      ].join('\n'),
    )
    expect(await stored(h, 'paywall', 'live-one')).toMatchObject({
      revision: 2,
      variations: [{ data: { layout: 'carousel' } }],
    })
  })

  it('shows a long payload losing a key named like a method every object has', async () => {
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    const text = 'x'.repeat(400)
    const slideshow = (data: object) =>
      JSON.stringify({ variations: [{ name: 'slideshow', data }] })
    await h.write('with.json', slideshow({ layout: 'a', text, toString: 'kept' }))
    await h.write('without.json', slideshow({ layout: 'a', text }))
    expect((await h.run('update', 'paywall', 'live-one', 'with.json')).code).toBe(0)
    const out = await h.run('update', 'paywall', 'live-one', 'without.json')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('toString')
  })

  it('--json prints the new revision and the change', async () => {
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    await h.write('fix.json', fix)
    const out = await h.run('update', 'paywall', 'live-one', 'fix.json', '--json')
    expect(out.json()).toMatchObject({
      action: 'update',
      experiment: { name: 'live-one', revision: 2 },
      change: { differences: [{ field: 'variations.slideshow' }], needsConfirmation: false },
    })
  })

  it('reshapes the splits of a never-live draft, showing the variations as a whole', async () => {
    await h.write(
      'reshape.json',
      JSON.stringify({
        variations: [
          { name: 'b', data: { n: 1 } },
          { name: 'c', data: { n: 2 } },
        ],
        splits: [50, 25, 25],
      }),
    )
    const out = await h.run('update', 'paywall', 'draft-one', 'reshape.json')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('  splits: [50,50] -> [50,25,25]')
    expect(out.stdout).toContain('  variations: [{"name":"b"')
    expect((await stored(h, 'paywall', 'draft-one'))?.splits).toEqual([50, 25, 25])
  })

  it('a live experiment asks for a yes, shows the diff, and writes after it', async () => {
    await h.write('fix.json', fix)
    const questions = h.terminal('y').questions
    const out = await h.run('update', 'paywall', 'live-one', 'fix.json')
    expect(out.code).toBe(0)
    expect(questions).toEqual(['Apply this change? [y/N] '])
    expect(out.stderr).toContain("update 'live-one' in 'paywall'")
    expect(out.stderr).toContain('"layout":"carousel"')
    expect((await stored(h, 'paywall', 'live-one'))?.revision).toBe(2)
  })

  it('a file that only reorders object keys is no change, with no note about one', async () => {
    const data = { layout: 'a', trial: { days: 7, price: 1 } }
    const reordered = { trial: { price: 1, days: 7 }, layout: 'a' }
    const file = (value: object) => JSON.stringify({ control: { name: 'control', data: value } })
    await h.write('one.json', file(data))
    await h.write('two.json', file(reordered))
    expect((await h.run('update', 'paywall', 'draft-one', 'one.json')).code).toBe(0)
    const puts = (): number => h.fake.calls.filter((call) => call.command === 'PutObject').length
    const before = puts()
    const out = await h.run('update', 'paywall', 'draft-one', 'two.json')
    expect(out).toMatchObject({
      code: 0,
      stdout: "update 'draft-one' in 'paywall': nothing to change\n",
      stderr: '',
    })
    expect(puts()).toBe(before)
  })

  it('a file that changes nothing says so and writes nothing', async () => {
    await h.write(
      'same.json',
      JSON.stringify({ variations: [{ name: 'slideshow', data: { layout: 'slideshow' } }] }),
    )
    const puts = (): number => h.fake.calls.filter((call) => call.command === 'PutObject').length
    const before = puts()
    const out = await h.run('update', 'paywall', 'live-one', 'same.json')
    expect(out).toMatchObject({
      code: 0,
      stdout: "update 'live-one' in 'paywall': nothing to change\n",
    })
    expect(puts()).toBe(before)
  })

  it('the library refuses a live change it does not allow (exit 1)', async () => {
    await h.write('splits.json', JSON.stringify({ splits: [40, 60] }))
    const out = await h.run('update', 'paywall', 'live-one', 'splits.json', '--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('(LIVE_CHANGE_REFUSED)')
  })

  it('exit 1 for a file with a field the update does not have, naming the field', async () => {
    await h.write(
      'unknown.json',
      JSON.stringify({ control: { name: 'control', data: { n: 9 } }, unit: 'device' }),
    )
    const out = await h.run('update', 'paywall', 'live-one', 'unknown.json', '--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain("'unit'")
    expect(out.stderr).not.toContain('the file changes nothing')
    expect((await stored(h, 'paywall', 'live-one'))?.revision).toBe(1)
  })

  it('exit 1 for a file that changes nothing', async () => {
    await h.write('empty.json', '{}')
    const out = await h.run('update', 'paywall', 'live-one', 'empty.json', '--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('the file changes nothing')
  })
})

describe('update --label', () => {
  it('changes the label alone on a live experiment with no confirmation and no new revision', async () => {
    const out = await h.run(
      'update',
      'paywall',
      'live-one',
      '--label',
      'Renamed',
      '--operator',
      'alice',
    )
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      ["update 'live-one' in 'paywall': done", '  label: "Live one" -> "Renamed"', ''].join('\n'),
    )
    expect(await stored(h, 'paywall', 'live-one')).toMatchObject({ label: 'Renamed', revision: 1 })
  })

  it('the same label says nothing to change and writes nothing', async () => {
    const puts = (): number => h.fake.calls.filter((call) => call.command === 'PutObject').length
    const before = puts()
    const out = await h.run('update', 'paywall', 'live-one', '--label', 'Live one')
    expect(out).toMatchObject({
      code: 0,
      stdout: "update 'live-one' in 'paywall': nothing to change\n",
      stderr: '',
    })
    expect(puts()).toBe(before)
    const json = await h.run('update', 'paywall', 'live-one', '--label', 'Live one', '--json')
    expect(json.json()).toMatchObject({ ok: true, change: { differences: [] } })
    expect(puts()).toBe(before)
  })

  it('--json', async () => {
    const out = await h.run('update', 'paywall', 'old-one', '--label', 'First label', '--json')
    expect(out.json()).toMatchObject({
      experiment: { name: 'old-one', label: 'First label' },
      change: { differences: [{ field: 'label', before: null, after: 'First label' }] },
    })
  })

  it('prints a label with a bidirectional control safely, in text and in JSON', async () => {
    const text = await h.run('update', 'paywall', 'old-one', '--label', 'ok\u202ex')
    expect(text.code).toBe(0)
    expect(text.stdout).toContain('"ok?x"')
    expect(text.stdout).not.toContain('\u202e')
    const json = await h.run('update', 'paywall', 'draft-one', '--label', 'ok\u202ex', '--json')
    expect(json.stdout).not.toContain('\u202e')
    expect(json.stdout).toContain('ok\\u202ex')
  })
})

describe('update usage', () => {
  it('needs a file or --label, never both (exit 64)', async () => {
    const neither = await h.run('update', 'paywall', 'live-one')
    expect(neither.code).toBe(64)
    expect(neither.stderr).toContain('nothing to change')
    await h.write('fix.json', fix)
    const both = await h.run('update', 'paywall', 'live-one', 'fix.json', '--label', 'x')
    expect(both.code).toBe(64)
    expect(both.stderr).toContain('not both')
  })

  it('exit 3 for an experiment that is not there', async () => {
    expect((await h.run('update', 'paywall', 'nope', '--label', 'x')).code).toBe(3)
  })

  it('--label belongs to update alone (exit 64)', async () => {
    const out = await h.run('activate', 'paywall', 'draft-one', '--label', 'x', '--yes')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe('error: --label is only for update (USAGE)\n')
  })
})
