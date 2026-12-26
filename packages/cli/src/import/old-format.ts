import type { JsonValue } from 'openchameleon'

/** One arm of an old experiment: the control or a variation. */
export interface OldArm {
  readonly name: string
  readonly id: string
  /** The `${name}-${id}` string the old library used for it, and applications stored. */
  readonly key: string
  readonly data: JsonValue
}

/** A span an old experiment spent live or archived, in milliseconds since the epoch. */
export interface OldPeriod {
  readonly start: number
  /** `null` while the span is still open. */
  readonly end: number | null
}

/** One experiment of an old instance, read out of `index.json` or `archive.json`. */
export interface OldExperiment {
  /** The `${name}-${id}` string the old index filed it under. */
  readonly key: string
  /** The free-text title. */
  readonly name: string
  readonly id: string
  readonly control: OldArm
  readonly variations: readonly OldArm[]
  /** The stored percentages, whatever they were (empty, or not matching the arms, meant equal). */
  readonly splits: readonly unknown[]
  /** Arm key to locale to the old `{ path: translated text }` map (`default` is skipped later). */
  readonly translations: Readonly<
    Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
  >
  /** Arm key to locale to what the old library served for that locale (`null`: nothing). */
  readonly served: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>
  readonly createdAt: number | undefined
  readonly activatedAt: number | undefined
  readonly archivedAt: number | undefined
  readonly activations: readonly OldPeriod[]
  readonly archivals: readonly OldPeriod[]
  /** True when it was filed in `archive.json`. */
  readonly inArchive: boolean
}

/** An experiment record that could not be read; `reason` is fixed text, never taken from the file. */
export interface UnreadableExperiment {
  readonly key: string
  readonly inArchive: boolean
  readonly reason: string
}

/** One old instance: the folder it lived in, and what its two index files held. */
export interface OldInstance {
  readonly folder: string
  /** The `name-id` string of the live experiment, or `null`. */
  readonly activeKey: string | null
  readonly hasTemplate: boolean
  /** True when every leaf of the template is blank (`''`, `0`, `false`, `null`, `[]` or `{}`). */
  readonly templateIsBlank: boolean
  /**
   * The seed the old library hashed with: the stored `hashSeed`, or 1 when none is stored. The old
   * hash used any number as a 32-bit value, so a finite one is that value; `null` when the stored
   * value is not a finite number, so it cannot be copied.
   */
  readonly seed: number | null
  readonly experiments: readonly OldExperiment[]
  readonly unreadable: readonly UnreadableExperiment[]
}

type Tree = Record<string, unknown>

const isTree = (value: unknown): value is Tree =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Text or a number the old library accepted as a name or an id, as text; `undefined` when it is neither. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return String(value)
  return undefined
}

function msOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function armOf(value: unknown): OldArm | undefined {
  if (!isTree(value)) return undefined
  const name = textOf(value.name)
  const id = textOf(value.id)
  if (name === undefined || id === undefined || !('data' in value) || value.data === undefined) {
    return undefined
  }
  return { name, id, key: `${name}-${id}`, data: value.data as JsonValue }
}

/** A `{ "startMs": endMs | null }` map as periods, oldest first; entries that are not numbers are dropped. */
function periodsOf(map: unknown): OldPeriod[] {
  if (!isTree(map)) return []
  const periods: OldPeriod[] = []
  for (const [start, end] of Object.entries(map)) {
    const startMs = Number(start)
    if (!Number.isFinite(startMs)) continue
    const endMs = end === null ? null : msOf(end)
    if (endMs === undefined) continue
    periods.push({ start: startMs, end: endMs })
  }
  return periods.sort((a, b) => a.start - b.start)
}

function translationsOf(map: unknown): OldExperiment['translations'] {
  const out: Record<string, Record<string, Record<string, unknown>>> = {}
  if (!isTree(map)) return out
  for (const [armKey, byLocale] of Object.entries(map)) {
    if (!isTree(byLocale)) continue
    const locales: Record<string, Record<string, unknown>> = {}
    for (const [locale, paths] of Object.entries(byLocale)) {
      if (isTree(paths)) locales[locale] = paths
    }
    out[armKey] = locales
  }
  return out
}

/** The old library served `translatedVariationsMap[arm][locale].data`, and nothing for a falsy one. */
function servedOf(map: unknown): OldExperiment['served'] {
  const out: Record<string, Record<string, JsonValue>> = {}
  if (!isTree(map)) return out
  for (const [armKey, byLocale] of Object.entries(map)) {
    if (!isTree(byLocale)) continue
    const locales: Record<string, JsonValue> = {}
    for (const [locale, arm] of Object.entries(byLocale)) {
      if (isTree(arm)) locales[locale] = (arm.data || null) as JsonValue
    }
    out[armKey] = locales
  }
  return out
}

function seedOf(index: Tree): number | null {
  if (!Object.hasOwn(index, 'hashSeed')) return 1
  const seed = index.hashSeed
  return typeof seed === 'number' && Number.isFinite(seed) ? seed >>> 0 : null
}

const UNREADABLE =
  'the record does not have the old format: it needs a name, an id, a control and variations'

function experimentOf(
  key: string,
  value: unknown,
  inArchive: boolean,
): OldExperiment | UnreadableExperiment {
  if (!isTree(value)) return { key, inArchive, reason: UNREADABLE }
  const name = textOf(value.name)
  const id = textOf(value.id)
  const control = armOf(value.control)
  const variations = Array.isArray(value.variations)
    ? (value.variations as unknown[]).map(armOf)
    : []
  if (
    name === undefined ||
    id === undefined ||
    control === undefined ||
    variations.length === 0 ||
    variations.some((arm) => arm === undefined)
  ) {
    return { key, inArchive, reason: UNREADABLE }
  }
  return {
    key,
    name,
    id,
    control,
    variations: variations as OldArm[],
    splits: Array.isArray(value.splits) ? (value.splits as unknown[]) : [],
    translations: translationsOf(value.translationsMap),
    served: servedOf(value.translatedVariationsMap),
    createdAt: msOf(value.createdAt),
    activatedAt: msOf(value.activatedAt),
    archivedAt: msOf(value.archivedAt),
    activations: periodsOf(value.activatedDeactivatedAtMap),
    archivals: periodsOf(value.archivedUnarchivedAtMap),
    inArchive,
  }
}

function leavesAreBlank(value: unknown): boolean {
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const node = stack.pop()
    if (Array.isArray(node)) {
      if (node.length > 0) return false
    } else if (isTree(node)) {
      stack.push(...Object.values(node))
    } else if (node !== '' && node !== 0 && node !== false && node !== null) {
      return false
    }
  }
  return true
}

/**
 * Read one old instance from the parsed `index.json` and, when there is one, `archive.json`. An
 * experiment that cannot be read is listed in `unreadable` with a fixed reason; nothing from the
 * file is copied into a message. Throws `TypeError` when `index` is not an object at all.
 */
export function readOldInstance(folder: string, index: unknown, archive: unknown): OldInstance {
  if (!isTree(index)) throw new TypeError('index.json does not hold an object')
  const experiments: OldExperiment[] = []
  const unreadable: UnreadableExperiment[] = []
  const take = (record: unknown, inArchive: boolean): void => {
    if (!isTree(record) || !isTree(record.experiments)) return
    for (const [key, value] of Object.entries(record.experiments)) {
      const read = experimentOf(key, value, inArchive)
      if ('reason' in read) unreadable.push(read)
      else experiments.push(read)
    }
  }
  take(index, false)
  take(archive, true)
  return {
    folder,
    activeKey: typeof index.activeExperiment === 'string' ? index.activeExperiment : null,
    hasTemplate: index.template !== undefined && index.template !== null,
    templateIsBlank: index.template !== undefined && leavesAreBlank(index.template),
    seed: seedOf(index),
    experiments,
    unreadable,
  }
}
