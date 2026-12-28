import { OldFileTooLarge, type OldSource } from './source.js'

export const INDEX = 'index.json'
export const ARCHIVE = 'archive.json'

/** One old file as parsed JSON, or why it could not be read (fixed text, never taken from the file). */
export type Parsed = { readonly value: unknown } | { readonly reason: string }

/** Real payloads stay far inside this; the import's own walks over a payload recurse. */
const MOST_LEVELS = 100

/** True when objects and arrays sit inside each other more than {@link MOST_LEVELS} deep. */
function tooDeep(root: unknown): boolean {
  const stack: [unknown, number][] = [[root, 1]]
  while (stack.length > 0) {
    const [value, level] = stack.pop() as [unknown, number]
    if (typeof value !== 'object' || value === null) continue
    if (level > MOST_LEVELS) return true
    for (const child of Object.values(value)) stack.push([child, level + 1])
  }
  return false
}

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
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { reason: `${key} is not valid JSON` }
  }
  return tooDeep(value)
    ? { reason: `${key} is nested more than ${MOST_LEVELS} levels deep` }
    : { value }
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
