import { OpenChameleon, StartupError, StorageError } from 'openchameleon'
import type { Experiment, JsonValue } from 'openchameleon'
import { instanceNameFromKey, type IStorageAdapter } from 'openchameleon/adapter-kit'
import { failureOf, type Failure } from '../errors.js'
import { columns, safe } from '../text.js'
import type { Command } from './command.js'
import { activatedBy, armsOf, minuteText, splitText, type Arm } from './live.js'

/** How many instance documents are read at once. */
const PARALLEL_READS = 8

/** The live experiment of a row. */
export interface Live {
  readonly name: string
  readonly label?: string
  /** In `--json` only: the table has no room for them. */
  readonly notes?: Experiment<JsonValue>['notes']
  /** Each arm with its share in percent, control first. */
  readonly arms: readonly Arm[]
  /** When it last became live (ISO 8601, UTC). */
  readonly activatedAt: string
  /** Who made it live; absent when no operator was recorded. */
  readonly activatedBy?: string
}

export interface Row {
  readonly name: string
  readonly live: Live | null
  readonly error?: Pick<Failure, 'code' | 'message'>
}

interface Read {
  readonly row: Row
  readonly exitCode: number
}

function liveOf(experiment: Experiment<JsonValue>): Live {
  const by = activatedBy(experiment)
  return {
    name: experiment.name,
    ...(experiment.label === undefined ? {} : { label: experiment.label }),
    ...(experiment.notes === undefined ? {} : { notes: experiment.notes }),
    arms: armsOf(experiment),
    activatedAt: experiment.activatedAt as string,
    ...(by === undefined ? {} : { activatedBy: by }),
  }
}

/** The names of the instances in the store, from one listing, sorted. */
async function instanceNames(adapter: IStorageAdapter): Promise<string[]> {
  const listing = await adapter.list('')
  if (!listing.ok) {
    switch (listing.kind) {
      case 'accessDenied':
        throw new StartupError(
          'STORE_ACCESS_DENIED',
          'the store refused access: the credentials may be missing, or may lack permission to list the prefix',
        )
      case 'unreachable':
        throw new StartupError(
          'STORE_UNREACHABLE',
          'the store could not be reached: check the bucket name and region',
        )
      default:
        throw new StorageError('STORAGE_FAILED', 'the store could not be listed')
    }
  }
  const names = listing.entries.map((entry) => instanceNameFromKey(entry.key))
  return [...new Set(names.filter((name): name is string => name !== null))].sort()
}

async function rowOf(name: string, adapter: IStorageAdapter): Promise<Read> {
  try {
    const handle = await OpenChameleon.manage(name, { storage: adapter })
    const live = handle.getActiveExperiment()
    return {
      exitCode: 0,
      row: { name, live: live === null ? null : liveOf(live) },
    }
  } catch (error) {
    const failure = failureOf(error)
    return {
      exitCode: failure.exitCode,
      row: { name, live: null, error: { code: failure.code, message: failure.message } },
    }
  }
}

async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  for (let at = 0; at < items.length; at += size) {
    results.push(...(await Promise.all(items.slice(at, at + size).map(work))))
  }
  return results
}

/** The longest an error message is printed beneath the table. */
const MAX_MESSAGE = 320

/** The columns of a row. An error row shows its code in the second column; the message goes beneath. */
export function cellsOf(row: Row): string[] {
  if (row.error !== undefined) return [safe(row.name), `! ${safe(row.error.code)}`]
  if (row.live === null) return [safe(row.name), '-']
  const { name, arms, activatedAt, activatedBy: by, label } = row.live
  return [
    safe(row.name),
    safe(name),
    splitText(arms),
    minuteText(activatedAt),
    by === undefined ? '-' : safe(by),
    ...(label === undefined ? [] : [safe(label)]),
  ]
}

/** The line beneath the table for a row that could not be read: its name and message, shortened. */
export function problemLine(row: Row): string {
  const message = safe(row.error?.message ?? '')
  const short = message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE - 1)}…` : message
  return `  ${safe(row.name)}: ${short}`
}

/** The most severe exit code: the highest, so 4 (store unusable) beats 3, 2 and 1. */
export function mostSevere(results: readonly { exitCode: number }[]): number {
  return Math.max(0, ...results.map((result) => result.exitCode))
}

export const list: Command = {
  name: 'list',
  usage: '',
  summary:
    'the instances in the store, each with its live experiment, split, since when, who by and label',
  arguments: { min: 0, max: 0 },
  async run({ storage }) {
    const adapter = await storage()
    const names = await instanceNames(adapter)
    const results = await inBatches(names, PARALLEL_READS, (name) => rowOf(name, adapter))
    const rows = results.map(({ row }) => row)
    const exitCode = mostSevere(results)
    const problems = rows.filter((row) => row.error !== undefined)
    return {
      json: { instances: rows },
      text:
        rows.length === 0
          ? 'no instances under this bucket and prefix'
          : [
              ...columns([
                ['instance', 'live experiment', 'split', 'live since', 'by', 'label'],
                ...rows.map(cellsOf),
              ]),
              ...(problems.length === 0
                ? []
                : ['', 'could not be read:', ...problems.map(problemLine)]),
            ].join('\n'),
      ...(exitCode === 0 ? {} : { exitCode }),
    }
  },
}
