import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { StartupError } from 'openchameleon'

/**
 * The old bucket as the import sees it: a list of keys and a read. There is no write on this type,
 * so nothing built on it can change the old bucket; it is how the source is kept read-only by
 * construction rather than by care.
 */
export interface OldSource {
  /** Every key under the source's root, relative to it, with `/` between parts. */
  list(): Promise<readonly string[]>
  /** The bytes at `key`, or `undefined` when there is no such object. */
  read(key: string): Promise<Uint8Array | undefined>
  /** The symbolic links of a folder, which are never followed; a bucket has none. */
  links?(): Promise<readonly string[]>
}

/** The most one old file may hold: an old index keeps every experiment of an instance in memory. */
export const MOST_BYTES = 32 * 1024 * 1024

/** An old file over the limit; the import skips the instance it belongs to. */
export class OldFileTooLarge extends Error {
  readonly code = 'OLD_FILE_TOO_LARGE'
}

/**
 * A read-only view of a local folder, such as a copy made with `aws s3 sync`. Only regular files are
 * listed: a symbolic link or anything else is skipped, so the view never leaves the folder.
 */
export function sourceOfDirectory(directory: string): OldSource {
  const root = resolve(directory)
  const entries = async (wanted: 'isFile' | 'isSymbolicLink'): Promise<readonly string[]> => {
    let found
    try {
      found = await readdir(root, { recursive: true, withFileTypes: true })
    } catch {
      throw new StartupError('STORE_UNREACHABLE', 'the old folder could not be read')
    }
    return found
      .filter((entry) => entry[wanted]())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .sort()
  }
  return {
    list: () => entries('isFile'),
    links: () => entries('isSymbolicLink'),
    async read(key) {
      // A key is a file name or an instance name from the old store: it must not leave the folder.
      if (isAbsolute(key) || /(^|[/\\])\.\.([/\\]|$)/.test(key)) return undefined
      const path = join(root, ...key.split('/'))
      let info
      try {
        info = await lstat(path)
      } catch {
        return undefined
      }
      if (!info.isFile()) return undefined
      if (info.size > MOST_BYTES) throw new OldFileTooLarge('an old file is over the size limit')
      return new Uint8Array(await readFile(path))
    },
  }
}
