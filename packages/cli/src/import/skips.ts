import type { ReadInstance } from './read-old.js'

/** What `--skip` names: whole instances, and single experiments as `<instance>/<name-id>`. */
export function skipsOf(
  values: readonly string[],
  folders: ReadonlySet<string>,
  instances: readonly ReadInstance[],
): {
  readonly instances: ReadonlySet<string>
  readonly experiments: ReadonlyMap<string, ReadonlySet<string>>
  readonly notes: readonly string[]
} {
  const whole = new Set<string>()
  const single = new Map<string, Set<string>>()
  const notes: string[] = []
  for (const value of new Set(values)) {
    const slash = value.indexOf('/')
    const folder = value.slice(0, slash)
    const key = value.slice(slash + 1)
    if (folders.has(value)) {
      whole.add(value)
    } else if (slash < 0 || !folders.has(folder)) {
      notes.push(`--skip names an instance the old store does not have: '${value}'`)
      continue
    } else {
      const old = instances.find((one) => one.old.folder === folder)?.old
      if (![...(old?.experiments ?? []), ...(old?.unreadable ?? [])].some((e) => e.key === key)) {
        notes.push(`--skip names an experiment the old store does not have: '${value}'`)
        continue
      }
      single.set(folder, (single.get(folder) ?? new Set()).add(key))
    }
    notes.push(`left out on purpose (--skip): '${value}'`)
  }
  return { instances: whole, experiments: single, notes }
}
