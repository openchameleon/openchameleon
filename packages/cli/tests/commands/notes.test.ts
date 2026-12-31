import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { experimentFile, FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
  await h.config({ dev: { bucket: FAKE_BUCKET } })
  await seedPaywall(h)
})
afterEach(() => h.cleanup())

const notesOf = async (name: string) => (await stored(h, 'paywall', name))?.notes

const fix = JSON.stringify({ variations: [{ name: 'b', data: { n: 2 } }] })

describe('--note on create and update', () => {
  it('create takes notes from the flags, split at the first =', async () => {
    await h.write('e.json', experimentFile())
    const out = await h.run(
      'create',
      'paywall',
      'e.json',
      '--note',
      'goal=more trials',
      '--note',
      'link=https://x/?a=b',
    )
    expect(out.code).toBe(0)
    expect(await notesOf('paywall-2026')).toEqual({ goal: 'more trials', link: 'https://x/?a=b' })
  })

  it('create takes notes from the file, and validate checks them', async () => {
    await h.write('e.json', experimentFile({ notes: { owner: 'growth' } }))
    expect((await h.run('validate', 'e.json')).code).toBe(0)
    expect((await h.run('create', 'paywall', 'e.json')).code).toBe(0)
    expect(await notesOf('paywall-2026')).toEqual({ owner: 'growth' })
    await h.write('bad.json', experimentFile({ notes: { 'Bad Key': 'x' } }))
    const bad = await h.run('validate', 'bad.json')
    expect(bad).toMatchObject({ code: 1 })
    expect(bad.stderr).toContain('INVALID_NAME')
    expect(bad.stderr).not.toContain('Bad Key')
    await h.write('text.json', experimentFile({ notes: 'x' }))
    expect((await h.run('validate', 'text.json')).stderr).toContain("'notes' must be an object")
  })

  it('refuses notes given both in the file and with --note (exit 64)', async () => {
    await h.write('e.json', experimentFile({ notes: { owner: 'growth' } }))
    const out = await h.run('create', 'paywall', 'e.json', '--note', 'goal=x')
    expect(out.code).toBe(64)
    expect(await notesOf('paywall-2026')).toBeUndefined()
  })

  it('update replaces all the notes on a live experiment, with no yes and no new revision', async () => {
    await h.run('update', 'paywall', 'live-one', '--note', 'goal=a')
    const out = await h.run('update', 'paywall', 'live-one', '--note', 'owner=b')
    expect(out.code).toBe(0)
    expect(out.stdout).toBe(
      ["update 'live-one' in 'paywall': done", '  notes: {"goal":"a"} -> {"owner":"b"}', ''].join(
        '\n',
      ),
    )
    expect(await stored(h, 'paywall', 'live-one')).toMatchObject({
      notes: { owner: 'b' },
      revision: 1,
    })
  })

  it('changes the label and the notes together', async () => {
    const out = await h.run(
      'update',
      'paywall',
      'draft-one',
      '--label',
      'L',
      '--note',
      'goal=a',
      '--json',
    )
    expect(out.json()).toMatchObject({
      experiment: { label: 'L', notes: { goal: 'a' } },
      change: { differences: [{ field: 'label' }, { field: 'notes', before: null }] },
    })
  })

  it('--clear-notes removes them, and says nothing to change when there are none', async () => {
    await h.run('update', 'paywall', 'draft-one', '--note', 'goal=a')
    const out = await h.run('update', 'paywall', 'draft-one', '--clear-notes')
    expect(out.stdout).toContain('notes: {"goal":"a"} -> null')
    expect(await notesOf('draft-one')).toBeUndefined()
    const again = await h.run('update', 'paywall', 'draft-one', '--clear-notes')
    expect(again.stdout).toContain('nothing to change')
  })

  it.each([
    ['a file with --note', ['update', 'paywall', 'draft-one', 'fix.json', '--note', 'k=v']],
    ['a file with --clear-notes', ['update', 'paywall', 'draft-one', 'fix.json', '--clear-notes']],
    [
      '--note with --clear-notes',
      ['update', 'paywall', 'draft-one', '--note', 'k=v', '--clear-notes'],
    ],
    ['a note with no =', ['update', 'paywall', 'draft-one', '--note', 'secretvalue']],
    [
      'one key twice',
      ['update', 'paywall', 'draft-one', '--note', 'k=a', '--note', 'k=secretvalue'],
    ],
    ['an empty --note', ['update', 'paywall', 'draft-one', '--note', '']],
    ['--note on another command', ['activate', 'paywall', 'draft-one', '--note', 'k=v']],
    ['--clear-notes on create', ['create', 'paywall', 'e.json', '--clear-notes']],
  ])('refuses %s as wrong usage and writes nothing', async (_, args) => {
    await h.write('fix.json', fix)
    await h.write('e.json', experimentFile())
    const before = await stored(h, 'paywall', 'draft-one')
    const out = await h.run(...args)
    expect(out.code).toBe(64)
    expect(out.stderr).not.toContain('secretvalue')
    expect(await stored(h, 'paywall', 'draft-one')).toEqual(before)
  })

  it('an empty value is refused, and the notes stay as they were', async () => {
    await h.run('update', 'paywall', 'draft-one', '--note', 'goal=a')
    const out = await h.run('update', 'paywall', 'draft-one', '--note', 'goal=')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('INVALID_NAME')
    expect(await notesOf('draft-one')).toEqual({ goal: 'a' })
  })

  it('a refused note exits 1 and its text is not shown', async () => {
    const out = await h.run('update', 'paywall', 'draft-one', '--note', '__proto__=secretvalue')
    expect(out.code).toBe(1)
    expect(out.stderr).not.toContain('secretvalue')
  })
})

describe('reading notes', () => {
  it('show prints them under the experiment, further lines indented and safe for a terminal', async () => {
    await h.run('update', 'paywall', 'live-one', '--note', 'goal=one\u202e\r\ntwo\u202e\rthree')
    const out = await h.run('show', 'paywall', 'live-one')
    expect(out.stdout).toContain(['  notes:', '    goal: one?', '      two??three'].join('\n'))
  })

  it('show --json and list --json have them', async () => {
    await h.run('update', 'paywall', 'live-one', '--note', 'goal=a')
    const show = await h.run('show', 'paywall', 'live-one', '--json')
    expect(show.json()).toMatchObject({ experiments: [{ notes: { goal: 'a' } }] })
    const list = await h.run('list', '--json')
    expect(JSON.stringify(list.json())).toContain('"notes":{"goal":"a"}')
  })
})
