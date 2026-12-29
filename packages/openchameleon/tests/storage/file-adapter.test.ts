import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import type * as RealFs from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  symlink,
  readdir,
  truncate,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import type * as RealFsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeKey } from '@/storage/adapter-kit.js'
import { file } from '@/storage/file-adapter.js'
import { conformanceChecks, probeStaleWrite } from '@/testing/index.js'
import { canLink } from '../helpers/links.js'

// Lets a test make `lstat` report a stale answer for one path, as if the file changed after it.
const staleLstat = vi.hoisted(() => ({
  paths: new Map<string, { isFile: () => boolean; size: number; dev: bigint; ino: bigint }>(),
  noFollowOff: false,
  // Names `readdir` reports as regular files, as if they were regular files when it listed the folder.
  direntFiles: new Set<string>(),
  // A writer that replaces `path` by rename after each of the first `wrongFor` opens: the `lstat`
  // that follows such an open names another inode than the handle. `opens` counts opens of `path`.
  replaced: null as { path: string; wrongFor: number; opens: number } | null,
  // Runs once, right after the next `stat` of `path` answers: another writer acting in the gap
  // between this writer judging a lock and acting on it.
  afterStat: null as { path: string; run: () => Promise<void> } | null,
  // Runs once, right after the next rename away from `from` completes; `to` is the new name.
  afterRename: null as { from: string; run: (to: string) => Promise<void> } | null,
  // Refuses the next `times` calls of one kind on `path` with this code, as Windows does for a moment.
  // For a rename `path` is the new name and for `move` the old one; `create` is an exclusive open and
  // `open` any other.
  refused: null as { call: string; path: string; code: string; times: number } | null,
  // Makes `lstat` of `path` report another device than the handle of the file has.
  device: null as { path: string; dev: bigint } | null,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof RealFsPromises>()
  const refuse = (call: string, path: string): void => {
    const { refused } = staleLstat
    if (refused?.call !== call || refused.path !== path || refused.times === 0) return
    refused.times -= 1
    throw Object.assign(new Error(`${call} refused`), { code: refused.code })
  }
  return {
    ...real,
    readdir: (async (path: string, ...rest: unknown[]) => {
      const entries = await (real.readdir as (...args: unknown[]) => Promise<unknown[]>)(
        path,
        ...rest,
      )
      return entries.map((entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        staleLstat.direntFiles.has((entry as { name: string }).name)
          ? Object.assign(Object.create(entry), { isFile: () => true })
          : entry,
      )
    }) as typeof real.readdir,
    stat: (async (path: string, ...rest: unknown[]) => {
      refuse('stat', path)
      const answer = await (real.stat as (...args: unknown[]) => Promise<RealFs.Stats>)(
        path,
        ...rest,
      )
      const hook = staleLstat.afterStat
      if (hook?.path === path) {
        staleLstat.afterStat = null
        await hook.run()
      }
      return answer
    }) as typeof real.stat,
    rename: (async (from: string, to: string) => {
      refuse('rename', to)
      refuse('move', from)
      await real.rename(from, to)
      const hook = staleLstat.afterRename
      if (hook?.from === from) {
        staleLstat.afterRename = null
        await hook.run(to)
      }
    }) as typeof real.rename,
    open: (async (path: string, ...rest: unknown[]) => {
      if (staleLstat.replaced?.path === path) staleLstat.replaced.opens += 1
      const flags = rest[0]
      const exclusive = typeof flags === 'number' && (flags & real.constants.O_EXCL) !== 0
      refuse(exclusive ? 'create' : 'open', path)
      return (real.open as (...args: unknown[]) => Promise<unknown>)(path, ...rest)
    }) as typeof real.open,
    lstat: (async (path: string, ...rest: unknown[]) => {
      refuse('lstat', path)
      const answer =
        staleLstat.paths.get(path) ??
        (await (real.lstat as (...args: unknown[]) => Promise<RealFs.Stats>)(path, ...rest))
      if (staleLstat.device?.path === path) {
        return Object.assign(Object.create(answer), { dev: staleLstat.device.dev })
      }
      const swap = staleLstat.replaced
      return swap?.path === path && swap.opens >= 1 && swap.opens <= swap.wrongFor
        ? Object.assign(Object.create(answer), { ino: BigInt(answer.ino) + 1n })
        : answer
    }) as typeof real.lstat,
    unlink: (async (path: string) => {
      refuse('unlink', path)
      await real.unlink(path)
    }) as typeof real.unlink,
  }
})

// Lets a test make the platform look like one without `O_NOFOLLOW`.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof RealFs>()
  const constants = { ...real.constants }
  Object.defineProperty(constants, 'O_NOFOLLOW', {
    get: () => (staleLstat.noFollowOff ? undefined : real.constants.O_NOFOLLOW),
  })
  return { ...real, constants }
})

// Makes `lstat` of `path` answer "a regular file of this size" with the device and inode of `like`
// (by default `path` itself), as if the path still held the file the listing first looked at.
async function stale(path: string, size: number, like: string = path): Promise<void> {
  const { dev, ino } = await stat(like, { bigint: true })
  staleLstat.paths.set(path, { isFile: () => true, size, dev, ino })
}

const encoder = new TextEncoder()
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
// Windows has no POSIX permission bits and no /dev/null, and root reads a file whatever its bits say. A
// test that depends on them is declared with one of these, so it is skipped there and counted as skipped.
const itWithPermissions = it.skipIf(process.platform === 'win32' || isRoot)
const itWithDevices = it.skipIf(process.platform === 'win32')
const itWithLinks = it.skipIf(!canLink)

const folders: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'openchameleon-file-'))
  folders.push(dir)
  return dir
}
afterEach(async () => {
  staleLstat.paths.clear()
  staleLstat.noFollowOff = false
  staleLstat.direntFiles.clear()
  staleLstat.replaced = null
  staleLstat.refused = null
  staleLstat.device = null
  staleLstat.afterStat = null
  staleLstat.afterRename = null
  for (const dir of folders.splice(0)) {
    await chmod(dir, 0o755).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

describe('the file adapter passes the conformance suite', () => {
  for (const check of conformanceChecks(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openchameleon-conformance-'))
    return { adapter: file({ dir }), cleanup: () => rm(dir, { recursive: true }) }
  })) {
    it(check.name, check.run)
  }

  it('passes the stale-write probe, with the probe file ignored by listings', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    expect(await probeStaleWrite(adapter)).toEqual({ ok: true })
    expect(await readdir(dir)).toEqual(['.openchameleon-init'])
    expect(await adapter.list('')).toEqual({ ok: true, entries: [] })
  })
})

describe('versions', () => {
  it('are the SHA-256 of the file bytes, lowercase hex, in read, write and list', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const written = await adapter.write('a.json', encoder.encode('{"a":1}'))
    expect(written).toEqual({ ok: true, version: sha256('{"a":1}') })
    expect(await readFile(join(dir, 'a.json'), 'utf8')).toBe('{"a":1}')
    const read = await adapter.read('a.json', { maxBytes: 100 })
    expect(read).toMatchObject({ ok: true, status: 'found', version: sha256('{"a":1}') })
    expect(await adapter.list('')).toEqual({
      ok: true,
      entries: [{ key: 'a.json', version: sha256('{"a":1}') }],
    })
  })

  it('are the only capability: conditional writes', () => {
    expect(file({ dir: tmpdir() }).capabilities).toEqual({ conditionalWrites: true })
  })
})

describe('what a listing drops (musts the suite cannot reach)', () => {
  it('keeps only instance documents at the top of the folder', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('good.json', encoder.encode('{}'))
    await mkdir(join(dir, 'nested'))
    await writeFile(join(dir, 'nested', 'inner.json'), '{}')
    await mkdir(join(dir, 'folder.json'))
    await writeFile(join(dir, 'good.json.lock'), '')
    await writeFile(join(dir, '.good.json.1234.tmp'), '{}')
    await writeFile(join(dir, 'notes.txt'), 'x')
    await writeFile(join(dir, 'good.json.bak'), 'x')
    await writeFile(join(dir, 'Upper.json'), '{}')
    await writeFile(join(dir, probeKey()), 'probe')
    const listing = await adapter.list('')
    expect(listing).toEqual({
      ok: true,
      entries: [{ key: 'good.json', version: sha256('{}') }],
      skipped: ['folder.json'],
    })
  })

  it('answers failed for any prefix but the empty one', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    for (const prefix of ['docs', 'docs/', '/', '..', 'a/b']) {
      expect(await adapter.list(prefix)).toEqual({ ok: false, kind: 'failed' })
    }
  })
})

describe('a listing names the instance documents it skips because they are not regular files', () => {
  itWithLinks(
    'lists a symbolic link in skipped, never in entries, and never reads its target',
    async () => {
      const dir = await tempDir()
      const outside = await tempDir()
      await writeFile(join(outside, 'secret.json'), '{"secret":true}')
      await symlink(join(outside, 'secret.json'), join(dir, 'paywall.json'))
      const adapter = file({ dir })
      await adapter.write('onboarding.json', encoder.encode('{}'))
      expect(await adapter.list('')).toEqual({
        ok: true,
        entries: [{ key: 'onboarding.json', version: sha256('{}') }],
        skipped: ['paywall.json'],
      })
    },
  )

  itWithLinks('lists a link to a missing target too', async () => {
    const dir = await tempDir()
    await symlink(join(dir, 'nowhere.json'), join(dir, 'paywall.json'))
    expect(await file({ dir }).list('')).toEqual({
      ok: true,
      entries: [],
      skipped: ['paywall.json'],
    })
  })

  it('sets no skipped field for a folder of regular files', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('paywall.json', encoder.encode('{}'))
    await writeFile(join(dir, 'notes.txt'), 'x')
    const listing = await adapter.list('')
    expect(listing).toEqual({
      ok: true,
      entries: [{ key: 'paywall.json', version: sha256('{}') }],
    })
    expect('skipped' in listing).toBe(false)
  })

  itWithLinks('does not name a link whose name is not an instance key', async () => {
    const dir = await tempDir()
    await symlink(join(dir, 'x'), join(dir, 'Upper.json'))
    await symlink(join(dir, 'x'), join(dir, 'notes.txt'))
    expect(await file({ dir }).list('')).toEqual({ ok: true, entries: [] })
  })
})

describe('a listing never reads a file past the size cap', () => {
  const GIB = 1024 ** 3

  it('lists an oversized file by its size, without reading it, even past 2 GiB', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('good.json', encoder.encode('{}'))
    await writeFile(join(dir, 'stray.json'), '')
    await truncate(join(dir, 'stray.json'), 3 * GIB)
    const started = Date.now()
    const listing = await adapter.list('', { maxBytes: 1024 })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(listing).toEqual({
      ok: true,
      entries: [
        { key: 'good.json', version: sha256('{}') },
        { key: 'stray.json', version: `oversize:${3 * GIB}` },
      ],
    })
  }, 30_000)

  it('gives an oversized file a version that is no content hash, and a read answers tooLarge', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'stray.json'), 'x'.repeat(2048))
    const listing = await adapter.list('', { maxBytes: 1024 })
    expect(listing).toEqual({
      ok: true,
      entries: [{ key: 'stray.json', version: 'oversize:2048' }],
    })
    expect(await adapter.read('stray.json', { maxBytes: 1024 })).toEqual({
      ok: false,
      kind: 'tooLarge',
    })
  })

  it('answers unchanged, with no bytes, to a read of an oversized file that passes its listed version', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'stray.json'), 'x'.repeat(2048))
    expect(
      await adapter.read('stray.json', { ifNoneMatch: 'oversize:2048', maxBytes: 1024 }),
    ).toEqual({ ok: true, status: 'unchanged', version: 'oversize:2048' })
  })

  it('answers tooLarge to an oversized file for any other ifNoneMatch, a content hash included', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const text = 'x'.repeat(2048)
    await writeFile(join(dir, 'stray.json'), text)
    for (const ifNoneMatch of [sha256(text), 'oversize:2047', 'oversize:1024', '']) {
      expect(
        await adapter.read('stray.json', { ifNoneMatch, maxBytes: 1024 }),
        ifNoneMatch,
      ).toEqual({
        ok: false,
        kind: 'tooLarge',
      })
    }
  })

  it('does not answer unchanged with the oversize version once the file fits the cap', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'stray.json'), 'x'.repeat(2048))
    expect(
      await adapter.read('stray.json', { ifNoneMatch: 'oversize:2048', maxBytes: 4096 }),
    ).toMatchObject({
      ok: true,
      status: 'found',
    })
  })

  it('keeps the real content hash for a file exactly at the cap, equal to the read version', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'edge.json'), 'x'.repeat(1024))
    const listing = await adapter.list('', { maxBytes: 1024 })
    const version = sha256('x'.repeat(1024))
    expect(listing).toEqual({ ok: true, entries: [{ key: 'edge.json', version }] })
    expect(await adapter.read('edge.json', { maxBytes: 1024 })).toMatchObject({
      ok: true,
      status: 'found',
      version,
    })
  })

  it('hashes every file as before when no cap is given', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'big.json'), 'x'.repeat(4096))
    expect(await adapter.list('')).toEqual({
      ok: true,
      entries: [{ key: 'big.json', version: sha256('x'.repeat(4096)) }],
    })
  })
})

describe('a file that changes after the listing looked at it', () => {
  it('lists a file that grew past the cap after the size check as oversize, having read only one byte past the cap', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'grown.json'), 'x'.repeat(4096))
    await stale(join(dir, 'grown.json'), 10)
    expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
      ok: true,
      entries: [{ key: 'grown.json', version: 'oversize:1025' }],
    })
  })

  it('answers tooLarge to a read of a file that grew past the cap after the size check', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'grown.json'), 'x'.repeat(4096))
    await stale(join(dir, 'grown.json'), 10)
    expect(await file({ dir }).read('grown.json', { maxBytes: 1024 })).toEqual({
      ok: false,
      kind: 'tooLarge',
    })
  })

  it('answers unchanged, with no bytes, to a read of a file that grew past the cap when the version matches', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'grown.json'), 'x'.repeat(4096))
    await stale(join(dir, 'grown.json'), 10)
    expect(
      await file({ dir }).read('grown.json', { maxBytes: 1024, ifNoneMatch: 'oversize:1025' }),
    ).toEqual({ ok: true, status: 'unchanged', version: 'oversize:1025' })
  })

  it('answers tooLarge to a read of a file that grew past the cap when the version differs', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'grown.json'), 'x'.repeat(4096))
    await stale(join(dir, 'grown.json'), 10)
    expect(
      await file({ dir }).read('grown.json', { maxBytes: 1024, ifNoneMatch: 'oversize:4096' }),
    ).toEqual({ ok: false, kind: 'tooLarge' })
  })

  // The link reports its target's own device and inode, so only `O_NOFOLLOW` can refuse it. The next
  // test but one is the same swap where the platform, such as Windows, has no such flag.
  it.skipIf(!canLink || constants.O_NOFOLLOW === undefined)(
    'does not follow a file swapped for a symbolic link after the check, in a listing or a read',
    async () => {
      const dir = await tempDir()
      const outside = await tempDir()
      await writeFile(join(outside, 'secret.json'), 'secret')
      await symlink(join(outside, 'secret.json'), join(dir, 'x.json'))
      await stale(join(dir, 'x.json'), 6, join(outside, 'secret.json'))
      const adapter = file({ dir })
      expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
        ok: true,
        entries: [],
        skipped: ['x.json'],
      })
      expect(await adapter.read('x.json', { maxBytes: 1024 })).toEqual({
        ok: false,
        kind: 'failed',
      })
    },
  )

  it('does not hash or serve a file swapped for a folder after the check', async () => {
    const dir = await tempDir()
    await mkdir(join(dir, 'x.json'))
    staleLstat.direntFiles.add('x.json')
    await stale(join(dir, 'x.json'), 6)
    const adapter = file({ dir })
    expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
      ok: true,
      entries: [],
      skipped: ['x.json'],
    })
    expect(await adapter.read('x.json', { maxBytes: 1024 })).toEqual({ ok: false, kind: 'failed' })
  })

  itWithLinks(
    'refuses a file swapped for a link after the check where the platform has no O_NOFOLLOW',
    async () => {
      staleLstat.noFollowOff = true
      const dir = await tempDir()
      const outside = await tempDir()
      await writeFile(join(outside, 'secret.json'), 'secret')
      await writeFile(join(outside, 'original.json'), 'orig')
      await symlink(join(outside, 'secret.json'), join(dir, 'x.json'))
      await stale(join(dir, 'x.json'), 6, join(outside, 'original.json'))
      const adapter = file({ dir })
      expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
        ok: true,
        entries: [],
        skipped: ['x.json'],
      })
      expect(await adapter.read('x.json', { maxBytes: 1024 })).toEqual({
        ok: false,
        kind: 'failed',
      })
    },
  )
  it('a write compares the whole document, not only its first piece', async () => {
    const dir = await tempDir()
    const [old, newer] = ['a', 'b'].map((end) => encoder.encode('x'.repeat(200_000) + end)) as [
      Uint8Array,
      Uint8Array,
    ]
    await writeFile(join(dir, 'x.json'), newer)
    const store = file({ dir })
    const text = (bytes: Uint8Array): string => sha256(new TextDecoder().decode(bytes))
    expect(await store.write('x.json', old, text(old))).toEqual({ ok: false, kind: 'conflict' })
    expect(await store.write('x.json', old, text(newer))).toMatchObject({ ok: true })
  })

  itWithLinks('a write never reads through a symbolic link at the document name', async () => {
    const dir = await tempDir()
    const outside = await tempDir()
    await writeFile(join(outside, 'other.json'), 'orig')
    await symlink(join(outside, 'other.json'), join(dir, 'x.json'))
    const written = await file({ dir }).write('x.json', Buffer.from('new'), sha256('orig'))
    expect(written).toEqual({ ok: false, kind: 'failed' })
    expect(await readFile(join(outside, 'other.json'), 'utf8')).toBe('orig')
  })

  itWithDevices('a read never waits on a FIFO swapped in after the check', async () => {
    const dir = await tempDir()
    const fifo = join(dir, 'x.json')
    execFileSync('mkfifo', [fifo])
    await stale(fifo, 4)
    const read = file({ dir }).read('x.json', { maxBytes: 1024 })
    const late = new Promise((done) => setTimeout(done, 1000, 'still waiting'))
    const first = await Promise.race([read, late])
    // Should the open be waiting, a writer releases it, so no thread stays blocked.
    await open(fifo, constants.O_RDWR | constants.O_NONBLOCK).then((handle) => handle.close())
    expect(first).toEqual({ ok: false, kind: 'failed' })
  })

  itWithDevices('does not hash or serve a file swapped for a device after the check', async () => {
    staleLstat.noFollowOff = true
    staleLstat.direntFiles.add('x.json')
    const dir = await tempDir()
    await symlink('/dev/null', join(dir, 'x.json'))
    await stale(join(dir, 'x.json'), 0, '/dev/null')
    const adapter = file({ dir })
    expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
      ok: true,
      entries: [],
      skipped: ['x.json'],
    })
    expect(await adapter.read('x.json', { maxBytes: 1024 })).toEqual({ ok: false, kind: 'failed' })
  })

  it('reads again when a writer replaced the file between the open and the check', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'x.json'), 'real')
    const adapter = file({ dir })
    const path = join(dir, 'x.json')
    staleLstat.replaced = { path, wrongFor: 1, opens: 0 }
    expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
      ok: true,
      entries: [{ key: 'x.json', version: sha256('real') }],
    })
    staleLstat.replaced = { path, wrongFor: 1, opens: 0 }
    const read = await adapter.read('x.json', { maxBytes: 1024 })
    expect(read).toMatchObject({ ok: true, version: sha256('real') })
    expect(staleLstat.replaced.opens).toBe(2)
    staleLstat.replaced = { path, wrongFor: 20, opens: 0 }
    expect(await adapter.read('x.json', { maxBytes: 1024 })).toMatchObject({ ok: true })
  })

  it('refuses a file that is replaced again on every attempt, after a bounded number of opens', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'x.json'), 'real')
    const adapter = file({ dir })
    const path = join(dir, 'x.json')
    staleLstat.replaced = { path, wrongFor: Infinity, opens: 0 }
    expect(await adapter.list('', { maxBytes: 1024 })).toEqual({
      ok: true,
      entries: [],
      skipped: ['x.json'],
    })
    expect(staleLstat.replaced.opens).toBe(51)
    staleLstat.replaced = { path, wrongFor: Infinity, opens: 0 }
    expect(await adapter.read('x.json', { maxBytes: 1024 })).toEqual({ ok: false, kind: 'failed' })
    expect(staleLstat.replaced.opens).toBe(51)
  })
})

describe('a file call that Windows refuses for a moment', () => {
  const platform = process.platform
  const onPlatform = (value: string): void => {
    Object.defineProperty(process, 'platform', { value })
  }
  afterEach(() => onPlatform(platform))

  async function holding(text: string) {
    const dir = await tempDir()
    const adapter = file({ dir })
    const written = await adapter.write('x.json', encoder.encode(text))
    if (!written.ok) throw new Error('the first write failed')
    return { dir, adapter, version: written.version, path: join(dir, 'x.json') }
  }

  it.each([
    ['stat', '.', 'EPERM'],
    ['create', 'x.json.lock', 'EACCES'],
    ['rename', 'x.json', 'EPERM'],
    ['unlink', 'x.json.lock', 'EBUSY'],
    ['lstat', 'x.json', 'EPERM'],
    ['open', 'x.json', 'EPERM'],
  ])('is made again: %s of %s, refused with %s', async (call, name, code) => {
    onPlatform('win32')
    const { dir, adapter, version } = await holding('one')
    staleLstat.refused = { call, path: join(dir, name), code, times: 2 }
    const next = { ok: true, version: sha256('two') }
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toEqual(next)
    expect(await adapter.read('x.json', { maxBytes: 100 })).toMatchObject(next)
    expect(staleLstat.refused.times).toBe(0)
    expect(await readdir(dir)).toEqual(['x.json'])
  })

  it.each(['unlink', 'lstat'])('is made once for an old leftover: %s', async (call) => {
    onPlatform('win32')
    const { dir, adapter, version } = await holding('one')
    const leftover = join(dir, '.x.json.dead.tmp')
    await writeFile(leftover, '')
    const past = new Date(Date.now() - 11_000)
    await utimes(leftover, past, past)
    staleLstat.refused = { call, path: leftover, code: 'EPERM', times: 5 }
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toMatchObject({
      ok: true,
    })
    expect(staleLstat.refused.times).toBe(4)
  })

  it('is given up after half a second, with the document as it was and no lock left', async () => {
    onPlatform('win32')
    const { dir, adapter, version, path } = await holding('one')
    staleLstat.refused = { call: 'rename', path, code: 'EPERM', times: Infinity }
    const before = Date.now()
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toEqual({
      ok: false,
      kind: 'accessDenied',
    })
    expect(Date.now() - before).toBeGreaterThanOrEqual(500)
    expect(await readdir(dir)).toEqual(['x.json'])
    expect(await readFile(path, 'utf8')).toBe('one')
  })

  it('is given up where the clock stands still', async () => {
    onPlatform('win32')
    const { adapter, version, path } = await holding('one')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      staleLstat.refused = { call: 'rename', path, code: 'EPERM', times: Infinity }
      expect(await adapter.write('x.json', encoder.encode('two'), version)).toEqual({
        ok: false,
        kind: 'accessDenied',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  // Asked once, because by then it could be a fresh lock. A refusal means somebody is at the lock: busy,
  // as when another writer holds it. A minute later nobody is, and the permission is missing.
  it.each([
    [11_000, 'EPERM', 'conflict'],
    [59_000, 'EBUSY', 'conflict'],
    [61_000, 'EPERM', 'accessDenied'],
    [11_000, 'ENOSPC', 'failed'],
  ])('asks once to move a stale lock: %d ms old, %s, answers %s', async (age, code, kind) => {
    onPlatform('win32')
    const { dir, adapter, version, path } = await holding('one')
    const lock = `${path}.lock`
    await writeFile(lock, '')
    const past = new Date(Date.now() - age)
    await utimes(lock, past, past)
    staleLstat.refused = { call: 'move', path: lock, code, times: 1 }
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toEqual({
      ok: false,
      kind,
    })
    expect((await readdir(dir)).sort()).toEqual(['x.json', 'x.json.lock'])
  })

  // A virus scanner opens a file as soon as it has a new name.
  it('writes although the stale lock it moved away cannot be deleted yet', async () => {
    onPlatform('win32')
    const { dir, adapter, version, path } = await holding('one')
    const lock = `${path}.lock`
    await writeFile(lock, '')
    const past = new Date(Date.now() - 61_000)
    await utimes(lock, past, past)
    let moved = ''
    staleLstat.afterRename = {
      from: lock,
      run: async (to) => {
        moved = to
        staleLstat.refused = { call: 'unlink', path: to, code: 'EBUSY', times: Infinity }
      },
    }
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toMatchObject({
      ok: true,
    })
    expect((await readdir(dir)).sort()).toEqual([basename(moved), 'x.json'].sort())
  })

  it('reports a refused move of a stale lock as a missing permission elsewhere', async () => {
    onPlatform('linux')
    const { adapter, version, path } = await holding('one')
    const lock = `${path}.lock`
    await writeFile(lock, '')
    const past = new Date(Date.now() - 11_000)
    await utimes(lock, past, past)
    staleLstat.refused = { call: 'move', path: lock, code: 'EPERM', times: 1 }
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toEqual({
      ok: false,
      kind: 'accessDenied',
    })
  })

  it.each([
    ['linux', 'EPERM', 'accessDenied'],
    ['win32', 'ENOSPC', 'failed'],
  ])('is not made again on %s after %s', async (system, code, kind) => {
    onPlatform(system)
    const { adapter, version, path } = await holding('one')
    staleLstat.refused = { call: 'rename', path, code, times: 1 }
    expect(await adapter.write('x.json', encoder.encode('two'), version)).toEqual({
      ok: false,
      kind,
    })
    expect(await readFile(path, 'utf8')).toBe('one')
  })

  it('reads a file whose path reports another device, as some Node versions on Windows do', async () => {
    onPlatform('win32')
    const { adapter, version, path } = await holding('one')
    staleLstat.device = { path, dev: 12345678901n }
    expect(await adapter.read('x.json', { maxBytes: 100 })).toMatchObject({ ok: true, version })
    expect(await adapter.list('')).toEqual({ ok: true, entries: [{ key: 'x.json', version }] })
    // Elsewhere another device is another file.
    onPlatform('linux')
    expect(await adapter.read('x.json', { maxBytes: 100 })).toEqual({ ok: false, kind: 'failed' })
    expect(await adapter.list('')).toEqual({ ok: true, entries: [], skipped: ['x.json'] })
  })
})

describe('keys the adapter must refuse', () => {
  it('answer failed for read and write and create nothing', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const foreign = [
      'nested/x.json',
      '../x.json',
      'x.json.lock',
      'x.txt',
      'Upper.json',
      'docs/x.json',
      '/abs.json',
      '',
      '.json',
      '.openchameleon-init.lock',
      'x.json\0',
    ]
    for (const key of foreign) {
      expect(await adapter.read(key, { maxBytes: 100 }), key).toEqual({ ok: false, kind: 'failed' })
      expect(await adapter.write(key, encoder.encode('x')), key).toEqual({
        ok: false,
        kind: 'failed',
      })
      expect(await adapter.write(key, encoder.encode('x'), 'v'), key).toEqual({
        ok: false,
        kind: 'failed',
      })
    }
    expect(await readdir(dir)).toEqual([])
    expect(await readdir(join(dir, '..')).then((names) => names.includes('x.json'))).toBe(false)
  })

  it('answer failed, and never throw, for a key that is not a string', async () => {
    const adapter = file({ dir: await tempDir() })
    for (const key of [undefined, null, 7, {}] as unknown as string[]) {
      expect(await adapter.read(key, { maxBytes: 100 })).toEqual({ ok: false, kind: 'failed' })
      expect(await adapter.write(key, encoder.encode('x'))).toEqual({ ok: false, kind: 'failed' })
    }
  })
})

describe('the lock', () => {
  it('a fresh lock makes the write answer conflict and is left alone', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await writeFile(join(dir, 'a.json.lock'), '')
    expect(await adapter.write('a.json', encoder.encode('x'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect((await readdir(dir)).sort()).toEqual(['a.json.lock'])
  })

  // The adapter reads `Date.now()`: the clock is pinned so the ages are exact, not a race with the wall clock.
  const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)
  const agedLock = async (dir: string, ageMs: number): Promise<void> => {
    const lock = join(dir, 'a.json.lock')
    await writeFile(lock, '')
    const mtime = new Date(NOW - ageMs)
    await utimes(lock, mtime, mtime)
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a lock exactly 10 seconds old is stale: it is broken and the write succeeds', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await agedLock(dir, 10_000)
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    expect(await adapter.write('a.json', encoder.encode('x'))).toMatchObject({ ok: true })
    expect(await readdir(dir)).toEqual(['a.json'])
  })

  it('a stale lock (older than 10 seconds) is broken and the write succeeds', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await agedLock(dir, 11_000)
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    expect(await adapter.write('a.json', encoder.encode('x'))).toMatchObject({ ok: true })
    expect(await readdir(dir)).toEqual(['a.json'])
  })

  it('a lock just under 10 seconds old (9.999 s) is still respected', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await agedLock(dir, 9_999)
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    expect(await adapter.write('a.json', encoder.encode('x'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect((await readdir(dir)).sort()).toEqual(['a.json.lock'])
  })

  // A clock that was set back leaves files that are newer than now.
  it.each([
    [9_999, { ok: false, kind: 'conflict' }],
    [10_000, { ok: true }],
    [3_600_000, { ok: true }],
  ])('a lock made %i ms ahead of the clock answers as one that old', async (ms, answer) => {
    const dir = await tempDir()
    await agedLock(dir, -ms)
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    expect(await file({ dir }).write('a.json', encoder.encode('x'))).toMatchObject(answer)
  })

  it('a second writer judging the same stale lock cannot remove the fresh lock the first one made', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const lock = join(dir, 'a.json.lock')
    await writeFile(lock, '')
    const past = new Date(Date.now() - 11_000)
    await utimes(lock, past, past)
    let moved = false
    staleLstat.afterRename = { from: lock, run: async () => void (moved = true) }
    // Writer B has judged the stale lock. Before it acts, writer A breaks it and takes a fresh one.
    let fresh: { dev: number; ino: number } | null = null
    staleLstat.afterStat = {
      path: lock,
      run: async () => {
        await rm(lock)
        await writeFile(lock, 'A')
        const { dev, ino } = await stat(lock)
        fresh = { dev, ino }
      },
    }
    expect(await adapter.write('a.json', encoder.encode('B'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    // A's lock is still in place, the same file, never moved, and B left nothing behind.
    expect(moved).toBe(false)
    expect(await readdir(dir)).toEqual(['a.json.lock'])
    expect(await readFile(lock, 'utf8')).toBe('A')
    const { dev, ino } = await stat(lock)
    expect({ dev, ino }).toEqual(fresh)
  })

  it('a fresh lock that reuses the judged lock device and inode is told apart by its modification time', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const lock = join(dir, 'a.json.lock')
    await writeFile(lock, '')
    const past = new Date(Date.now() - 11_000)
    await utimes(lock, past, past)
    // Writer A's fresh lock gets the same device and inode as the stale one (a filesystem that
    // reuses a just-freed inode number): rewriting the file in place keeps both and makes it newer.
    let before: { dev: number; ino: number } | null = null
    staleLstat.afterStat = {
      path: lock,
      run: async () => {
        const { dev, ino } = await stat(lock)
        before = { dev, ino }
        await writeFile(lock, 'A')
      },
    }
    expect(await adapter.write('a.json', encoder.encode('B'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    // A's lock is still at the lock path, the same device and inode, and nothing was left behind.
    expect(await readdir(dir)).toEqual(['a.json.lock'])
    expect(await readFile(lock, 'utf8')).toBe('A')
    const { dev, ino } = await stat(lock)
    expect({ dev, ino }).toEqual(before)
  })

  /** The file a writer makes to be the only one that breaks the lock now at `lock`. */
  const claimOn = async (lock: string, n: number): Promise<string> => {
    const { mtimeMs } = await stat(lock)
    return join(lock, '..', `.a.json.lock.stale-${mtimeMs}.${n}`)
  }
  const makeOld = (path: string): Promise<void> => {
    const past = new Date(Date.now() - 11_000)
    return utimes(path, past, past)
  }
  const staleLock = async (dir: string): Promise<string> => {
    const lock = join(dir, 'a.json.lock')
    await writeFile(lock, 'S')
    await makeOld(lock)
    return lock
  }

  it('a stale lock that another writer is breaking is left to that writer', async () => {
    const dir = await tempDir()
    const lock = await staleLock(dir)
    const claim = await claimOn(lock, 0)
    await writeFile(claim, '')
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect(await readFile(lock, 'utf8')).toBe('S')
    expect((await readdir(dir)).sort()).toEqual([basename(claim), 'a.json.lock'].sort())
  })

  it.each([
    [9_999, { ok: false, kind: 'conflict' }],
    [10_000, { ok: true }],
    [-9_999, { ok: false, kind: 'conflict' }],
    [-3_600_000, { ok: true }],
  ])('a claim made %i ms ago holds others up for 10 seconds, no longer', async (ms, answer) => {
    const dir = await tempDir()
    await agedLock(dir, 60_000)
    const claim = await claimOn(join(dir, 'a.json.lock'), 0)
    await writeFile(claim, '')
    const made = new Date(NOW - ms)
    await utimes(claim, made, made)
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toMatchObject(answer)
  })

  it('holds its claim until the stale lock is gone', async () => {
    const dir = await tempDir()
    const lock = await staleLock(dir)
    const claim = await claimOn(lock, 0)
    let names: string[] = []
    staleLstat.afterRename = { from: lock, run: async () => void (names = await readdir(dir)) }
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toMatchObject({ ok: true })
    expect(names).toContain(basename(claim))
  })

  it('a writer that died while breaking the lock holds nobody up once its claim is old', async () => {
    const dir = await tempDir()
    const lock = await staleLock(dir)
    const claims = [await claimOn(lock, 0), await claimOn(lock, 1)]
    for (const claim of claims) await writeFile(claim, '')
    await makeOld(claims[0] as string)
    // The next writer is breaking it: its claim is young.
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toMatchObject({
      kind: 'conflict',
    })
    // It died too.
    await makeOld(claims[1] as string)
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toMatchObject({ ok: true })
    expect(await readdir(dir)).toEqual(['a.json'])
  })

  it('leaves an old claim in place when it could not break the lock', async () => {
    const dir = await tempDir()
    const lock = await staleLock(dir)
    const dead = await claimOn(lock, 0)
    await writeFile(dead, '')
    await makeOld(dead)
    staleLstat.refused = { call: 'move', path: lock, code: 'ENOSPC', times: 1 }
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toMatchObject({ ok: false })
    expect((await readdir(dir)).sort()).toEqual([basename(dead), 'a.json.lock'].sort())
  })

  it('a claim that goes while it is looked at means the lock is busy', async () => {
    const dir = await tempDir()
    const lock = await staleLock(dir)
    const claim = await claimOn(lock, 0)
    await writeFile(claim, '')
    staleLstat.refused = { call: 'stat', path: claim, code: 'ENOENT', times: 1 }
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect(await readFile(lock, 'utf8')).toBe('S')
  })

  it('a writer that takes the lock as soon as the stale one is gone keeps it', async () => {
    const dir = await tempDir()
    const lock = await staleLock(dir)
    staleLstat.afterRename = { from: lock, run: () => writeFile(lock, 'C') }
    expect(await file({ dir }).write('a.json', encoder.encode('B'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect(await readdir(dir)).toEqual(['a.json.lock'])
    expect(await readFile(lock, 'utf8')).toBe('C')
  })

  it('exactly one of many writers that find the same stale lock gets in', async () => {
    for (let round = 0; round < 50; round += 1) {
      const dir = await tempDir()
      const { version } = (await file({ dir }).write('a.json', encoder.encode('0'))) as {
        version: string
      }
      await staleLock(dir)
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          file({ dir }).write('a.json', encoder.encode(`writer ${i}`), version),
        ),
      )
      expect(results.filter(({ ok }) => ok)).toHaveLength(1)
      expect(await readdir(dir)).toEqual(['a.json'])
    }
  })

  it('sweeps what a dead breaker left, once it is old, and keeps a recent file', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const old = join(dir, '.a.json.lock.stale-old')
    const ahead = join(dir, '.a.json.lock.stale-ahead')
    const recent = join(dir, '.a.json.lock.stale-recent')
    await writeFile(old, '')
    await writeFile(ahead, '')
    await writeFile(recent, '')
    const past = new Date(Date.now() - 11_000)
    await utimes(old, past, past)
    const future = new Date(Date.now() + 3_600_000)
    await utimes(ahead, future, future)
    expect(await adapter.write('a.json', encoder.encode('x'))).toMatchObject({ ok: true })
    expect((await readdir(dir)).sort()).toEqual(['.a.json.lock.stale-recent', 'a.json'])
  })

  it('a lock that is gone when the stale one is renamed lets the create decide', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const lock = join(dir, 'a.json.lock')
    await writeFile(lock, '')
    const past = new Date(Date.now() - 11_000)
    await utimes(lock, past, past)
    // Another writer broke the stale lock and finished before this one acts.
    staleLstat.afterStat = { path: lock, run: () => rm(lock) }
    expect(await adapter.write('a.json', encoder.encode('x'))).toMatchObject({ ok: true })
    expect(await readdir(dir)).toEqual(['a.json'])
  })

  it('leaves no lock or temporary file after a success, a conflict or a failure', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    const created = await adapter.write('a.json', encoder.encode('1'))
    expect(created.ok).toBe(true)
    expect(await readdir(dir)).toEqual(['a.json'])
    expect(await adapter.write('a.json', encoder.encode('2'))).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect(await readdir(dir)).toEqual(['a.json'])
    expect(await adapter.write('a.json', encoder.encode('2'), 'wrong')).toEqual({
      ok: false,
      kind: 'conflict',
    })
    expect(await readdir(dir)).toEqual(['a.json'])
    // A folder where the document should be makes the compare step fail: a simulated failure.
    await mkdir(join(dir, 'b.json'))
    expect(await adapter.write('b.json', encoder.encode('x'))).toEqual({
      ok: false,
      kind: 'failed',
    })
    expect((await readdir(dir)).sort()).toEqual(['a.json', 'b.json'])
  })

  it('two writes started together in one process: one wins, the other answers conflict, never failed', async () => {
    for (let round = 0; round < 20; round += 1) {
      const dir = await tempDir()
      const adapter = file({ dir })
      const results = await Promise.all([
        adapter.write('r.json', encoder.encode('a')),
        adapter.write('r.json', encoder.encode('b')),
        adapter.write('r.json', encoder.encode('c')),
      ])
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      expect(results.filter((r) => !r.ok && r.kind === 'conflict')).toHaveLength(2)
      expect(await readdir(dir)).toEqual(['r.json'])
    }
  })
})

describe('a size limit that is not a positive integer', () => {
  const BAD = [NaN, -1, 0, 1.5, -Infinity, Infinity, '10' as unknown as number]

  it('read answers failed for any such maxBytes, and a valid one still reads', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('doc.json', encoder.encode('0123456789'))
    for (const maxBytes of BAD) {
      expect(await adapter.read('doc.json', { maxBytes })).toEqual({ ok: false, kind: 'failed' })
    }
    expect(await adapter.read('doc.json', { maxBytes: 10 })).toMatchObject({ ok: true })
  })

  it('read answers failed when no options are given', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('doc.json', encoder.encode('0123456789'))
    const bare = adapter.read as unknown as (key: string, options?: null) => Promise<unknown>
    expect(await bare('doc.json')).toEqual({ ok: false, kind: 'failed' })
    expect(await bare('doc.json', undefined)).toEqual({ ok: false, kind: 'failed' })
    expect(await bare('doc.json', null)).toEqual({ ok: false, kind: 'failed' })
  })

  it('accepts the largest safe integer and refuses the first unsafe one', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('doc.json', encoder.encode('0123456789'))
    expect(await adapter.read('doc.json', { maxBytes: Number.MAX_SAFE_INTEGER })).toMatchObject({
      ok: true,
    })
    expect(await adapter.list('', { maxBytes: Number.MAX_SAFE_INTEGER })).toMatchObject({
      ok: true,
    })
    expect(await adapter.read('doc.json', { maxBytes: 2 ** 53 })).toEqual({
      ok: false,
      kind: 'failed',
    })
    expect(await adapter.list('', { maxBytes: 2 ** 53 })).toEqual({ ok: false, kind: 'failed' })
  })

  it('list answers failed for any such maxBytes, but accepts none and Infinity', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('doc.json', encoder.encode('0123456789'))
    for (const maxBytes of [NaN, -1, 0, 1.5, -Infinity, '10' as unknown as number]) {
      expect(await adapter.list('', { maxBytes })).toEqual({ ok: false, kind: 'failed' })
    }
    expect(await adapter.list('', {})).toMatchObject({ ok: true })
    expect(await adapter.list('', { maxBytes: Infinity })).toMatchObject({ ok: true })
    expect(await adapter.list('', { maxBytes: 10 })).toMatchObject({ ok: true })
  })
})

describe('reading', () => {
  itWithPermissions('answers tooLarge from the size alone, without reading the file', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('big.json', encoder.encode('0123456789'))
    // With no permission to read the file, any attempt to read it would answer accessDenied.
    await chmod(join(dir, 'big.json'), 0o000)
    expect(await adapter.read('big.json', { maxBytes: 9 })).toEqual({ ok: false, kind: 'tooLarge' })
    expect(await adapter.read('big.json', { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'accessDenied',
    })
  })

  it('answers notFound for a missing file in an existing folder', async () => {
    const dir = await tempDir()
    expect(await file({ dir }).read('missing.json', { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'notFound',
    })
  })
})

describe('failure kinds', () => {
  it('a missing folder is unreachable for read, write and list', async () => {
    const dir = join(await tempDir(), 'does-not-exist')
    const adapter = file({ dir })
    expect(await adapter.read('a.json', { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'unreachable',
    })
    expect(await adapter.write('a.json', encoder.encode('x'))).toEqual({
      ok: false,
      kind: 'unreachable',
    })
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'unreachable' })
    expect(await readdir(join(dir, '..'))).toEqual([])
  })

  it('a path that is a file, not a folder, is unreachable', async () => {
    const dir = await tempDir()
    const notDir = join(dir, 'plain-file')
    await writeFile(notDir, 'x')
    const adapter = file({ dir: notDir })
    expect(await adapter.read('a.json', { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'unreachable',
    })
    expect(await adapter.write('a.json', encoder.encode('x'))).toEqual({
      ok: false,
      kind: 'unreachable',
    })
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'unreachable' })
  })

  itWithPermissions('permission denied is accessDenied', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('a.json', encoder.encode('x'))
    await chmod(join(dir, 'a.json'), 0o000)
    expect(await adapter.read('a.json', { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'accessDenied',
    })
    await chmod(join(dir, 'a.json'), 0o644)
    await chmod(dir, 0o555)
    expect(await adapter.write('b.json', encoder.encode('x'))).toEqual({
      ok: false,
      kind: 'accessDenied',
    })
    expect(await readdir(dir)).toEqual(['a.json'])
    await chmod(dir, 0o000)
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'accessDenied' })
  })

  itWithPermissions('an unreadable document makes the listing answer accessDenied', async () => {
    const dir = await tempDir()
    const adapter = file({ dir })
    await adapter.write('a.json', encoder.encode('x'))
    await chmod(join(dir, 'a.json'), 0o000)
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'accessDenied' })
  })
})

describe('read refuses what is not a regular file', () => {
  itWithLinks('a symbolic link is refused and its target is never read', async () => {
    const dir = await tempDir()
    const outside = await tempDir()
    await writeFile(join(outside, 'secret.json'), 'secret')
    await symlink(join(outside, 'secret.json'), join(dir, 'x.json'))
    expect(await file({ dir }).read('x.json', { maxBytes: 100 })).toEqual({
      ok: false,
      kind: 'failed',
    })
  })

  it('a folder named x.json is refused', async () => {
    const dir = await tempDir()
    await mkdir(join(dir, 'x.json'))
    expect(await file({ dir }).read('x.json', { maxBytes: 100 })).toEqual({
      ok: false,
      kind: 'failed',
    })
  })
})

describe('a write sweeps temporary files left by a dead writer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("removes this key's temp files at 10 seconds old and keeps one just under (9.999 s)", async () => {
    const now = Date.UTC(2026, 10, 28, 12, 0, 0)
    const dir = await tempDir()
    const old = join(dir, '.a.json.11111111-old.tmp')
    const fresh = join(dir, '.a.json.22222222-fresh.tmp')
    const other = join(dir, '.b.json.33333333-other.tmp')
    for (const p of [old, fresh, other]) await writeFile(p, 'x')
    const stale = new Date(now - 10_000)
    const justUnder = new Date(now - 9_999)
    await utimes(old, stale, stale)
    await utimes(fresh, justUnder, justUnder)
    await utimes(other, stale, stale)
    vi.useFakeTimers({ toFake: ['Date'], now })
    expect(await file({ dir }).write('a.json', encoder.encode('{}'))).toMatchObject({ ok: true })
    expect((await readdir(dir)).sort()).toEqual([
      '.a.json.22222222-fresh.tmp',
      '.b.json.33333333-other.tmp',
      'a.json',
    ])
  })
})

describe('two concurrent writers lose no update', () => {
  const increments = 40
  const writers = 3
  const hooks = fileURLToPath(new URL('../helpers/ts-register.mjs', import.meta.url))
  const script = fileURLToPath(new URL('../helpers/file-adapter-writer.ts', import.meta.url))

  it('separate processes each add 1 to a counter with read, write ifMatch and retry', async () => {
    const dir = await tempDir()
    await file({ dir }).write('counter.json', encoder.encode('{"counter":0}'))
    const children: ChildProcess[] = []
    try {
      const reports = await Promise.all(
        Array.from({ length: writers }, () => {
          const child = fork(script, [dir, 'counter', String(increments)], {
            execArgv: [
              '--experimental-strip-types',
              '--no-warnings',
              '--import',
              // A URL, not a path: `--import` would read `C:...` as a URL with the scheme `c:`.
              pathToFileURL(hooks).href,
            ],
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          })
          children.push(child)
          return new Promise<{ done: number; conflicts: number }>((resolve, reject) => {
            let report: { done: number; conflicts: number } | undefined
            child.on('message', (message) => {
              report = message as { done: number; conflicts: number }
            })
            child.on('error', reject)
            child.on('exit', (code) =>
              report !== undefined && code === 0
                ? resolve(report)
                : reject(new Error(`writer exited with code ${String(code)}`)),
            )
          })
        }),
      )
      expect(reports.map((r) => r.done)).toEqual(Array(writers).fill(increments))
      const read = await file({ dir }).read('counter.json', { maxBytes: 100 })
      if (!read.ok || read.status !== 'found') throw new Error('counter missing')
      expect(JSON.parse(new TextDecoder().decode(read.bytes))).toEqual({
        counter: writers * increments,
      })
      expect(await readdir(dir)).toEqual(['counter.json'])
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    }
  }, 30_000)
})
