import { OpenChameleon } from 'openchameleon'
import type { Experiment, JsonValue } from 'openchameleon'
import { scratchStore } from '../scratch-store.js'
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

/**
 * The arm the library's own `getVariation` gives `id`, on a throwaway copy of the document with no
 * `onExposure`, so nothing is recorded anywhere. Every payload is accepted: the instance's default
 * is not known here.
 */
async function assign(
  { key, bytes }: OpenDocument,
  instance: string,
  id: string,
): Promise<Assignment> {
  let refusedId = false
  const chameleon = await OpenChameleon.create({
    storage: scratchStore({ key, bytes }),
    logger: {
      info: quiet,
      error: quiet,
      warn: (_message, { code }) => {
        if (code === 'INVALID_ID') refusedId = true
      },
    },
  })
  try {
    const served = chameleon
      .getInstance(instance, { default: null, validate: (_payload): _payload is null => true })
      .getVariation(id)
    // The library writes a line about a request in a microtask after it returns.
    await new Promise<void>((resolve) => queueMicrotask(resolve))
    return { variation: served.variation, refusedId }
  } finally {
    await chameleon.close()
  }
}

function explanation(live: Experiment<JsonValue> | null, { variation, refusedId }: Assignment) {
  const experiment =
    live === null
      ? ['experiment   none is live: the user gets the default']
      : [
          `experiment   ${safe(live.name)}, live since ${minuteText(live.activatedAt as string)}`,
          `split        ${splitText(armsOf(live))}`,
        ]
  const arm = refusedId
    ? [REFUSED_ID]
    : live === null
      ? []
      : [`arm          ${safe(variation ?? '')}`, NOT_CHECKED]
  return [...experiment, ...arm].join('\n')
}

export const explain: Command = {
  name: 'explain',
  usage: '<instance> <id>',
  summary: 'which arm an id gets and why, recording nothing',
  arguments: { min: 2, max: 2 },
  async run({ args, storage }) {
    const [instance, id] = args as [string, string]
    const document = await openDocument(storage, instance)
    const live = document.handle.getActiveExperiment()
    const assignment = await assign(document, instance, id)
    const reason = assignment.refusedId
      ? 'INVALID_ID'
      : live === null
        ? 'NO_LIVE_EXPERIMENT'
        : 'ASSIGNED'
    return {
      json: {
        instance,
        experiment:
          live === null
            ? null
            : { name: live.name, activatedAt: live.activatedAt, arms: armsOf(live) },
        variation: assignment.variation,
        reason,
      },
      text: explanation(live, assignment),
      ...(assignment.refusedId ? { exitCode: 1 } : {}),
    }
  },
}
