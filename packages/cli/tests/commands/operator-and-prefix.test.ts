import { afterEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, experimentFile, harness, type Harness } from '../helpers/harness.js'
import { seedPaywall, stored } from '../helpers/seed.js'

let h: Harness
afterEach(() => h.cleanup())

const lastOperator = async (name: string, prefix = ''): Promise<string | undefined> => {
  const experiment = await stored(h, 'paywall', name, prefix)
  return experiment?.history.at(-1)?.operator
}

describe('--operator is recorded on every write', () => {
  it('create, update, activate, deactivate, archive, unarchive, delete and swap', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    await h.write('a.json', experimentFile({ name: 'a-one', unit: undefined }))
    await h.write('b.json', experimentFile({ name: 'b-one', unit: undefined }))
    const as = ['--operator', 'alice', '--yes']
    expect((await h.run('create', 'paywall', 'a.json', ...as)).code).toBe(0)
    expect(await lastOperator('a-one')).toBe('alice')
    expect((await h.run('create', 'paywall', 'b.json', '--operator', 'bob')).code).toBe(0)
    expect(await lastOperator('b-one')).toBe('bob')

    await h.write(
      'fix.json',
      JSON.stringify({
        control: {
          name: 'control',
          data: { layout: 'tweaked' },
          locales: { es: { layout: 'ajustado' } },
        },
      }),
    )
    expect((await h.run('update', 'paywall', 'a-one', 'fix.json', ...as)).code).toBe(0)
    expect(await lastOperator('a-one')).toBe('alice')
    expect(
      (await h.run('update', 'paywall', 'a-one', '--label', 'L', '--operator', 'carol')).code,
    ).toBe(0)
    expect(await lastOperator('a-one')).toBe('carol')

    expect((await h.run('activate', 'paywall', 'a-one', ...as)).code).toBe(0)
    expect(await lastOperator('a-one')).toBe('alice')
    expect(
      (await h.run('swap', 'paywall', 'a-one', 'b-one', '--operator', 'dave', '--yes')).code,
    ).toBe(0)
    expect(await lastOperator('a-one')).toBe('dave')
    expect(await lastOperator('b-one')).toBe('dave')
    expect(
      (await h.run('deactivate', 'paywall', 'b-one', '--operator', 'erin', '--yes')).code,
    ).toBe(0)
    expect(await lastOperator('b-one')).toBe('erin')
    expect((await h.run('archive', 'paywall', 'b-one', '--operator', 'frank')).code).toBe(0)
    expect(await lastOperator('b-one')).toBe('frank')
    expect((await h.run('unarchive', 'paywall', 'b-one', '--operator', 'gina')).code).toBe(0)
    expect(await lastOperator('b-one')).toBe('gina')
    // delete removes the experiment and its history; the operator has nowhere to be kept, so only the write is checked.
    await h.run('archive', 'paywall', 'b-one')
    expect((await h.run('delete', 'paywall', 'b-one', '--operator', 'hank', '--yes')).code).toBe(0)
  })

  it('with no flag no operator is recorded', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    await seedPaywall(h)
    await h.run('archive', 'paywall', 'draft-one')
    expect(await lastOperator('draft-one')).toBeUndefined()
  })

  it('an operator the library refuses is exit 1 and writes nothing', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    await seedPaywall(h)
    const out = await h.run('archive', 'paywall', 'draft-one', '--operator', 'a\u0007b')
    expect(out.code).toBe(1)
    expect((await stored(h, 'paywall', 'draft-one'))?.state).toBe('draft')
  })
})

describe('writes land under the configured prefix', () => {
  it('every command writes only keys that start with the prefix', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET, prefix: 'app/' } })
    await seedPaywall(h, 'app/')
    await h.write('e.json', experimentFile({ name: 'fresh' }))
    const before = h.fake.calls.length
    const runs = [
      ['init'],
      ['create', 'paywall', 'e.json'],
      ['update', 'paywall', 'fresh', '--label', 'x'],
      ['archive', 'paywall', 'fresh'],
      ['unarchive', 'paywall', 'fresh'],
      ['activate', 'paywall', 'draft-one', '--yes'],
    ]
    // live-one is live, so activate is refused: stop it first.
    await h.run('deactivate', 'paywall', 'live-one', '--yes')
    for (const args of runs) expect((await h.run(...args)).code).toBe(0)
    const keys = h.fake.calls
      .slice(before)
      .filter((call) => call.command !== 'ListObjectsV2')
      .map((call) => call.input.Key as string)
    expect(keys.length).toBeGreaterThan(5)
    expect(keys.every((key) => key.startsWith('app/'))).toBe(true)
    expect(h.fake.stored('paywall.json')).toBeUndefined()
    expect(h.fake.stored('app/.openchameleon-init')).toBeDefined()
    expect((await stored(h, 'paywall', 'draft-one', 'app/'))?.state).toBe('live')
  })

  it('a prefix given as --prefix works the same', async () => {
    h = await harness()
    const out = await h.run('init', '--bucket', FAKE_BUCKET, '--prefix', 'team-x')
    expect(out.code).toBe(0)
    expect(h.fake.stored('team-x/.openchameleon-init')).toBeDefined()
  })
})
