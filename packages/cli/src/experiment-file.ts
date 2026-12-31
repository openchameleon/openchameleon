import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { ArmInput, JsonValue } from 'openchameleon'
import { RefusedError, UsageError } from './errors.js'

/** The experiment file `create` and `validate` read: one JSON document, checked for its shape. */
export interface ExperimentFile {
  readonly name: string
  readonly label?: string
  readonly notes?: { readonly [key: string]: string }
  readonly unit?: string
  readonly continueFrom?: string
  readonly control: ArmInput<JsonValue>
  readonly variations: readonly ArmInput<JsonValue>[]
  /** Left out with `continueFrom`: the split is the earlier experiment's. */
  readonly splits?: readonly number[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function refuse(message: string): never {
  throw new RefusedError(message)
}

function checkKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) refuse(`unknown field '${where}${key}'`)
  }
}

function text(value: Record<string, unknown>, key: string, where: string): string | undefined {
  const field = value[key]
  if (field !== undefined && typeof field !== 'string') refuse(`'${where}${key}' must be a string`)
  return field
}

function arm(value: unknown, where: string): ArmInput<JsonValue> {
  if (!isObject(value)) refuse(`'${where}' must be an object with a name and data`)
  checkKeys(value, ['name', 'data', 'locales'], `${where}.`)
  const name = text(value, 'name', `${where}.`)
  if (name === undefined) refuse(`'${where}.name' is required`)
  if (!('data' in value)) refuse(`'${where}.data' is required`)
  const { locales } = value
  if (locales !== undefined && !isObject(locales)) {
    refuse(`'${where}.locales' must be an object of locale tags to overlays`)
  }
  return {
    name,
    data: value.data as JsonValue,
    ...(locales === undefined ? {} : { locales: locales as Record<string, JsonValue> }),
  }
}

/** Check the shape of a parsed experiment file; the library checks every rule after this. */
export function checkExperimentFile(value: unknown): ExperimentFile {
  if (!isObject(value)) refuse('the file must hold a JSON object')
  checkKeys(
    value,
    ['name', 'label', 'notes', 'unit', 'control', 'variations', 'splits', 'continueFrom'],
    '',
  )
  const name = text(value, 'name', '')
  if (name === undefined) refuse("'name' is required")
  const label = text(value, 'label', '')
  const unit = text(value, 'unit', '')
  const { notes } = value
  if (notes !== undefined && !isObject(notes)) refuse("'notes' must be an object of names to texts")
  const continueFrom = text(value, 'continueFrom', '')
  if (continueFrom !== undefined && continueFrom === name) {
    refuse("'continueFrom' must name an earlier experiment, not the experiment itself")
  }
  if (value.control === undefined) refuse("'control' is required")
  const { variations, splits } = value
  if (!Array.isArray(variations)) refuse("'variations' is required and must be an array")
  // With continueFrom the library refuses any split given; without it one is required.
  if (continueFrom !== undefined) {
    if (splits !== undefined && !Array.isArray(splits)) {
      refuse("leave 'splits' out: with continueFrom it comes from the earlier experiment")
    }
  } else if (!Array.isArray(splits)) {
    refuse("'splits' is required and must be an array of percentages")
  }
  return {
    name,
    ...(label === undefined ? {} : { label }),
    ...(notes === undefined ? {} : { notes: notes as Record<string, string> }),
    ...(unit === undefined ? {} : { unit }),
    ...(continueFrom === undefined ? {} : { continueFrom }),
    control: arm(value.control, 'control'),
    variations: variations.map((entry: unknown, i) => arm(entry, `variations[${i}]`)),
    ...(splits === undefined ? {} : { splits: splits as number[] }),
  }
}

/** What `update` reads from a file: only the parts it changes. */
export interface UpdateFile {
  readonly control?: ArmInput<JsonValue>
  readonly variations?: readonly ArmInput<JsonValue>[]
  readonly splits?: readonly number[]
}

/** Check the shape of a parsed update file; the library checks every rule after this. */
export function checkUpdateFile(value: unknown): UpdateFile {
  if (!isObject(value)) refuse('the file must hold a JSON object')
  checkKeys(value, ['control', 'variations', 'splits'], '')
  const { control, variations, splits } = value
  if (control === undefined && variations === undefined && splits === undefined) {
    refuse("the file changes nothing: give 'control', 'variations' or 'splits'")
  }
  if (variations !== undefined && !Array.isArray(variations)) {
    refuse("'variations' must be an array")
  }
  if (splits !== undefined && !Array.isArray(splits)) {
    refuse("'splits' must be an array of percentages")
  }
  return {
    ...(control === undefined ? {} : { control: arm(control, 'control') }),
    ...(variations === undefined
      ? {}
      : {
          variations: (variations as unknown[]).map((entry, i) => arm(entry, `variations[${i}]`)),
        }),
    ...(splits === undefined ? {} : { splits: splits as number[] }),
  }
}

/** Read and parse a JSON file: one that cannot be read is a usage error, one that is not JSON is refused. Shared with `import`, which reads its defaults file this way. */
export async function readJson(cwd: string, argument: string): Promise<unknown> {
  let source: string
  try {
    source = await readFile(resolve(cwd, argument), 'utf8')
  } catch {
    throw new UsageError(`cannot read the file '${argument}'`)
  }
  try {
    return JSON.parse(source)
  } catch {
    throw new RefusedError(`'${argument}' is not valid JSON`)
  }
}

/**
 * Read an experiment file: a file that cannot be read is a usage error, one that is not JSON or has
 * the wrong shape is refused.
 */
export async function readExperimentFile(cwd: string, argument: string): Promise<ExperimentFile> {
  return checkExperimentFile(await readJson(cwd, argument))
}

/** Read the file `update` takes, with the same two failures as {@link readExperimentFile}. */
export async function readUpdateFile(cwd: string, argument: string): Promise<UpdateFile> {
  return checkUpdateFile(await readJson(cwd, argument))
}
