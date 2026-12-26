/** What an operator is told to do about each thing that cannot be carried or was left out. */
import { quoteFlag, type Blocker, type Reason } from './report.js'

const COPY = 'in a copy of the old bucket imported with --from-dir'
const BUG = (instance: string): string =>
  `nothing was written. This is a bug in the import: please report it. --skip ${quoteFlag(instance)} imports the rest; keep that instance on the old library`

const validateAdvice = (instance: string): string =>
  `give a default whose shape every payload and translation fits; or pass your own validate to getInstance in the code and add --custom-validate ${quoteFlag(instance)}`

/** The remedy for each reason, without the way of leaving the thing out. */
const REMEDIES: Readonly<Record<string, string>> = {
  INDEX_UNREADABLE: `repair or restore its index.json ${COPY}`,
  ARCHIVE_UNREADABLE: `repair archive.json ${COPY}, or remove it from the copy to go on without its archived experiments`,
  EXPERIMENT_UNREADABLE: `repair the record ${COPY}`,
  DUPLICATE_RECORD: `keep the record you want ${COPY}`,
  DOCUMENT_TOO_LARGE:
    'make room by leaving out experiments nobody is in, each with --skip <old instance>/<old name-id>',
  SEED_NOT_CARRIED: 'stop the experiment in the old library and start a new one',
  SPLITS_NOT_CARRIED: 'stop the experiment in the old library and start a new one',
  NO_DEFAULT: 'add the instance to the --defaults file',
  EXPERIMENT_EXISTS:
    'import into a new empty prefix, or deactivate, archive and delete that experiment in the new store and run again',
  ANOTHER_EXPERIMENT_LIVE:
    'deactivate the live experiment in the new store, or import into a new empty prefix',
  PAYLOAD_DIFFERS: `change the payload or translation named ${COPY}`,
  LOCALES_COLLIDE: `keep one of the two tags, or make their translations the same, ${COPY}`,
}

/** The remedies that differ for an experiment that is not live. */
const NOT_LIVE_REMEDIES: Readonly<Record<string, string>> = {
  SEED_NOT_CARRIED: 'it cannot be carried: create it again by hand if you still want it',
  SPLITS_NOT_CARRIED: 'it cannot be carried: create it again by hand if you still want it',
}

const remedyOf = (code: string, instance: string): string =>
  code === 'INVALID_PAYLOAD'
    ? validateAdvice(instance)
    : (REMEDIES[code] ?? 'fix what the message names')

/** What to do about a live experiment that cannot be carried. */
export function actionOf(code: string, instance: string): string {
  const skip = `--skip ${quoteFlag(instance)}`
  if (code === 'ASSIGNMENT_DIFFERS' || code === 'LIVE_NOT_PROVEN') return BUG(instance)
  if (code === 'INSTANCE_MISSING') {
    return `if the application no longer uses this instance, leave it out with ${skip}; if it does, the copy is incomplete: copy the whole old bucket again, onto a disk that keeps upper and lower case`
  }
  return `${remedyOf(code, instance)}, or leave the instance out on purpose with ${skip}`
}

/** What to do about something left out that nothing serves. */
export function leftOutAction(code: string, instance: string, oldKey: string | null): string {
  const remedy = NOT_LIVE_REMEDIES[code] ?? remedyOf(code, instance)
  const skip = quoteFlag(oldKey === null ? instance : `${instance}/${oldKey}`)
  return `${remedy}; or accept the loss with --skip ${skip}`
}

export const blockerOf = (
  instance: string,
  experiment: string | null,
  reason: Reason,
  action = actionOf(reason.code, instance),
): Blocker => ({ instance, experiment, code: reason.code, message: reason.message, action })
