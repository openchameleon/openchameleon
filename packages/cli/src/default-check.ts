import { OpenChameleon, ValidationError } from 'openchameleon'
import type { Instance, InstanceOptions, JsonValue, Logger } from 'openchameleon'
import { readJson } from './experiment-file.js'
import { scratchStore } from './scratch-store.js'
import { shapeMessage, type CheckedArm } from './shape-mismatch.js'

const quiet = (): void => undefined
const SILENT: Logger = { info: quiet, warn: quiet, error: quiet }

/** The `--default` file: exactly the value the code passes to `getInstance` as `default`. */
export async function readDefault(
  cwd: string,
  argument: string | undefined,
): Promise<JsonValue | undefined> {
  return argument === undefined ? undefined : ((await readJson(cwd, argument)) as JsonValue)
}

/**
 * Run `work` on the instance a server would hold: the library's own, on a throwaway store that may
 * start with a copy of a document. With a default it checks every payload as a server does.
 */
export async function onServer<T, R>(
  name: string,
  options: InstanceOptions<T>,
  work: (instance: Instance<T>) => R | Promise<R>,
  { seed, logger = SILENT }: { seed?: Parameters<typeof scratchStore>[0]; logger?: Logger } = {},
): Promise<R> {
  const chameleon = await OpenChameleon.create({ storage: scratchStore(seed), logger })
  try {
    return await work(chameleon.getInstance(name, options))
  } finally {
    await chameleon.close()
  }
}

/** Await a write of `arms`; the library's refusal of a payload is told with the place it differs. */
export async function namingMismatch<R>(
  arms: readonly CheckedArm[],
  defaultValue: JsonValue,
  write: Promise<R>,
): Promise<R> {
  try {
    return await write
  } catch (error) {
    if (!(error instanceof ValidationError) || error.code !== 'INVALID_PAYLOAD') throw error
    const where = shapeMessage(arms, defaultValue)
    if (where === undefined) throw error
    throw new ValidationError('INVALID_PAYLOAD', `${where}. Nothing was written`)
  }
}
