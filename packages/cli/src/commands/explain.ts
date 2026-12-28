import type { Experiment, InstanceOptions, JsonValue } from 'openchameleon'
import { onServer, readDefault } from '../default-check.js'
import { shapeMessage, type CheckedArm } from '../shape-mismatch.js'
import { safe } from '../text.js'
import type { Command } from './command.js'
import { openDocument, type OpenDocument } from './document.js'
import { armsOf, minuteText, splitText } from './live.js'

const NOT_CHECKED =
  "not checked: whether servers accept the arm's payload (the instance default or its validate lives in your code)"

const REFUSED_ID =
  'arm          none: the library refuses this id (empty, over 256 bytes or not well-formed text), so the user gets the default'

interface Assignment {
  readonly variation: string | null
  readonly refusedId: boolean
}

const quiet = (): void => undefined

/** A check that accepts every payload, for when the instance's default is not known. */
const ANY_PAYLOAD: InstanceOptions<null> = {
  default: null,
  validate: (_payload): _payload is null => true,
}

/**
 * The arm the library's own `getVariation` gives `id`, on a throwaway copy of the document with no
 * `onExposure`, so nothing is recorded anywhere. `options` decides which payloads are accepted.
 */
async function assign<T>(
  { key, bytes }: OpenDocument,
  instance: string,
  id: string,
  options: InstanceOptions<T>,
): Promise<Assignment> {
  let refusedId = false
  const logger = {
    info: quiet,
    error: quiet,
    warn: (_message: string, { code }: { code: string }) => {
      if (code === 'INVALID_ID') refusedId = true
    },
  }
  return onServer(
    instance,
    options,
    async (server) => {
      const served = server.getVariation(id)
      // The library writes a line about a request in a microtask after it returns.
      await new Promise<void>((resolve) => queueMicrotask(resolve))
      return { variation: served.variation, refusedId }
    },
    { seed: { key, bytes }, logger },
  )
}

/**
 * What `--default` adds to an arm: `undefined` when a server with this default serves it, else why
 * the user gets the default. The library decides; the words only name the place.
 */
async function refusalOf(
  document: OpenDocument,
  instance: string,
  id: string,
  live: Experiment<JsonValue>,
  defaultValue: JsonValue,
): Promise<string | undefined> {
  const { variation } = await assign(document, instance, id, { default: defaultValue })
  if (variation !== null) return undefined
  // Only an arm's own payload keeps an experiment from being served: a locale that fails is dropped.
  const served: readonly CheckedArm[] = [live.control, ...live.variations]
  const arms = served.map(({ name, data }) => ({ name, data }))
  return shapeMessage(arms, defaultValue) ?? 'a stored payload fails the check'
}

const SERVED = 'checked      a server serves this arm with this default (locales are not looked at)'

function explanation(
  live: Experiment<JsonValue> | null,
  { variation, refusedId }: Assignment,
  check: string,
) {
  const experiment =
    live === null
      ? ['experiment   none is live: the user gets the default']
      : [
          `experiment   ${safe(live.name)}, live since ${minuteText(live.activatedAt as string)}`,
          `unit         ${safe(live.unit)}`,
          `split        ${splitText(armsOf(live))}`,
        ]
  const arm = refusedId
    ? [REFUSED_ID]
    : live === null
      ? []
      : [`arm          ${safe(variation ?? '')}`, check]
  return [...experiment, ...arm].join('\n')
}

export const explain: Command = {
  name: 'explain',
  usage: '<instance> <id>',
  summary: 'which arm an id gets, recording nothing',
  arguments: { min: 2, max: 2 },
  async run({ args, flags, io, storage }) {
    const [instance, id] = args as [string, string]
    const defaultValue = await readDefault(io.cwd, flags.default)
    const document = await openDocument(storage, instance, { nameless: true })
    const live = document.handle.getActiveExperiment()
    const assignment = await assign(document, instance, id, ANY_PAYLOAD)
    const refusal =
      defaultValue === undefined || live === null || assignment.refusedId
        ? undefined
        : await refusalOf(document, instance, id, live, defaultValue)
    const reason = assignment.refusedId
      ? 'INVALID_ID'
      : live === null
        ? 'NO_LIVE_EXPERIMENT'
        : refusal !== undefined
          ? 'INVALID_PAYLOAD'
          : 'ASSIGNED'
    const check =
      defaultValue === undefined
        ? NOT_CHECKED
        : refusal === undefined
          ? SERVED
          : `refused      a server does not serve this experiment, so the user gets the default: ${safe(refusal)}`
    return {
      json: {
        instance,
        experiment:
          live === null
            ? null
            : {
                name: live.name,
                unit: live.unit,
                activatedAt: live.activatedAt,
                arms: armsOf(live),
              },
        variation: refusal === undefined ? assignment.variation : null,
        reason,
      },
      text: explanation(live, assignment, check),
      ...(assignment.refusedId || refusal !== undefined ? { exitCode: 1 } : {}),
    }
  },
}
