/**
 * The old side of the proof, read from the old store's own JSON and nothing else: which experiment
 * each instance served, with its seed, its arms in order, its table and its finished translations.
 * It shares no parsing with the converter, so an instance or a value the converter drops or changes
 * is still here to be compared.
 */
import { INDEX, activeInstancesOf, isTree, readOldJson } from './old-json.js'
import type { OldSource } from './source.js'

export interface OldLive {
  /** As stored: absent means 1, and the old hash took any number. */
  readonly seed: unknown
  readonly splits: readonly unknown[]
  /** Control first, each with the `name-id` its translations are filed under. */
  readonly arms: readonly { readonly key: string; readonly data: unknown }[]
  /** `translatedVariationsMap`: arm `name-id` to locale to the stored translated arm. */
  readonly translated: unknown
}

export interface Expected {
  readonly folder: string
  /** The name-id it served; `undefined` when the index cannot be read. */
  readonly key: string | undefined
  /** `undefined` when what it served cannot be read. */
  readonly live: OldLive | undefined
}

/** `undefined` when the instance served nothing. */
function expectedOf(folder: string, index: unknown): Expected | undefined {
  if (!isTree(index) || !isTree(index.experiments)) {
    return { folder, key: undefined, live: undefined }
  }
  const { activeExperiment, experiments } = index
  if (typeof activeExperiment !== 'string' || !Object.hasOwn(experiments, activeExperiment)) {
    return undefined
  }
  const record = experiments[activeExperiment]
  if (!isTree(record) || !isTree(record.control) || !Array.isArray(record.variations)) {
    return { folder, key: activeExperiment, live: undefined }
  }
  const arms = [record.control, ...(record.variations as unknown[])].map((arm) => {
    const one = isTree(arm) ? arm : {}
    return { key: `${String(one.name)}-${String(one.id)}`, data: one.data }
  })
  return {
    folder,
    key: activeExperiment,
    live: {
      seed: Object.hasOwn(index, 'hashSeed') ? index.hashSeed : 1,
      splits: Array.isArray(record.splits) ? (record.splits as unknown[]) : [],
      arms,
      translated: record.translatedVariationsMap,
    },
  }
}

export interface OldServed {
  /** Every instance that served an experiment, or may have. */
  readonly expected: readonly Expected[]
  /** Instances the root index lists as live whose own index names no live experiment. */
  readonly idle: readonly string[]
}

/** Reads those the root index lists and every folder with an `index.json`, of the `wanted` ones. */
export async function readOldLive(
  source: OldSource,
  wanted: (folder: string) => boolean = () => true,
): Promise<OldServed> {
  const keys = await source.list()
  const root = await readOldJson(source, INDEX)
  const listed = root !== undefined && 'value' in root ? activeInstancesOf(root.value) : undefined
  const active = new Set(listed)
  const folders = new Set([
    ...active,
    ...keys
      .filter((key) => key.endsWith(`/${INDEX}`))
      .map((key) => key.slice(0, -INDEX.length - 1)),
  ])
  const found: Expected[] = []
  const idle: string[] = []
  for (const folder of [...folders].filter(wanted).sort()) {
    const index = await readOldJson(source, `${folder}/${INDEX}`)
    const one =
      index !== undefined && 'value' in index
        ? expectedOf(folder, index.value)
        : { folder, key: undefined, live: undefined }
    if (one !== undefined) found.push(one)
    else if (active.has(folder)) idle.push(folder)
  }
  return { expected: found, idle }
}
