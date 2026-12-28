import { mkdtemp, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { serializeDocument } from '@/core/document.js'
import { Runtime } from '@/runtime/runtime.js'
import { file } from '@/storage/file-adapter.js'
import { canLink } from '../helpers/links.js'
import { arm, doc, FakeClock } from '../helpers/runtime-kit.js'

const itWithLinks = it.skipIf(!canLink)

const folders: string[] = []
afterEach(async () => {
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true })
})

// A loaded machine can take seconds to read a change from disk. The test's own limit is above that of `WAIT`, or
// Vitest would end the test before the wait does.
const WAIT = { timeout: 10_000 }

describe('end to end on the file adapter', { timeout: 30_000 }, () => {
  it('creates, sees a change made on disk at the next refresh, and closes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
    folders.push(dir)
    await writeFile(join(dir, 'paywall.json'), serializeDocument(doc({ name: 'first' })))
    const clock = new FakeClock()
    const lines: string[] = []
    const runtime = await Runtime.start(
      {
        storage: file({ dir }),
        onExposure: () => undefined,
        logger: {
          info: (m) => lines.push(m),
          warn: (m) => lines.push(m),
          error: (m) => lines.push(m),
        },
      },
      { clock, random: () => 0.5 },
    )
    const instance = runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    expect(instance.view().experiments.map((e) => e.experiment.name)).toEqual(['first'])
    expect(runtime.getActiveInstances()).toEqual([])

    await writeFile(
      join(dir, 'paywall.json'),
      serializeDocument(
        doc({
          name: 'second',
          state: 'live',
          control: arm('control', { layout: 'classic', trialDays: 3 }),
        }),
      ),
    )
    await writeFile(join(dir, 'onboarding.json'), serializeDocument(doc({ name: 'welcome' })))
    await clock.advance(30_000)
    await vi.waitFor(() => expect(instance.view().active?.experiment.name).toBe('second'), WAIT)
    expect(instance.view().active?.arms[0]?.served.data).toEqual({
      layout: 'classic',
      trialDays: 3,
    })
    expect(runtime.getAllInstances()).toEqual(['onboarding', 'paywall'])
    expect(runtime.getActiveInstances()).toEqual(['paywall'])

    await runtime.close()
    expect(clock.pending).toBe(0)
    expect(lines).toEqual([])
  })

  it('refuses a stray file over the size cap by its own code and keeps serving the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
    folders.push(dir)
    await writeFile(join(dir, 'paywall.json'), serializeDocument(doc({ name: 'first' })))
    const clock = new FakeClock()
    const codes: string[] = []
    const record = (_m: string, fields?: { code?: string }): void => {
      if (fields?.code !== undefined) codes.push(fields.code)
    }
    const runtime = await Runtime.start(
      {
        storage: file({ dir }),
        onExposure: () => undefined,
        maxDocumentBytes: 4096,
        logger: { info: record, warn: record, error: record },
      },
      { clock, random: () => 0.5 },
    )
    const instance = runtime.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    // Past 2 GiB a full read fails outright; only a capped listing can see the folder at all.
    await writeFile(join(dir, 'stray.json'), '')
    await truncate(join(dir, 'stray.json'), 3 * 1024 ** 3)
    await writeFile(join(dir, 'onboarding.json'), serializeDocument(doc({ name: 'welcome' })))
    await clock.advance(30_000)
    await vi.waitFor(() => expect(runtime.getAllInstances()).toContain('onboarding'), WAIT)
    expect(instance.view().experiments.map((e) => e.experiment.name)).toEqual(['first'])
    expect(codes).toContain('DOCUMENT_REFUSED')
    expect(codes).not.toContain('REFRESH_FAILED')
    await runtime.close()
  })

  itWithLinks(
    'a symbolic link that appears in the folder is logged once a minute; the rest is served and each refresh reported',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
      const outside = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-outside-'))
      folders.push(dir, outside)
      await writeFile(join(outside, 'real.json'), serializeDocument(doc({ name: 'linked' })))
      await writeFile(join(dir, 'onboarding.json'), serializeDocument(doc({ name: 'welcome' })))
      const clock = new FakeClock()
      const refused: { instance?: string; check?: unknown }[] = []
      const others: string[] = []
      const record = (
        _m: string,
        fields?: { code?: string; instance?: string; check?: unknown },
      ) => {
        if (fields?.code === 'DOCUMENT_REFUSED') refused.push(fields)
        else if (fields?.code !== undefined) others.push(fields.code)
      }
      const onRefresh = vi.fn()
      const runtime = await Runtime.start(
        {
          storage: file({ dir }),
          onExposure: () => undefined,
          logger: { info: record, warn: record, error: record },
        },
        { clock, random: () => 0.5 },
      )
      runtime.on('refresh', onRefresh)
      await symlink(join(outside, 'real.json'), join(dir, 'paywall.json'))
      await clock.advance(30_000)
      await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1), WAIT)
      expect(runtime.getAllInstances()).toEqual(['onboarding'])
      expect(refused).toHaveLength(1)
      expect(refused[0]).toMatchObject({ instance: 'paywall', check: 'not-a-regular-file' })

      // The next refresh is inside the rate limit's minute: it reports, and logs nothing more.
      await clock.advance(30_000)
      await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2), WAIT)
      expect(refused).toHaveLength(1)
      expect(runtime.getAllInstances()).toEqual(['onboarding'])

      // A minute after the first line, the next refresh logs it again.
      await clock.advance(30_000)
      await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(3), WAIT)
      expect(refused).toHaveLength(2)
      expect(others).toEqual([])
      await runtime.close()
    },
  )

  itWithLinks('create rejects for a link it would never read, and names the instance', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
    folders.push(dir)
    await writeFile(join(dir, 'onboarding.json'), serializeDocument(doc({ name: 'welcome' })))
    await symlink(join(dir, 'onboarding.json'), join(dir, 'paywall.json'))
    const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    await expect(Runtime.start({ storage: file({ dir }), logger: quiet })).rejects.toMatchObject({
      code: 'INVALID_DOCUMENT',
      message: expect.stringContaining("instance 'paywall' is not a regular file") as unknown,
    })
  })

  itWithLinks(
    'treats a name that becomes a link as absent, then serves it again once a regular file is back',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
      const outside = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-outside-'))
      folders.push(dir, outside)
      await writeFile(join(dir, 'paywall.json'), serializeDocument(doc({ name: 'first' })))
      await writeFile(join(outside, 'real.json'), serializeDocument(doc({ name: 'linked' })))
      const clock = new FakeClock()
      const onRefresh = vi.fn()
      const noop = (): void => undefined
      const runtime = await Runtime.start(
        {
          storage: file({ dir }),
          onExposure: () => undefined,
          logger: { info: noop, warn: noop, error: noop },
        },
        { clock, random: () => 0.5 },
      )
      runtime.on('refresh', onRefresh)
      expect(runtime.getAllInstances()).toEqual(['paywall'])

      await unlink(join(dir, 'paywall.json'))
      await symlink(join(outside, 'real.json'), join(dir, 'paywall.json'))
      await clock.advance(30_000)
      await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1), WAIT)
      expect(runtime.getAllInstances()).toEqual([])

      await unlink(join(dir, 'paywall.json'))
      await writeFile(join(dir, 'paywall.json'), serializeDocument(doc({ name: 'again' })))
      await clock.advance(30_000)
      await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2), WAIT)
      expect(runtime.getAllInstances()).toEqual(['paywall'])
      await runtime.close()
    },
  )

  it('logs nothing for a skipped key that is not an instance document', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
    folders.push(dir)
    await writeFile(join(dir, 'paywall.json'), serializeDocument(doc({ name: 'first' })))
    const real = file({ dir })
    const storage = {
      ...real,
      list: async (prefix: string, options?: { maxBytes?: number }) => {
        const listed = await real.list(prefix, options)
        return listed.ok
          ? { ...listed, skipped: ['Notes.json', 'readme.txt', '../x.json'] }
          : listed
      },
    }
    const lines: string[] = []
    const record = (m: string): void => void lines.push(m)
    const runtime = await Runtime.start(
      {
        storage,
        onExposure: () => undefined,
        logger: { info: record, warn: record, error: record },
      },
      { clock: new FakeClock(), random: () => 0.5 },
    )
    expect(runtime.getAllInstances()).toEqual(['paywall'])
    await runtime.close()
    expect(lines).toEqual([])
  })

  it('logs nothing for a folder of regular files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
    folders.push(dir)
    await writeFile(join(dir, 'paywall.json'), serializeDocument(doc({ name: 'first' })))
    const clock = new FakeClock()
    const lines: string[] = []
    const record = (m: string): void => void lines.push(m)
    const runtime = await Runtime.start(
      {
        storage: file({ dir }),
        onExposure: () => undefined,
        logger: { info: record, warn: record, error: record },
      },
      { clock, random: () => 0.5 },
    )
    await clock.advance(30_000)
    await runtime.close()
    expect(lines).toEqual([])
  })

  it('starts up with a stray file over the size cap as INVALID_DOCUMENT, not STORE_UNREACHABLE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-runtime-'))
    folders.push(dir)
    await writeFile(join(dir, 'stray.json'), '')
    await truncate(join(dir, 'stray.json'), 3 * 1024 ** 3)
    await expect(
      Runtime.start(
        { storage: file({ dir }), onExposure: () => undefined },
        { clock: new FakeClock(), random: () => 0.5 },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_DOCUMENT' })
  })
})
