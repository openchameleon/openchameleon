import { UsageError } from '../errors.js'
import type { ReadInstance } from './read-old.js'

/** One record of an old instance: the same name-id can be filed in `index.json` and in `archive.json`. */
export const recordOf = (key: string, inArchive: boolean): string =>
  `${inArchive ? 'archive' : 'index'}:${key}`

/**
 * What `--skip` names: whole instances, and single records as `<instance>/<name-id>`. A value that
 * names nothing in the old store is a usage error.
 */
export function skipsOf(
  values: readonly string[],
  folders: ReadonlySet<string>,
  instances: readonly ReadInstance[],
): {
  readonly instances: ReadonlySet<string>
  /** Per instance, the records left out, as {@link recordOf} names them. */
  readonly records: ReadonlyMap<string, ReadonlySet<string>>
  readonly notes: readonly string[]
} {
  const whole = new Set<string>()
  const records = new Map<string, Set<string>>()
  const notes: string[] = []
  for (const value of new Set(values)) {
    if (folders.has(value)) {
      whole.add(value)
    } else {
      // An instance name may hold '/': the longest one the old store has, and the rest is the name-id.
      const [folder = ''] = [...folders]
        .filter((one) => value.startsWith(`${one}/`))
        .sort((a, b) => b.length - a.length)
      const key = value.slice(folder.length + 1)
      const old = instances.find((one) => one.old.folder === folder)?.old
      const found = [...(old?.experiments ?? []), ...(old?.unreadable ?? [])].filter(
        (one) => one.key === key,
      )
      if (found.length === 0) {
        throw new UsageError(`--skip names nothing in the old store: '${value}'`)
      }
      // Filed twice, only the archived copy is left out: the old library served the index.json one.
      const left = found.length > 1 ? found.filter((one) => one.inArchive) : found
      const held = records.get(folder) ?? new Set<string>()
      records.set(folder, held)
      for (const one of left) held.add(recordOf(one.key, one.inArchive))
    }
    notes.push(`left out on purpose (--skip): '${value}'`)
  }
  return { instances: whole, records, notes }
}
