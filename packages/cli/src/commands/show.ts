import { NotFoundError, OpenChameleon, StorageError, ValidationError } from 'openchameleon'
import type { Experiment, JsonValue } from 'openchameleon'
import { instanceKey, isValidName } from 'openchameleon/adapter-kit'
import { UsageError } from '../errors.js'
import { pin } from '../pinned-store.js'
import { safe } from '../text.js'
import { locate } from './change.js'
import type { Command } from './command.js'

/** The most bytes `show --json` reads back; the library has already refused a document over its own limit. */
const RAW_LIMIT_BYTES = 8 * 1024 * 1024

type Listed = Experiment<JsonValue>

/** The states `--state` accepts. */
const STATES = ['live', 'draft', 'stopped', 'archived'] as const

/** The state `--state` named, or a usage error that lists the four. */
function stateOf(text: string | undefined): (typeof STATES)[number] | undefined {
  if (text === undefined) return undefined
  const found = STATES.find((state) => state === text)
  if (found === undefined) {
    throw new UsageError(`--state must be one of ${STATES.join(', ')}`)
  }
  return found
}

/** The experiments in `state` (any when undefined) whose name or label contains `search`, ignoring case. */
export function filtered(
  experiments: readonly Listed[],
  state: string | undefined,
  search: string | undefined,
): Listed[] {
  const needle = search?.toLowerCase()
  return experiments.filter(
    (experiment) =>
      (state === undefined || experiment.state === state) &&
      (needle === undefined ||
        experiment.name.toLowerCase().includes(needle) ||
        (experiment.label ?? '').toLowerCase().includes(needle)),
  )
}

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
  usage: '<instance> [experiment]',
  summary:
    'the experiments of an instance, live first and archived last, or one by name (--json: the stored document)',
  arguments: { min: 1, max: 2 },
  async run({ args, json, storage, flags }) {
    const name = args[0] as string
    const only = args[1]
    const state = stateOf(flags.state)
    if (only !== undefined && (state !== undefined || flags.search !== undefined)) {
      throw new UsageError('an experiment name cannot be combined with --state or --search')
    }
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
    const experiments = inShowOrder(
      handle.getAllExperiments() as readonly Listed[],
      (await handle.getAllArchivedExperiments()) as readonly Listed[],
    )
    const narrowed = only !== undefined || state !== undefined || flags.search !== undefined
    const shown =
      only === undefined
        ? filtered(experiments, state, flags.search)
        : [locate(experiments, name, only)]
    if (json) {
      const document = JSON.parse(new TextDecoder().decode(raw.bytes)) as {
        experiments?: { name: string }[]
      }
      // Narrowed output keeps the document's shape, with its experiments list cut to the matches.
      if (narrowed && Array.isArray(document.experiments)) {
        const names = new Set(shown.map((experiment) => experiment.name))
        document.experiments = document.experiments.filter((entry) => names.has(entry.name))
      }
      return { json: document, text: JSON.stringify(document, null, 2) }
    }
    const count = `${shown.length} experiment${shown.length === 1 ? '' : 's'}`
    return {
      json: null,
      text: [
        `${name}: ${count}`,
        ...shown.flatMap((experiment) => ['', ...experimentText(experiment)]),
      ].join('\n'),
    }
  },
}
