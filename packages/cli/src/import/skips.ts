import { UsageError } from '../errors.js'
import { notAsked } from './only.js'
import type { ReadInstance } from './read-old.js'
import { quoteFlag } from './report.js'
import type { Wording } from './wording.js'

/** One record of an old instance: the same name-id can be filed in `index.json` and in `archive.json`. */
export interface OldRecord {
  readonly key: string
  readonly inArchive: boolean
}

const recordOf = (key: string, inArchive: boolean): string =>
  `${inArchive ? 'archive' : 'index'}:${key}`

/** Whether this record is among the records of its instance that `--skip` leaves out. */
export const isLeft = (
  left: ReadonlySet<string> | undefined,
  key: string,
  inArchive: boolean,
): boolean => left?.has(recordOf(key, inArchive)) === true

/** Whether `--skip` leaves out the record the old library served: the one in `index.json`. */
export const servedLeft = (left: ReadonlySet<string> | undefined, key: string | null): boolean =>
  key !== null && isLeft(left, key, false)

/** Everything in the old store a `--skip` value can name. */
export interface OldNames {
  readonly folders: ReadonlySet<string>
  readonly instances: readonly ReadInstance[]
  /** Paths of a folder copy that are not read (see `Unread`), each with the instance it is in. */
  readonly paths: ReadonlyMap<string, string | undefined>
  /** Instances that cannot be read and are not asked for, so what is in them cannot be looked up. */
  readonly unchecked: readonly string[]
}

interface Meaning {
  readonly folder: string
  readonly key: string
  /** The records `--skip` leaves out: of a name-id filed twice, the `archive.json` one alone. */
  readonly records: readonly OldRecord[]
}

type Records = ReadonlyMap<string, readonly OldRecord[]>

const byName = new WeakMap<OldNames, ReadonlyMap<string, Records>>()

/** Per instance name, its records by name-id; made once for a run's names. */
function recordsOf(names: OldNames): ReadonlyMap<string, Records> {
  let held = byName.get(names)
  if (held === undefined) {
    held = new Map(
      names.instances.map(({ old }) => {
        const records = new Map<string, OldRecord[]>()
        for (const one of [...old.experiments, ...old.unreadable]) {
          const filed = records.get(one.key)
          if (filed === undefined) records.set(one.key, [one])
          else filed.push(one)
        }
        return [old.folder, records]
      }),
    )
    byName.set(names, held)
  }
  return held
}

/** The experiments a value can name, as `<instance>/<name-id>`; an instance name may hold `/`. */
function meaningsOf(value: string, names: OldNames): Meaning[] {
  const instances = recordsOf(names)
  const meanings: Meaning[] = []
  for (let at = value.indexOf('/'); at !== -1; at = value.indexOf('/', at + 1)) {
    const folder = value.slice(0, at)
    const key = value.slice(at + 1)
    const found = instances.get(folder)?.get(key)
    if (found === undefined) continue
    // The old library served the index.json record, so of two only the other can go alone.
    const records = found.length > 1 ? found.filter((one) => one.inArchive) : found
    meanings.push({ folder, key, records })
  }
  return meanings
}

/** Whether a path that is not read is also the value of an instance or an experiment. */
export const skipsSomethingElse = (path: string, names: OldNames): boolean =>
  names.folders.has(path) || meaningsOf(path, names).length > 0

/**
 * What one value is about: an instance, and the record when it names one record. A value that names
 * nothing in the old store, or two experiments, is a usage error.
 */
function targetOf(
  value: string,
  names: OldNames,
): { readonly instance: string; readonly meaning?: Meaning } {
  if (names.folders.has(value)) return { instance: value }
  const [meaning, other] = meaningsOf(value, names)
  if (other !== undefined && meaning !== undefined) {
    const said = ({ folder, key }: Meaning): string => `experiment '${key}' of '${folder}'`
    throw new UsageError(
      `--skip '${value}' could mean ${said(meaning)} or ${said(other)}: leave out a whole instance, or edit a copy of the old bucket`,
    )
  }
  if (meaning !== undefined) return { instance: meaning.folder, meaning }
  if (names.paths.has(value)) return { instance: names.paths.get(value) ?? value }
  const unchecked = names.unchecked.find((folder) => value.startsWith(`${folder}/`))
  if (unchecked !== undefined) return { instance: unchecked }
  throw new UsageError(`--skip names nothing in the old store: '${value}'`)
}

/**
 * What `--skip` names: whole instances, and single records as `<instance>/<name-id>`. The exact
 * name of an instance always means that instance. A value about an instance the run does not ask
 * for is ignored with a note.
 */
export function skipsOf(
  values: readonly string[],
  names: OldNames,
  asks: (instance: string) => boolean,
): {
  readonly instances: ReadonlySet<string>
  /** Per instance, the records left out, for {@link isLeft}. */
  readonly records: ReadonlyMap<string, ReadonlySet<string>>
  readonly notes: readonly string[]
} {
  const whole = new Set<string>()
  const records = new Map<string, Set<string>>()
  const notes: string[] = []
  for (const value of new Set(values)) {
    const { instance, meaning } = targetOf(value, names)
    if (!asks(instance)) {
      notes.push(notAsked('skip', value))
      continue
    }
    if (meaning !== undefined) {
      const held = records.get(instance) ?? new Set<string>()
      records.set(instance, held)
      for (const one of meaning.records) held.add(recordOf(one.key, one.inArchive))
    } else if (names.folders.has(value)) {
      whole.add(value)
    }
    notes.push(`left out on purpose (--skip): '${value}'`)
  }
  return { instances: whole, records, notes }
}

/** The live experiment the target holds for an old instance. */
export interface Theirs {
  /** The new instance name. */
  readonly instance: string
  readonly experiment: string
  /** True when it may be another old name's: nothing is to be done to it. */
  readonly shared?: boolean
}

/** The new document of an old instance. */
export interface NewDocument {
  readonly name: string
  /** True when what is held under the name may be another old instance's. */
  readonly shared: boolean
}

/** What must be known to offer a `--skip` honestly, and to advise on what is in the way. */
export interface OfferFacts {
  readonly names: OldNames
  /** Per old instance that served an experiment: its name-id, `null` when it cannot be read. */
  readonly served: ReadonlyMap<string, string | null>
  readonly theirs: ReadonlyMap<string, Theirs>
  /** Per old folder. */
  readonly documents: ReadonlyMap<string, NewDocument>
  readonly words: Wording
}

/** What a flag that takes the live experiment with it has to say. */
function alsoLeavesOut(facts: OfferFacts, instance: string): string {
  const key = facts.served.get(instance)
  if (key === undefined) return ''
  const live = key === null ? 'the live experiment, which cannot be read' : `the live '${key}'`
  const theirs = facts.theirs.get(instance)
  return theirs === undefined
    ? ` (this also leaves out ${live}: ${facts.words.leftOutUsers})`
    : ` (this also leaves out ${live}: '${theirs.experiment}' stays live in the new store)`
}

/**
 * The only place a `--skip` is offered. For a whole instance, the flag, saying which live experiment
 * goes with it. For one record (or one path that is not read), the flag only when it leaves out that
 * and nothing else; `undefined` when no value does.
 */
export function skipOffer(facts: OfferFacts, instance: string): string
export function skipOffer(
  facts: OfferFacts,
  instance: string,
  record: OldRecord,
): string | undefined
export function skipOffer(
  facts: OfferFacts,
  instance: string,
  record?: OldRecord,
): string | undefined {
  if (record === undefined) {
    return `--skip ${quoteFlag(instance)}${alsoLeavesOut(facts, instance)}`
  }
  const value = `${instance}/${record.key}`
  const [meaning, other] = meaningsOf(value, facts.names)
  const justThat =
    !facts.names.folders.has(value) &&
    other === undefined &&
    meaning?.folder === instance &&
    meaning.records.some((one) => one.inArchive === record.inArchive)
  if (!justThat) return undefined
  const live = !record.inArchive && facts.served.get(instance) === record.key
  return `--skip ${quoteFlag(value)}${live ? alsoLeavesOut(facts, instance) : ''}`
}
