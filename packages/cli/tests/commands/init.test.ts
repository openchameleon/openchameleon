import { afterEach, describe, expect, it } from 'vitest'
import { storageFailure, type IStorageAdapter } from 'openchameleon/adapter-kit'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { seedPaywall } from '../helpers/seed.js'

let h: Harness
afterEach(() => h.cleanup())

/** The keys the CLI wrote to the mocked store, in order. */
const putKeys = (): string[] =>
  h.fake.calls
    .filter((call) => call.command === 'PutObject')
    .map((call) => call.input.Key as string)

describe('init on a store that honours conditional writes', () => {
  it('passes, writes only its probe key and leaves it there', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    await seedPaywall(h)
    const document = h.fake.stored('paywall.json')
    const seeded = putKeys().length
    const out = await h.run('init')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      [
        'ok: the store is reachable and honours conditional writes',
        '.openchameleon-init was written and stays in the store (nothing in OpenChameleon needs delete permission)',
        'no instance document was touched',
        '',
      ].join('\n'),
    )
    expect(putKeys().slice(seeded)).not.toHaveLength(0)
    expect(new Set(putKeys().slice(seeded))).toEqual(new Set(['.openchameleon-init']))
    expect(h.fake.stored('.openchameleon-init')).toBeDefined()
    expect(h.fake.stored('paywall.json')).toEqual(document)
  })

  it('--json says what it checked', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    const out = await h.run('init', '--json')
    expect(out.json()).toEqual({
      ok: true,
      probeFile: '.openchameleon-init',
      conditionalWrites: true,
    })
  })

  it('lands under the configured prefix, writing nothing outside it', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET, prefix: 'app/' } })
    expect((await h.run('init')).code).toBe(0)
    expect(new Set(putKeys())).toEqual(new Set(['app/.openchameleon-init']))
    expect(h.fake.stored('app/.openchameleon-init')).toBeDefined()
    expect(h.fake.stored('.openchameleon-init')).toBeUndefined()
  })

  it('can run twice: the probe file is reused', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    expect((await h.run('init')).code).toBe(0)
    expect((await h.run('init')).code).toBe(0)
    expect(new Set(putKeys())).toEqual(new Set(['.openchameleon-init']))
  })

  it('takes no arguments (exit 64)', async () => {
    h = await harness()
    expect((await h.run('init', 'paywall')).code).toBe(64)
  })
})

describe('init on a store that does not pass', () => {
  it('a store that ignores conditional writes exits 4 and says so, with only the probe key written', async () => {
    h = await harness({ ignoreConditions: true })
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    await seedPaywall(h)
    const seeded = putKeys().length
    const out = await h.run('init')
    expect(out.code).toBe(4)
    expect(out.stdout).toBe('')
    expect(out.stderr).toContain('the store does not honour conditional writes')
    expect(out.stderr).toContain('(CONDITIONAL_WRITES_UNSUPPORTED)')
    expect(new Set(putKeys().slice(seeded))).toEqual(new Set(['.openchameleon-init']))
  })

  it('--json carries the same error', async () => {
    h = await harness({ ignoreConditions: true })
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    const out = await h.run('init', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toMatchObject({
      error: { code: 'CONDITIONAL_WRITES_UNSUPPORTED', exitCode: 4 },
    })
  })

  it('an adapter that declares it cannot compare-and-set exits 4 before writing anything', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    const declared: IStorageAdapter = {
      capabilities: { conditionalWrites: false },
      read: () => Promise.resolve(storageFailure('notFound')),
      write: () => Promise.reject(new Error('the probe must not write')),
      list: () => Promise.resolve({ ok: true, entries: [] }),
    }
    const out = await h.runWith(declared, 'init')
    expect(out.code).toBe(4)
    expect(out.stderr).toContain('(CONDITIONAL_WRITES_UNSUPPORTED)')
  })

  it('a store whose versions do not change with the bytes exits 4 as STORAGE_FAILED, not as ignoring conditions', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    let written = false
    const repeating: IStorageAdapter = {
      capabilities: { conditionalWrites: true },
      read: () =>
        Promise.resolve(
          written
            ? { ok: true, status: 'found', bytes: new Uint8Array(), version: 'same' }
            : storageFailure('notFound'),
        ),
      write: () => {
        written = true
        return Promise.resolve({ ok: true, version: 'same' })
      },
      list: () => Promise.resolve({ ok: true, entries: [] }),
    }
    const out = await h.runWith(repeating, 'init')
    expect(out.code).toBe(4)
    expect(out.stderr).toContain('(STORAGE_FAILED)')
    expect(out.stderr).not.toContain('CONDITIONAL_WRITES_UNSUPPORTED')
    expect(out.stderr).not.toContain('does not honour conditional writes')
    expect(out.stderr).toContain('same version')
  })

  it('a store that refuses a write with the current version exits 4 as STORAGE_FAILED', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    const refusing: IStorageAdapter = {
      capabilities: { conditionalWrites: true },
      read: () =>
        Promise.resolve({ ok: true, status: 'found', bytes: new Uint8Array(), version: 'v1' }),
      write: () => Promise.resolve(storageFailure('conflict')),
      list: () => Promise.resolve({ ok: true, entries: [] }),
    }
    const out = await h.runWith(refusing, 'init', '--json')
    expect(out.code).toBe(4)
    expect(out.json()).toMatchObject({ error: { code: 'STORAGE_FAILED', exitCode: 4 } })
  })

  it.each([
    ['accessDenied', 'STORE_ACCESS_DENIED'],
    ['unreachable', 'STORE_UNREACHABLE'],
    ['failed', 'STORAGE_FAILED'],
  ] as const)('a store that answers %s exits 4 as %s', async (kind, code) => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    const broken: IStorageAdapter = {
      capabilities: { conditionalWrites: true },
      read: () => Promise.resolve(storageFailure(kind)),
      write: () => Promise.resolve(storageFailure(kind)),
      list: () => Promise.resolve(storageFailure(kind)),
    }
    const out = await h.runWith(broken, 'init')
    expect(out.code).toBe(4)
    expect(out.stderr).toContain(`(${code})`)
  })
})
