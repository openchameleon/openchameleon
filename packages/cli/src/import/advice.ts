/** What an operator is told to do about each thing that cannot be carried or was left out. */
import { quoteFlag, type Blocker, type Reason } from './report.js'
import {
  skipOffer,
  skipsSomethingElse,
  type NewDocument,
  type OfferFacts,
  type OldNames,
  type OldRecord,
} from './skips.js'
import type { Wording } from './wording.js'

const EDITED = 'if the old store was edited during this run, freeze edits and run again; otherwise'
const EDITED_COPY = 'in a copy of the old bucket imported with --from-dir'
const BUG = (rest: string): string =>
  `nothing was written. This is a bug in the import: please report it. ${rest}`

const validateAdvice = (instance: string): string =>
  `give a default whose shape every payload and translation fits; or pass your own validate to getInstance in the code and add --custom-validate ${quoteFlag(instance)}`

/** The remedy for each reason, without the way of leaving the thing out. */
const remediesFor = (
  words: Wording,
  { name, shared }: NewDocument,
): Readonly<Record<string, string>> => ({
  INDEX_UNREADABLE: `repair or restore its index.json ${EDITED_COPY}`,
  ARCHIVE_UNREADABLE: `repair archive.json ${EDITED_COPY}, or remove it from the copy to go on without its archived experiments`,
  EXPERIMENT_UNREADABLE: `repair the record ${EDITED_COPY}`,
  DUPLICATE_RECORD: `keep the record you want ${EDITED_COPY} (if you take out the archived copy, drop any skip flag you gave for this pair: the same flag then means the live record)`,
  DOCUMENT_TOO_LARGE: `make room ${EDITED_COPY} (take out experiments nobody is in, or use fewer locales or smaller payloads), and if --apply already wrote this instance, ${words.instead(name, shared)}`,
  SEED_NOT_CARRIED: 'stop the experiment in the old library and start a new one',
  SPLITS_NOT_CARRIED: 'stop the experiment in the old library and start a new one',
  NO_DEFAULT: 'add the instance to the --defaults file',
  NAME_SHARED: words.instead(name, true),
  NO_ROOM: `what the new store holds stays there, so taking experiments out of the copy may not make room: ${words.instead(name, shared)}`,
  EXPERIMENT_EXISTS: `${words.orNewPrefix}do what its reason says, and run again`,
  PAYLOAD_DIFFERS: `${EDITED} change the payload or translation named ${EDITED_COPY}`,
  LOCALES_COLLIDE: `keep one of the two tags, or make their translations the same, ${EDITED_COPY}`,
})

/**
 * The remedies that differ for a live experiment. It is counted before any other, so taking others
 * out cannot make room for it.
 */
const LIVE_REMEDIES: Readonly<Record<string, string>> = {
  DOCUMENT_TOO_LARGE: `use fewer locales or smaller payloads in that experiment, ${EDITED_COPY}`,
}

/** The remedies that differ for an experiment that is not live. */
const NOT_LIVE_REMEDIES: Readonly<Record<string, string>> = {
  SEED_NOT_CARRIED: 'it cannot be carried: create it again by hand if you still want it',
  SPLITS_NOT_CARRIED: 'it cannot be carried: create it again by hand if you still want it',
}

/** The document an old instance goes to; every old folder has one. */
function documentOf(facts: OfferFacts, instance: string): NewDocument {
  // One that appeared while the store was read is unknown: nothing there is offered for deletion.
  const made = facts.documents.get(instance) ?? { name: instance, shared: true }
  return { name: made.name, shared: made.shared || facts.theirs.get(instance)?.shared === true }
}

const remedyOf = (code: string, instance: string, facts: OfferFacts): string =>
  code === 'INVALID_PAYLOAD'
    ? validateAdvice(instance)
    : (remediesFor(facts.words, documentOf(facts, instance))[code] ?? 'fix what the message names')

function liveAction(code: string, instance: string, facts: OfferFacts): string {
  const { words } = facts
  // Nothing is to be done to the document: it is the one the map says another run made.
  if (code === 'NAME_IN_MAP') {
    return 'delete nothing: the document under that name is the one the map tells of. If this instance was renamed in the old store, give it its old name again and run again; otherwise keep it on the old library and do not name it in --only'
  }
  const offer = skipOffer(facts, instance)
  if (code === 'ASSIGNMENT_DIFFERS' || code === 'LIVE_NOT_PROVEN') {
    return `${EDITED} ${BUG(words.theRest(offer))}`
  }
  if (code === 'INSTANCE_MISSING') {
    return `if the application no longer uses this instance, or it is not one at all, ${words.unused(offer)}; if it does, the copy is incomplete: copy the whole old bucket again, onto a disk that keeps upper and lower case`
  }
  const theirs = facts.theirs.get(instance)
  if (code === 'ANOTHER_EXPERIMENT_LIVE' && theirs?.shared === true) {
    return `'${theirs.experiment}' in '${theirs.instance}' may be another old one's, and correct, because a name changed by the import can pass from one old name to another: leave it as it is and ${words.instead(theirs.instance, true)}, or leave the instance as the new store has it with ${offer}`
  }
  if (code === 'OLD_STORE_CHANGED') return 'freeze edits in the old store and run the import again'
  if (code === 'ANOTHER_EXPERIMENT_LIVE' && theirs !== undefined) {
    return `deactivate it in the new store (${words.deactivate(theirs.instance, theirs.experiment)}) if the old store is right, or ${words.orNewPrefix}leave the instance as the new store has it with ${offer}`
  }
  const remedy = LIVE_REMEDIES[code] ?? remedyOf(code, instance, facts)
  return `${remedy}, or leave the instance out on purpose with ${offer}`
}

/** What to do about a live experiment that cannot be carried. */
export const actionOf = (code: string, instance: string, facts: OfferFacts): string =>
  facts.words.unlessServed(liveAction(code, instance, facts))

/** What to do about something left out that nothing serves: an instance, or one record of it. */
export function leftOutAction(
  code: string,
  instance: string,
  record: OldRecord | undefined,
  facts: OfferFacts,
): string {
  const remedy = NOT_LIVE_REMEDIES[code] ?? remedyOf(code, instance, facts)
  const offer =
    record === undefined ? skipOffer(facts, instance) : skipOffer(facts, instance, record)
  return facts.words.unlessServed(
    offer === undefined
      ? `${remedy}; no --skip names just this record, so edit it in a copy of the old bucket and import that with --from-dir`
      : `${remedy}; or accept the loss with ${offer}`,
  )
}

/** What to do about a part of a folder copy that is not read. */
export function unreadAction(path: string, names: OldNames): string {
  const remedy =
    'put what you need of it in a copy of the old bucket (as a real file, and listed in index.json or archive.json)'
  // A path that also reads as an instance or an experiment would leave that out instead.
  return skipsSomethingElse(path, names)
    ? `${remedy}; no --skip names just this, so remove it from the copy and import that with --from-dir`
    : `${remedy}; or accept the loss with --skip ${quoteFlag(path)}`
}

/** A thing that stops the run, before what to do about it is worked out. */
export type Found = Omit<Blocker, 'action'>

export const foundOf = (instance: string, experiment: string | null, reason: Reason): Found => ({
  instance,
  experiment,
  code: reason.code,
  message: reason.message,
})
