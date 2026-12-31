import { RefusedError } from '../errors.js'
import { ARCHIVE, INDEX, activeInstancesOf, isTree, readOldJson } from './old-json.js'
import { readOldInstance, type OldInstance } from './old-format.js'
import type { OldSource } from './source.js'

/** One old instance read from the source. */
export interface ReadInstance {
  readonly old: OldInstance
  /** Why its `archive.json` could not be read, so its archived experiments are unknown. */
  readonly archiveProblem?: string
}

/** An instance that is, or should be, in the old store and cannot be read (a fixed sentence). */
export interface UnreadableInstance {
  readonly folder: string
  readonly code: 'INDEX_UNREADABLE' | 'INSTANCE_MISSING'
  readonly reason: string
}

/** A part of a folder copy that the import does not read. */
export interface Unread {
  readonly path: string
  readonly kind: 'experimentFolder' | 'link'
  /** The old instance it is in, when it is in one. */
  readonly instance: string | undefined
}

/** Everything the old store held that the import understands. */
export interface OldStore {
  /** The name of every old instance, read or not, in order: the new names are made from all. */
  readonly folders: readonly string[]
  /** In the order of their folder names. */
  readonly instances: readonly ReadInstance[]
  /** In the order of their folder names. */
  readonly unreadable: readonly UnreadableInstance[]
  /** In the order of their paths; only a folder copy has any. */
  readonly unread: readonly Unread[]
}

const WRONG_OR_INCOMPLETE =
  'the folder, bucket or prefix is wrong, or the copy is incomplete: nothing was imported'

const MISSING = `the copy is incomplete (a disk that ignores case also keeps only one of two names such as 'Paywall' and 'paywall')`

/** The index at the root, which every old store has: the instances with a live experiment. */
async function readRoot(source: OldSource): Promise<readonly string[]> {
  const root = await readOldJson(source, INDEX)
  const active = root !== undefined && 'value' in root ? activeInstancesOf(root.value) : undefined
  if (active === undefined) {
    throw new RefusedError(
      `the old store has no readable ${INDEX} at its root listing activeInstances: ${WRONG_OR_INCOMPLETE}`,
    )
  }
  return active
}

/**
 * Folders that hold files an instance leaves (an archive, or variation files) but no index. A file
 * inside a folder that has an index belongs to that instance.
 */
function withoutIndex(keys: readonly string[], folders: readonly string[]): string[] {
  const known = new Set(folders)
  return keys.flatMap((key) => {
    const parts = key.split('/')
    const belongs =
      (parts.length === 2 && parts[1] === ARCHIVE) ||
      (parts.length === 3 && key.endsWith('.json') && parts[2] !== INDEX)
    const inside = parts.some((_, i) => i > 0 && known.has(parts.slice(0, i).join('/')))
    return belongs && !inside ? [parts[0] as string] : []
  })
}

/**
 * The links of a folder copy, and the folders with experiment files that neither `index.json` nor
 * `archive.json` lists. An instance whose files cannot be read is not judged: that stops the run.
 */
function unreadOf(
  keys: readonly string[],
  links: readonly string[],
  folders: readonly string[],
  instances: readonly ReadInstance[],
): Unread[] {
  // The longest instance name a path starts with: an instance name may hold '/'.
  const inside = (path: string): string | undefined =>
    folders.filter((folder) => path.startsWith(`${folder}/`)).sort((a, b) => b.length - a.length)[0]
  const found = new Map<string, Unread>()
  for (const key of keys.filter((one) => one.endsWith('.json'))) {
    const instance = inside(key)
    const read = instances.find((one) => one.old.folder === instance)
    if (instance === undefined || read === undefined || read.archiveProblem !== undefined) continue
    const rest = key.slice(instance.length + 1)
    const listed = [...read.old.experiments, ...read.old.unreadable]
    if (!rest.includes('/') || listed.some((one) => rest.startsWith(`${one.key}/`))) continue
    const path = `${instance}/${rest.slice(0, rest.lastIndexOf('/'))}`
    found.set(path, { path, kind: 'experimentFolder', instance })
  }
  for (const path of links) found.set(path, { path, kind: 'link', instance: inside(path) })
  return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** Why the archive of an instance cannot be used, or the value it holds. */
async function readArchive(
  source: OldSource,
  folder: string,
): Promise<{ readonly value?: unknown; readonly problem?: string }> {
  const archive = await readOldJson(source, `${folder}/${ARCHIVE}`)
  if (archive === undefined) return {}
  if (!('value' in archive)) return { problem: archive.reason }
  if (!isTree(archive.value) || !isTree(archive.value.experiments)) {
    return { problem: `${folder}/${ARCHIVE} does not hold experiments` }
  }
  const { instanceName } = archive.value
  if (typeof instanceName === 'string' && instanceName !== folder) {
    return { problem: `${folder}/${ARCHIVE} belongs to another instance: ${MISSING}` }
  }
  return { value: archive.value }
}

/** The instance in `folder`, or why it cannot be read. */
async function readInstance(
  source: OldSource,
  folder: string,
): Promise<ReadInstance | UnreadableInstance> {
  const refuse = (reason: string): UnreadableInstance => ({
    folder,
    code: 'INDEX_UNREADABLE',
    reason,
  })
  const index = await readOldJson(source, `${folder}/${INDEX}`)
  if (index === undefined) return refuse(`${INDEX} could not be read`)
  if (!('value' in index)) return refuse(index.reason)
  if (!isTree(index.value) || !isTree(index.value.experiments)) {
    return refuse(`${INDEX} does not hold an instance`)
  }
  const { instanceName } = index.value
  if (typeof instanceName === 'string' && instanceName !== folder) {
    return refuse(`${INDEX} belongs to another instance: ${MISSING}`)
  }
  const archive = await readArchive(source, folder)
  return {
    old: readOldInstance(folder, index.value, archive.value),
    ...(archive.problem === undefined ? {} : { archiveProblem: archive.problem }),
  }
}

/**
 * Read every old instance from the source. An instance is a folder holding `index.json`, and it
 * may hold `archive.json` for the archived experiments; the variation files under each experiment's
 * folder repeat what the index holds, and the old library served from the index, so they are not
 * read. Nothing may go missing quietly: a source with no root index or no instance is refused, and
 * an instance the root index lists, or that left other files behind, without an `index.json` is
 * listed as unreadable. Only `list` and `read` are used.
 *
 * The listing and the root index give every instance name. The files of an instance are read only
 * when `wanted` says so; the others appear in `folders` alone.
 */
export async function readOldStore(
  source: OldSource,
  wanted: (folder: string) => boolean = () => true,
): Promise<OldStore> {
  const keys = await source.list()
  const active = await readRoot(source)
  const folders = keys
    .filter((key) => key.endsWith(`/${INDEX}`))
    .map((key) => key.slice(0, key.length - INDEX.length - 1))
    .filter((folder) => folder !== '')
    .sort()
  if (folders.length === 0) {
    throw new RefusedError(`no folder with an ${INDEX} was found: ${WRONG_OR_INCOMPLETE}`)
  }
  const instances: ReadInstance[] = []
  const unreadable: UnreadableInstance[] = []
  for (const folder of folders.filter(wanted)) {
    const read = await readInstance(source, folder)
    if ('old' in read) instances.push(read)
    else unreadable.push(read)
  }
  const listed = new Set(active.filter((name) => !folders.includes(name)))
  const missing = [...new Set([...listed, ...withoutIndex(keys, folders)])].sort()
  for (const folder of missing.filter(wanted)) {
    const why = listed.has(folder)
      ? `the index at the root lists it as live and there is no ${folder}/${INDEX}`
      : `it has files and no ${INDEX}; it may be something else in the same bucket, such as the new store`
    unreadable.push({ folder, code: 'INSTANCE_MISSING', reason: `${why}: ${MISSING}` })
  }
  unreadable.sort((a, b) => (a.folder < b.folder ? -1 : 1))
  const every = [...folders, ...missing].sort()
  const links = await source.links?.()
  const unread = links === undefined ? [] : unreadOf(keys, links, every, instances)
  return { folders: every, instances, unreadable, unread }
}
