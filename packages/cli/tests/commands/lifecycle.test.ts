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

describe('activate', () => {
  it('makes a stopped experiment live after stopping the other, for a person', async () => {
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    const out = await h.run('activate', 'paywall', 'old-one', '--yes', '--operator', 'alice')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      [
        "activate 'old-one' in 'paywall': done",
        '  state: "stopped" -> "live"',
        '  it makes the experiment live: servers start assigning users to it',
        '',
      ].join('\n'),
    )
    expect((await stored(h, 'paywall', 'old-one'))?.state).toBe('live')
  })

  it('--json prints the experiment as it is now and the change that was applied', async () => {
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    const out = await h.run('activate', 'paywall', 'draft-one', '--yes', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toMatchObject({
      ok: true,
      action: 'activate',
      instance: 'paywall',
      experiment: { name: 'draft-one', state: 'live' },
      change: {
        differences: [{ field: 'state', before: 'draft', after: 'live' }],
        needsConfirmation: true,
      },
    })
  })

  it('exit 1 while another experiment is live, and nothing is written', async () => {
    const out = await h.run('activate', 'paywall', 'old-one', '--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('ANOTHER_EXPERIMENT_LIVE')
    expect((await stored(h, 'paywall', 'old-one'))?.state).toBe('stopped')
  })
})

describe('deactivate', () => {
  it('stops the live experiment, for a person and as JSON', async () => {
    const out = await h.run('deactivate', 'paywall', 'live-one', '--yes')
    expect(out.code).toBe(0)
    expect(out.stdout).toContain("deactivate 'live-one' in 'paywall': done")
    expect(out.stdout).toContain('state: "live" -> "stopped"')
    expect((await stored(h, 'paywall', 'live-one'))?.state).toBe('stopped')
    const again = await h.run('deactivate', 'paywall', 'live-one', '--yes', '--json')
    expect(again.code).toBe(1)
    expect(again.json()).toMatchObject({ error: { code: 'INVALID_STATE' } })
  })

  it('--json prints the stopped experiment', async () => {
    const out = await h.run('deactivate', 'paywall', 'live-one', '--yes', '--json')
    expect(out.json()).toMatchObject({
      action: 'deactivate',
      experiment: { name: 'live-one', state: 'stopped' },
    })
  })
})

describe('archive and unarchive', () => {
  it('archives a draft with no confirmation, for a person', async () => {
    const out = await h.run('archive', 'paywall', 'draft-one', '--operator', 'alice')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      ["archive 'draft-one' in 'paywall': done", '  state: "draft" -> "archived"', ''].join('\n'),
    )
    expect((await stored(h, 'paywall', 'draft-one'))?.state).toBe('archived')
  })

  it('archive --json', async () => {
    const out = await h.run('archive', 'paywall', 'old-one', '--json')
    expect(out.json()).toMatchObject({
      action: 'archive',
      experiment: { name: 'old-one', state: 'archived' },
      change: { needsConfirmation: false },
    })
  })

  it('archive refuses a live experiment (exit 1)', async () => {
    const out = await h.run('archive', 'paywall', 'live-one', '--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('(EXPERIMENT_IS_LIVE)')
  })

  it('unarchives to stopped, for a person', async () => {
    const out = await h.run('unarchive', 'paywall', 'gone-one', '--operator', 'alice')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      ["unarchive 'gone-one' in 'paywall': done", '  state: "archived" -> "stopped"', ''].join(
        '\n',
      ),
    )
    expect((await stored(h, 'paywall', 'gone-one'))?.state).toBe('stopped')
  })

  it('unarchive --json', async () => {
    const out = await h.run('unarchive', 'paywall', 'gone-one', '--json')
    expect(out.json()).toMatchObject({
      action: 'unarchive',
      experiment: { name: 'gone-one', state: 'stopped' },
    })
  })
})

describe('delete', () => {
  it('removes an archived experiment from the document, for a person', async () => {
    const out = await h.run('delete', 'paywall', 'gone-one', '--yes')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      [
        "delete 'gone-one' in 'paywall': done",
        '  experiment: {"name":"gone-one","state":"archived","revision":1,"historyEntries":2} -> null',
        '  it deletes the experiment and its history from the document; this cannot be undone',
        '',
      ].join('\n'),
    )
    expect(await stored(h, 'paywall', 'gone-one')).toBeUndefined()
    expect(await stored(h, 'paywall', 'live-one')).toBeDefined()
  })

  it('--json prints the experiment as it was', async () => {
    const out = await h.run('delete', 'paywall', 'gone-one', '--yes', '--json')
    expect(out.json()).toMatchObject({ action: 'delete', experiment: { name: 'gone-one' } })
  })

  it('refuses an experiment that is not archived (exit 1)', async () => {
    const out = await h.run('delete', 'paywall', 'old-one', '--yes')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('(NOT_ARCHIVED)')
  })
})

describe('what every lifecycle command says when it cannot find its target', () => {
  it.each(['activate', 'deactivate', 'archive', 'unarchive', 'delete'])(
    '%s of an experiment that is not there exits 3',
    async (verb) => {
      const out = await h.run(verb, 'paywall', 'nope', '--yes')
      expect(out.code).toBe(3)
      expect(out.stderr).toBe(
        "error: the instance 'paywall' has no experiment named 'nope' (it has 'old-one', 'draft-one', 'live-one', 'gone-one') (NOT_FOUND)\n",
      )
    },
  )

  it('a missing instance exits 3 too, and lists no names', async () => {
    const out = await h.run('activate', 'nothing-here', 'x', '--yes')
    expect(out.code).toBe(3)
    expect(out.stderr).toBe(
      "error: the instance 'nothing-here' has no experiment named 'x': run openchameleon list (NOT_FOUND)\n",
    )
  })

  it('wrong argument counts exit 64', async () => {
    expect((await h.run('activate', 'paywall')).code).toBe(64)
    expect((await h.run('swap', 'paywall', 'a')).code).toBe(64)
  })
})
