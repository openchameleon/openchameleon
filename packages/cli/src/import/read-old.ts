import { OldFileTooLarge, type OldSource } from './source.js'
import { readOldInstance, type OldInstance } from './old-format.js'

const INDEX = 'index.json'
const ARCHIVE = 'archive.json'

/** One old instance read from the source, with notes about files that could not be read. */
export interface ReadInstance {
  readonly old: OldInstance
  readonly warnings: readonly string[]
}

/** A folder that looked like an old instance but could not be read, and why (a fixed sentence). */
export interface UnreadableInstance {
  readonly folder: string
  readonly reason: string
}

/** Everything the old store held that the import understands. */
export interface OldStore {
  /** In the order of their folder names. */
  readonly instances: readonly ReadInstance[]
  readonly unreadable: readonly UnreadableInstance[]
  /** Notes about the store as a whole. */
  readonly notes: readonly string[]
}

type Parsed = { readonly ok: true; readonly value: unknown } | { readonly reason: string }

async function readJson(source: OldSource, key: string): Promise<Parsed | undefined> {
  let bytes
  try {
    bytes = await source.read(key)
  } catch (error) {
    if (error instanceof OldFileTooLarge) return { reason: `${key} is over the size limit` }
    throw error
  }
  if (bytes === undefined) return undefined
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { reason: `${key} is not valid UTF-8` }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { reason: `${key} is not valid JSON` }
  }
}

/**
 * Read every old instance from the source. An instance is a folder holding `index.json`, and it
 * may hold `archive.json` for the archived experiments; the variation files under each experiment's
 * folder repeat what the index holds, and the old library served from the index, so they are not
 * read. The index at the root of the bucket lists the live instances, which each instance's own
 * index already says, so it is not read either. Only `list` and `read` are used.
 */
export async function readOldStore(source: OldSource): Promise<OldStore> {
  const keys = new Set(await source.list())
  const folders = [...keys]
    .filter((key) => key.endsWith(`/${INDEX}`))
    .map((key) => key.slice(0, key.length - INDEX.length - 1))
    .filter((folder) => folder !== '')
    .sort()
  const instances: ReadInstance[] = []
  const unreadable: UnreadableInstance[] = []
  for (const folder of folders) {
    const index = await readJson(source, `${folder}/${INDEX}`)
    if (index === undefined || !('ok' in index)) {
      unreadable.push({ folder, reason: index?.reason ?? `${INDEX} could not be read` })
      continue
    }
    const warnings: string[] = []
    const archive = await readJson(source, `${folder}/${ARCHIVE}`)
    let archived: unknown
    if (archive !== undefined && 'ok' in archive) archived = archive.value
    else if (archive !== undefined) {
      warnings.push(`${archive.reason}: the archived experiments of this instance are not imported`)
    }
    try {
      instances.push({ old: readOldInstance(folder, index.value, archived), warnings })
    } catch {
      unreadable.push({ folder, reason: `${INDEX} does not hold an object` })
    }
  }
  const notes: string[] = []
  const withIndex = new Set(folders)
  const orphans = [...keys].filter(
    (key) =>
      key.endsWith(`/${ARCHIVE}`) && !withIndex.has(key.slice(0, key.length - ARCHIVE.length - 1)),
  )
  if (orphans.length > 0) {
    notes.push(
      `${orphans.length} folder${orphans.length === 1 ? ' has' : 's have'} an ${ARCHIVE} but no ${INDEX} and ${orphans.length === 1 ? 'was' : 'were'} not read`,
    )
  }
  if (folders.length === 0)
    notes.push(`no folder with an ${INDEX} was found: is this the old bucket?`)
  return { instances, unreadable, notes }
}
