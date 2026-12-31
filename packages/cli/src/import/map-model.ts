/**
 * What the map holds: every instance, experiment and arm, old names beside new. It is what the JSON
 * file says, what the CSV file is written from, and what `--only` adds to.
 */
import { isTree } from './old-json.js'
import type { Report, Status } from './report.js'

export interface MapArm {
  /** The `name-id` string the old library used. */
  readonly oldComposite: string
  readonly oldId: string
  readonly oldName: string
  readonly newName: string
}

export interface MapExperiment {
  readonly oldComposite: string
  readonly oldId: string | null
  readonly oldName: string | null
  readonly newName: string | null
  readonly status: Status
  readonly seed: number | null
  readonly counts: readonly number[] | null
  readonly shares: string | null
  readonly arms: readonly MapArm[]
}

export interface MapInstance {
  readonly oldName: string
  readonly newName: string | null
  readonly status: Status
  readonly experiments: readonly MapExperiment[]
}

/** The store the documents go to. */
export interface MapTarget {
  readonly bucket: string
  readonly prefix: string
  readonly endpoint?: string
}

/** The old store a map was made from and the store it was made for. */
export interface MapStores {
  /** As the report names it. */
  readonly source: Report['source']
  readonly target: MapTarget
}

export interface ImportMap extends MapStores {
  readonly instances: readonly MapInstance[]
}

export function mapOf({ source, target }: MapStores, instances: Report['instances']): ImportMap {
  return {
    source,
    target,
    instances: instances.map((instance) => ({
      oldName: instance.oldName,
      newName: instance.newName,
      status: instance.status,
      experiments: instance.experiments.map((experiment) => ({
        oldComposite: experiment.oldKey,
        oldId: experiment.oldId,
        oldName: experiment.oldName,
        newName: experiment.newName,
        status: experiment.status,
        seed: experiment.seed,
        counts: experiment.counts,
        shares: experiment.shares,
        arms: experiment.arms.map((arm) => ({
          oldComposite: arm.oldKey,
          oldId: arm.oldId,
          oldName: arm.oldName,
          newName: arm.newName,
        })),
      })),
    })),
  }
}

type Check = (value: unknown) => boolean

const text: Check = (value) => typeof value === 'string'
const number: Check = (value) => typeof value === 'number'
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value)
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check)
const shaped =
  (fields: Readonly<Record<string, Check>>): Check =>
  (value) =>
    isTree(value) && Object.entries(fields).every(([name, check]) => check(value[name]))

const ARM = shaped({ oldComposite: text, oldId: text, oldName: text, newName: text })
const EXPERIMENT = shaped({
  oldComposite: text,
  oldId: orNull(text),
  oldName: orNull(text),
  newName: orNull(text),
  status: text,
  seed: orNull(number),
  counts: orNull(listOf(number)),
  shares: orNull(text),
  arms: listOf(ARM),
})
const INSTANCE = shaped({
  oldName: text,
  newName: orNull(text),
  status: text,
  experiments: listOf(EXPERIMENT),
})
const MAP = shaped({ source: isTree, target: isTree, instances: listOf(INSTANCE) })

/** The map a JSON file holds, or `undefined` when it holds none. */
export function parseMap(json: string): ImportMap | undefined {
  try {
    const value: unknown = JSON.parse(json)
    return MAP(value) ? (value as ImportMap) : undefined
  } catch {
    return undefined
  }
}

const isImported = ({ status }: { readonly status: Status }): boolean =>
  status === 'created' || status === 'alreadyImported'

/** Whether an entry says something of its instance is in the new store. */
const holds = (entry: MapInstance): boolean =>
  isImported(entry) || entry.experiments.some(isImported)

/** The new name under which the map says each old instance is in the new store. */
export const namesIn = ({ instances }: ImportMap): ReadonlyMap<string, string> =>
  new Map(
    instances.flatMap((one) =>
      holds(one) && one.newName !== null ? [[one.oldName, one.newName] as const] : [],
    ),
  )

const same = (a: MapExperiment, b: MapExperiment): boolean =>
  a.oldComposite === b.oldComposite && a.newName === b.newName

interface Added {
  readonly entry: MapInstance
  /** What became of each earlier imported experiment the run did not import. */
  readonly notes: readonly string[]
}

/**
 * The entry after a run: the run's, and each experiment imported earlier that this run did not
 * import. One whose new name the run now gives to another is dropped, since the store holds the
 * other under it. Each of both is named in a note.
 */
function addEntry(earlier: MapInstance, later: MapInstance): Added {
  const now = later.experiments.filter(isImported)
  const notes: string[] = []
  const kept: MapExperiment[] = []
  for (const row of earlier.experiments.filter(isImported)) {
    if (now.some((one) => same(one, row))) continue
    const taken = now.find((one) => one.newName === row.newName)
    const named = `'${earlier.oldName}' experiment '${row.oldComposite}'`
    if (taken === undefined) {
      kept.push(row)
      notes.push(`kept in the map from an earlier import: ${named}`)
    } else {
      notes.push(
        `no longer in the map: ${named}, since the name '${row.newName}' is now that of '${taken.oldComposite}'`,
      )
    }
  }
  const experiments = [
    ...later.experiments.map((row) => kept.find((one) => same(one, row)) ?? row),
    ...kept.filter((row) => !later.experiments.some((one) => same(one, row))),
  ]
  // A run that imported nothing of the instance does not change what it is known by.
  const known = !holds(later) && holds(earlier) ? earlier : later
  const { newName, status } = known
  return { entry: { oldName: later.oldName, newName, status, experiments }, notes }
}

/** The order of a full import: the folders that could not be read first, then by old name. */
function order(a: MapInstance, b: MapInstance): number {
  const readable = Number(a.newName !== null) - Number(b.newName !== null)
  if (readable !== 0) return readable
  return a.oldName < b.oldName ? -1 : 1
}

/** `held`, its source kept, with the instances of `run` added, and what is to be said of them. */
export function addTo(
  held: ImportMap,
  run: ImportMap,
): { readonly map: ImportMap; readonly notes: readonly string[] } {
  const entries = new Map(held.instances.map((one) => [one.oldName, one]))
  const notes: string[] = []
  for (const one of run.instances) {
    const earlier = entries.get(one.oldName)
    const added = earlier === undefined ? { entry: one, notes: [] } : addEntry(earlier, one)
    entries.set(one.oldName, added.entry)
    notes.push(...added.notes)
  }
  const instances = [...entries.values()].sort(order)
  return { map: { source: held.source, target: run.target, instances }, notes }
}
