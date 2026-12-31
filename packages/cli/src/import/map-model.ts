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

export interface ImportMap {
  /** The old store the map was made from, as the report names it. */
  readonly source: Report['source']
  readonly instances: readonly MapInstance[]
}

export function mapOf({ source, instances }: Pick<Report, 'source' | 'instances'>): ImportMap {
  return {
    source,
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
const MAP = shaped({ source: isTree, instances: listOf(INSTANCE) })

/** The map a JSON file holds, or `undefined` when it holds none. */
export function parseMap(json: string): ImportMap | undefined {
  try {
    const value: unknown = JSON.parse(json)
    return MAP(value) ? (value as ImportMap) : undefined
  } catch {
    return undefined
  }
}

/** The old names of the experiments an entry says are in the new store. */
const imported = ({ experiments }: MapInstance): readonly string[] =>
  experiments.flatMap(({ status, oldComposite }) =>
    status === 'created' || status === 'alreadyImported' ? [oldComposite] : [],
  )

/**
 * Whether a later entry may take an earlier one's place: not when it would forget that an experiment
 * is in the new store, as the entry of a run that was blocked or left it out would.
 */
function replaces(later: MapInstance, earlier: MapInstance): boolean {
  const kept = new Set(imported(later))
  return imported(earlier).every((one) => kept.has(one))
}

/** The order of a full import: the folders that could not be read first, then by old name. */
function order(a: MapInstance, b: MapInstance): number {
  const readable = Number(a.newName !== null) - Number(b.newName !== null)
  if (readable !== 0) return readable
  return a.oldName < b.oldName ? -1 : 1
}

/** `held` with the instances of `run` added, each in the place of its earlier entry. */
export function addTo(held: ImportMap, run: ImportMap): ImportMap {
  const entries = new Map(held.instances.map((one) => [one.oldName, one]))
  for (const one of run.instances) {
    const earlier = entries.get(one.oldName)
    if (earlier === undefined || replaces(one, earlier)) entries.set(one.oldName, one)
  }
  return { source: run.source, instances: [...entries.values()].sort(order) }
}
