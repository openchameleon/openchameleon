import { NotFoundError, OpenChameleon, StorageError, ValidationError } from 'openchameleon'
import type { Experiment, JsonValue } from 'openchameleon'
import { instanceKey, isValidName } from 'openchameleon/adapter-kit'
import { pin } from '../pinned-store.js'
import { safe } from '../text.js'
import type { Command } from './command.js'

/** The most bytes `show --json` reads back; the library has already refused a document over its own limit. */
const RAW_LIMIT_BYTES = 8 * 1024 * 1024

type Listed = Experiment<JsonValue>

/** Live first, archived last, the rest in the order the document holds them. */
export function inShowOrder(held: readonly Listed[], archived: readonly Listed[]): Listed[] {
  return [
    ...held.filter((e) => e.state === 'live'),
    ...held.filter((e) => e.state !== 'live'),
    ...archived,
  ]
}

function splitsOf(experiment: Listed): string {
  const names = [experiment.control.name, ...experiment.variations.map((arm) => arm.name)]
  return names.map((name, i) => `${safe(name)} ${experiment.splits[i]}%`).join(' · ')
}

/** One experiment as the lines `show` prints; exported so a test can feed it fields the library would refuse. */
export function experimentText(experiment: Listed): string[] {
  const label = experiment.label === undefined ? '' : `  ${safe(experiment.label)}`
  const times = [
    `created ${experiment.createdAt}`,
    `updated ${experiment.updatedAt}`,
    `activated ${experiment.activatedAt ?? 'never'}`,
    `deactivated ${experiment.deactivatedAt ?? 'never'}`,
    ...(experiment.archivedAt === null ? [] : [`archived ${experiment.archivedAt}`]),
  ]
  return [
    `${safe(experiment.name)}  [${experiment.state}]${label}`,
    `  revision ${experiment.revision} · unit ${safe(experiment.unit)}` +
      (experiment.continueFrom === undefined
        ? ''
        : ` · continues ${safe(experiment.continueFrom)}`),
    `  splits: ${splitsOf(experiment)}`,
    `  ${times.join(' · ')}`,
    '  history:',
    ...experiment.history.map(
      (entry) =>
        `    ${entry.at}  ${entry.change}  revision ${entry.revision}` +
        (entry.with === undefined ? '' : `  with ${safe(entry.with)}`) +
        (entry.operator === undefined ? '' : `  by ${safe(entry.operator)}`),
    ),
  ]
}

export const show: Command = {
  name: 'show',
  usage: '<instance>',
  summary:
    'every experiment of an instance, live first and archived last (--json: the stored document)',
  arguments: { min: 1, max: 1 },
  async run({ args, json, storage }) {
    const name = args[0] as string
    if (!isValidName(name)) {
      throw new ValidationError(
        'INVALID_NAME',
        "an instance name must be 1 to 64 characters, start with a lowercase letter or digit, and use only lowercase letters, digits, '_' and '-'",
      )
    }
    const key = instanceKey(name) as string
    // One read of the document: the handle, the stored text and the archived list all answer from it.
    const pinned = await pin(await storage(), key)
    const handle = await OpenChameleon.manage(name, { storage: pinned.adapter })
    const raw = await pinned.adapter.read(key, { maxBytes: RAW_LIMIT_BYTES })
    if (!raw.ok) {
      if (raw.kind === 'notFound') {
        throw new NotFoundError('NOT_FOUND', `the instance '${name}' has no document in this store`)
      }
      throw new StorageError('STORAGE_FAILED', `the store could not be read (${raw.kind})`)
    }
    if (raw.status !== 'found') {
      throw new StorageError('STORAGE_FAILED', 'the store did not return the document')
    }
    if (json) {
      const document: unknown = JSON.parse(new TextDecoder().decode(raw.bytes))
      return { json: document, text: JSON.stringify(document, null, 2) }
    }
    const experiments = inShowOrder(
      handle.getAllExperiments() as readonly Listed[],
      (await handle.getAllArchivedExperiments()) as readonly Listed[],
    )
    const count = `${experiments.length} experiment${experiments.length === 1 ? '' : 's'}`
    return {
      json: null,
      text: [
        `${name}: ${count}`,
        ...experiments.flatMap((experiment) => ['', ...experimentText(experiment)]),
      ].join('\n'),
    }
  },
}
