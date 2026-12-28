import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  instanceNameFromKey,
  probeKey,
  storageFailure,
  type IStorageAdapter,
  type ListEntry,
  type ListOptions,
  type ListResult,
  type ReadOptions,
  type ReadResult,
  type StorageFailure,
  type WriteResult,
} from './adapter-kit.js'
import { configVersion } from './config-version.js'

/** Options for {@link file}. */
export interface FileAdapterOptions {
  /** The folder that holds the instance documents. A relative path is resolved once, at creation. */
  readonly dir: string
}

/** A lock younger than this belongs to a live writer; an older one is left over from a crash. */
const STALE_LOCK_MS = 10_000

/** A lock this old that Windows still refuses to move is not in use: the permission is missing. */
const STUCK_LOCK_MS = 60_000

/** A temporary file older than this was left by a writer that died mid-write. */
const STALE_TEMP_MS = 10_000

/** Joins a lock's name and the unique suffix of the copy of it that a breaker moved aside. */
const STALE_MARK = '.stale-'

/** What Windows answers for a file that another process has open, or whose name is still being deleted. */
const REFUSED = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** How often, and how far apart, a file call that Windows refused is made again before the refusal stands. */
const REFUSED_RETRIES = 50
const REFUSED_PAUSE_MS = 10

/** The size of one read when a file is read up to a limit. */
const READ_CHUNK_BYTES = 64 * 1024

const LOCK_SUFFIX = '.lock'

type FailureKind = 'accessDenied' | 'unreachable' | 'failed'

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined
}

/**
 * A file call that waits out Windows. It refuses to replace a file that another process has open, and
 * to create or open a name whose file is still being deleted, and both last for a moment. A refused
 * call has changed nothing, so it is made again. Elsewhere such a refusal is about permissions, and
 * stands.
 */
function patient<F extends (...args: never[]) => Promise<unknown>>(call: F): F {
  const made = async (...args: Parameters<F>): Promise<unknown> => {
    // Counted, not timed: a clock can stand still or jump.
    for (let retry = 0; ; retry++) {
      try {
        return await call(...args)
      } catch (error) {
        const refused = process.platform === 'win32' && REFUSED.has(errorCode(error) ?? '')
        if (!refused || retry >= REFUSED_RETRIES) throw error
      }
      await sleep(REFUSED_PAUSE_MS)
    }
  }
  return made as F
}

const lstat = patient(fs.lstat)
const open = patient(fs.open)
const rename = patient(fs.rename)
const stat = patient(fs.stat)
const unlink = patient(fs.unlink)

/** Map a file system error to the failure kind the caller sees. `ENOENT` is handled by callers. */
function kindOf(error: unknown): FailureKind {
  const code = errorCode(error)
  if (code === 'EACCES' || code === 'EPERM') return 'accessDenied'
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'unreachable'
  return 'failed'
}

/** A size limit the adapter can honour: a positive whole number of bytes. */
function isValidLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** The only keys the adapter touches: an instance document, or the probe file. */
function isAcceptedKey(key: string): boolean {
  return typeof key === 'string' && (key === probeKey() || instanceNameFromKey(key) !== null)
}

/** The root folder is reachable, or the failure to answer with. */
async function checkRoot(dir: string): Promise<StorageFailure<FailureKind> | null> {
  try {
    return (await stat(dir)).isDirectory() ? null : storageFailure('unreachable')
  } catch (error) {
    return storageFailure(kindOf(error))
  }
}

/**
 * The SHA-256 of the file's bytes, or `null` when the file does not exist. The file is hashed piece
 * by piece, never held whole. Throws for a path that is not a regular file.
 */
async function currentVersion(path: string): Promise<string | null> {
  const hash = createHash('sha256')
  try {
    const read = await readRegularFile(path, Infinity, (chunk) => hash.update(chunk))
    if (read === null) throw new Error('not a regular file')
    return hash.digest('hex')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

/**
 * How many times a read is tried again when a writer replaced the file between the open and the check.
 * Several processes writing one document without a pause can do that a few times in a row.
 */
const REPLACED_RETRIES = 50

/**
 * The first `limit` bytes of a regular file, or `null` when the path is not one. Where the platform
 * has `O_NOFOLLOW` the file is opened without following a link. On every platform the opened handle
 * is then compared with a fresh `lstat` of the path: the path must still be a regular file and name
 * the same inode, and except on Windows the same device, as the handle, so a file swapped for a link or a folder after the
 * caller's `lstat` is refused even without `O_NOFOLLOW`. A path that is still a regular file but
 * names another inode was replaced by a writer (the adapter writes by rename) and is opened again,
 * up to {@link REPLACED_RETRIES} times, then refused like a non-regular file (`null`, which callers
 * report as `not-a-regular-file`). A swap that lands after the comparison is not
 * detected. At most `limit` bytes are read, so a file that grew after the `lstat` is never read in
 * full.
 */
async function readRegularFile(
  path: string,
  limit: number,
  take?: (chunk: Buffer) => void,
): Promise<Uint8Array | null> {
  for (let attempt = 0; attempt <= REPLACED_RETRIES; attempt++) {
    let handle
    try {
      // Without O_NONBLOCK, opening a FIFO waits for a writer.
      const safely = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      handle = await open(path, constants.O_RDONLY | safely)
    } catch (error) {
      if (errorCode(error) === 'ELOOP') return null
      throw error
    }
    try {
      // As bigints: a file number on Windows is past what a double holds, so two could look equal.
      // The device is not compared on Windows, where some Node versions report a wrong one for a path.
      const opened = await handle.stat({ bigint: true })
      if (!opened.isFile()) return null
      const named = await lstat(path, { bigint: true })
      if (!named.isFile()) return null
      const sameDevice = process.platform === 'win32' || named.dev === opened.dev
      if (!sameDevice || named.ino !== opened.ino) continue
      if (limit === Infinity && take === undefined) return await handle.readFile()
      const chunks: Buffer[] = []
      let total = 0
      while (total < limit) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit - total))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        if (bytesRead === 0) break
        const piece = chunk.subarray(0, bytesRead)
        if (take === undefined) chunks.push(piece)
        else take(piece)
        total += bytesRead
      }
      return Buffer.concat(chunks)
    } finally {
      await handle.close()
    }
  }
  return null
}

/** The version of a file over the cap: its size, which no SHA-256 can equal. */
function oversizeVersion(bytes: number): string {
  return `oversize:${bytes}`
}

/**
 * The version `list` reports for a file: its SHA-256, as `read` and `write` report. A file over
 * `maxBytes` is never read in full: its version is `oversize:<bytes>`, which no hash can equal. A
 * `read` under the same cap that passes that version as `ifNoneMatch` is answered `unchanged`; any
 * other `read` of it is answered `tooLarge`. `null` when the file is no longer a regular file.
 */
async function listedVersion(path: string, maxBytes: number): Promise<string | null> {
  const info = await lstat(path)
  if (!info.isFile()) return null
  if (info.size > maxBytes) return oversizeVersion(info.size)
  const bytes = await readRegularFile(path, maxBytes + 1)
  if (bytes === null) return null
  // The file may have grown between the stat and the read: at most one byte past the cap was read.
  return bytes.length > maxBytes ? oversizeVersion(bytes.length) : configVersion(bytes)
}

/** Create the lock file exclusively. True when this caller now holds the lock. */
async function createLock(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL)
    await handle.close()
    return true
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false
    throw error
  }
}

/**
 * Take the lock: a lock that exists and is younger than the stale limit means another writer is
 * mid-write (`false`); an older one is broken, which is `breakStaleLock`'s job.
 */
async function acquireLock(lockPath: string): Promise<boolean> {
  if (await createLock(lockPath)) return true
  let judged: Stats
  try {
    judged = await stat(lockPath)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    return createLock(lockPath)
  }
  if (Date.now() - judged.mtimeMs < STALE_LOCK_MS) return false
  return breakStaleLock(lockPath, judged)
}

/**
 * Break a lock that `judged` found stale, without ever removing a lock that is no longer that one.
 *
 * A plain unlink would remove whatever sits at the path by then: if another writer broke the same
 * stale lock first and made its own fresh one, this writer would remove that fresh lock and both
 * would be inside the critical section. So the lock is renamed to a name no one else uses, and the
 * renamed file is compared with the one judged stale (device, inode and modification time, which a
 * rename keeps). The same file: it is the stale lock, it is deleted and the exclusive create is
 * tried once. Another file: it was somebody's fresh lock, it is linked back and this attempt is
 * `false` (lock busy).
 *
 *   B stats the stale lock S ......... A renames S away, creates fresh F
 *   B renames the path (now F) away -> compares: not S -> links F back, answers busy
 *
 * Where the filesystem has no hard links, F is put back by an exclusive create of an empty lock
 * instead, and the moved file is removed only after a lock is back at the path.
 *
 * The one gap left: between B taking F away and putting it back, the path holds no lock, and any
 * writer arriving in between creates a lock of its own and gets in without ever seeing the stale one. The gap needs a crash (the original stale lock), a second writer breaking
 * it, and any writer arriving in that window. Then two writers are inside, and the first one's
 * release removes the other's lock.
 *
 * Also in the gap (inferred from reading): if B dies, or its `stat` of the moved copy throws,
 * after moving F aside, F stays under its `.stale-` name and the path holds no lock until F's
 * holder releases; that release finds nothing at the path and does nothing. If the holder releases
 * inside the gap, B puts back a lock nobody holds, and writes answer `conflict` until it is judged
 * stale (up to 10 seconds): availability only, never two writers.
 */
async function breakStaleLock(lockPath: string, judged: Stats): Promise<boolean> {
  const stalePath = join(dirname(lockPath), `.${basename(lockPath)}${STALE_MARK}${randomUUID()}`)
  try {
    // Asked once: after a pause, the path could hold another writer's fresh lock.
    await fs.rename(lockPath, stalePath)
  } catch (error) {
    // Windows refuses to move a file that another process has open: somebody is at the lock.
    const refused = process.platform === 'win32' && REFUSED.has(errorCode(error) ?? '')
    if (refused && Date.now() - judged.mtimeMs < STUCK_LOCK_MS) return false
    // Another writer broke it first: the path is free or holds its fresh lock; create decides.
    if (errorCode(error) !== 'ENOENT') throw error
    return createLock(lockPath)
  }
  let taken: Stats
  try {
    taken = await stat(stalePath)
  } catch (error) {
    // The lock holder's sweep removed the moved copy meanwhile: the lock is busy.
    if (errorCode(error) !== 'ENOENT') throw error
    return false
  }
  if (taken.dev === judged.dev && taken.ino === judged.ino && taken.mtimeMs === judged.mtimeMs) {
    await removeQuietly(stalePath)
    return createLock(lockPath)
  }
  try {
    // `link` never replaces: if the path was taken meanwhile, the lock is not put back over it.
    await fs.link(stalePath, lockPath)
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      // No hard links here (FAT, exFAT, some FUSE and SMB mounts) or another device: the moved
      // file is the only copy of the live lock, so a lock is made at the path before it goes.
      // The exclusive create never replaces a lock another writer made meanwhile. If it fails
      // too, the moved file stays and the write fails.
      await createLock(lockPath)
    }
  }
  await removeQuietly(stalePath)
  return false
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
}

/**
 * Remove this document's temporary files, and the copies of a lock that a breaker died before
 * removing, once they are old. Call while holding the lock.
 */
async function sweepStaleTemps(dir: string, key: string): Promise<void> {
  const prefix = `.${key}.`
  const movedLockPrefix = `.${key}${LOCK_SUFFIX}${STALE_MARK}`
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    if (!name.endsWith('.tmp') && !name.startsWith(movedLockPrefix)) continue
    try {
      // Asked once each: waiting for every one of them could outlast the lock.
      const info = await fs.lstat(join(dir, name))
      if (Date.now() - info.mtimeMs >= STALE_TEMP_MS) await fs.unlink(join(dir, name))
    } catch {
      // Gone already, or not ours to remove: the sweep is best effort.
    }
  }
}

/** Flush the folder so the rename survives a power loss. Best effort: some platforms refuse. */
async function syncFolder(dir: string): Promise<void> {
  try {
    // Asked once: where a folder cannot be opened, every write would wait for nothing.
    const handle = await fs.open(dir, constants.O_RDONLY)
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Not supported here.
  }
}

/** Write the bytes to a new file beside the target, flushed to disk. */
async function writeTemp(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * A storage adapter over a folder of files: each instance document is `<dir>/<name>.json`. It is
 * meant for local development, tests and a document shipped with a deploy, on one machine. The
 * version of a document is the SHA-256 of its bytes (lowercase hex). A file over `maxBytes` is
 * never read past the cap, so its version is `oversize:<bytes>` instead, in a listing and in a
 * read: a read of it answers `unchanged` when `ifNoneMatch` is that version and `tooLarge`
 * otherwise (a content hash from an earlier full read cannot be confirmed without reading the
 * file past the cap).
 *
 * A write takes `<name>.json.lock` with an exclusive create, checks the current version, writes a
 * temporary file and renames it over the document, so a reader sees the old file or the new one and
 * two writers holding the same version cannot both win. Exclusive create is not reliable on network
 * file systems such as NFS.
 */
export function file(options: FileAdapterOptions): IStorageAdapter {
  const dir = resolve(options.dir)

  return {
    capabilities: { conditionalWrites: true },

    async read(key, readOptions?: ReadOptions): Promise<ReadResult> {
      // A caller that passes no options gets the same `failed` as one that passes a bad limit.
      const { ifNoneMatch, maxBytes } = readOptions ?? {}
      try {
        if (!isAcceptedKey(key) || !isValidLimit(maxBytes)) return storageFailure('failed')
        const rootFailure = await checkRoot(dir)
        if (rootFailure !== null) return rootFailure
        const path = join(dir, key)
        let size: number
        try {
          const info = await lstat(path)
          // A link, a folder or a device is not a document.
          if (!info.isFile()) return storageFailure('failed')
          size = info.size
        } catch (error) {
          return errorCode(error) === 'ENOENT'
            ? storageFailure('notFound')
            : storageFailure(kindOf(error))
        }
        if (size > maxBytes) {
          // Past the cap the file is never read, so no content hash can be computed: the version
          // is the one a listing under this cap reports, and only that answers `unchanged`.
          const version = oversizeVersion(size)
          return version === ifNoneMatch
            ? { ok: true, status: 'unchanged', version }
            : storageFailure('tooLarge')
        }
        let bytes: Uint8Array
        try {
          const read = await readRegularFile(path, maxBytes + 1)
          if (read === null) return storageFailure('failed')
          bytes = read
        } catch (error) {
          return errorCode(error) === 'ENOENT'
            ? storageFailure('notFound')
            : storageFailure(kindOf(error))
        }
        // The file may have grown between the stat and the read.
        if (bytes.length > maxBytes) {
          const version = oversizeVersion(bytes.length)
          return version === ifNoneMatch
            ? { ok: true, status: 'unchanged', version }
            : storageFailure('tooLarge')
        }
        const version = configVersion(bytes)
        if (version === ifNoneMatch) return { ok: true, status: 'unchanged', version }
        return { ok: true, status: 'found', bytes, version }
      } catch {
        return storageFailure('failed')
      }
    },

    async write(key, bytes, ifMatch): Promise<WriteResult> {
      if (!isAcceptedKey(key)) return storageFailure('failed')
      const rootFailure = await checkRoot(dir)
      if (rootFailure !== null) return rootFailure
      const path = join(dir, key)
      const lockPath = `${path}${LOCK_SUFFIX}`
      const tempPath = join(dir, `.${key}.${randomUUID()}.tmp`)
      let holdsLock = false
      try {
        holdsLock = await acquireLock(lockPath)
        if (!holdsLock) return storageFailure('conflict')
        const current = await currentVersion(path)
        const matches = ifMatch === undefined ? current === null : current === ifMatch
        if (!matches) return storageFailure('conflict')
        await sweepStaleTemps(dir, key)
        await writeTemp(tempPath, bytes)
        await rename(tempPath, path)
        await syncFolder(dir)
        return { ok: true, version: configVersion(bytes) }
      } catch (error) {
        return storageFailure(kindOf(error))
      } finally {
        await removeQuietly(tempPath).catch(() => undefined)
        if (holdsLock) await removeQuietly(lockPath).catch(() => undefined)
      }
    },

    async list(prefix, { maxBytes = Infinity }: ListOptions = {}): Promise<ListResult> {
      try {
        if (prefix !== '') return storageFailure('failed')
        if (maxBytes !== Infinity && !isValidLimit(maxBytes)) return storageFailure('failed')
        const rootFailure = await checkRoot(dir)
        if (rootFailure !== null) return rootFailure
        const dirents = await fs.readdir(dir, { withFileTypes: true })
        const entries: ListEntry[] = []
        const skipped: string[] = []
        for (const dirent of dirents) {
          if (instanceNameFromKey(dirent.name) === null) continue
          // Anything that is not a regular file (a link, a folder, a device) is reported, never followed.
          if (!dirent.isFile()) {
            skipped.push(dirent.name)
            continue
          }
          try {
            const version = await listedVersion(join(dir, dirent.name), maxBytes)
            if (version === null) skipped.push(dirent.name)
            else entries.push({ key: dirent.name, version })
          } catch (error) {
            if (errorCode(error) !== 'ENOENT') throw error
          }
        }
        return { ok: true, entries, ...(skipped.length === 0 ? {} : { skipped }) }
      } catch (error) {
        return storageFailure(kindOf(error))
      }
    },
  }
}
