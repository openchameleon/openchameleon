import { OldFileTooLarge, type OldSource } from './source.js'

export const INDEX = 'index.json'
export const ARCHIVE = 'archive.json'

/** One old file as parsed JSON, or why it could not be read (fixed text, never taken from the file). */
export type Parsed = { readonly value: unknown } | { readonly reason: string }

/** `undefined` when there is no such file. */
export async function readOldJson(source: OldSource, key: string): Promise<Parsed | undefined> {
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
    return { value: JSON.parse(text) as unknown }
  } catch {
    return { reason: `${key} is not valid JSON` }
  }
}

export const isTree = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The instances the index at the root lists as having a live experiment, or `undefined` when the
 * value is not that index.
 */
export function activeInstancesOf(root: unknown): readonly string[] | undefined {
  if (!isTree(root) || !Array.isArray(root.activeInstances)) return undefined
  return (root.activeInstances as unknown[]).filter((name) => typeof name === 'string')
}
