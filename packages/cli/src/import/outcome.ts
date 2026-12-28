/** The one exit rule, for a dry run and `--apply` alike. */
import { EXIT } from '../errors.js'
import type { Report, ReportInstance, Status } from './report.js'
import type { WriteFailure } from './write.js'

/** An experiment in one of these is carried, already there, or left out on purpose. */
const DONE: readonly Status[] = ['ready', 'created', 'alreadyImported', 'leftOut']

/**
 * 0 only when everything asked for is carried or already there. 1 when a live experiment blocks
 * (nothing written), when the check differs, or when something is left out without being asked
 * for (the rest is written). A store problem or a defect has its own code.
 */
export function exitCodeOf(
  report: Pick<Report, 'instances' | 'blockers' | 'check'>,
  failure: WriteFailure | undefined,
  /** How many parts of a folder copy were not read and not skipped. */
  unread = 0,
): number {
  if (failure !== undefined) return failure.exitCode
  const incomplete = report.instances.some(
    (instance: ReportInstance) =>
      instance.status === 'skipped' ||
      instance.status === 'failed' ||
      instance.status === 'notAttempted' ||
      instance.experiments.some((experiment) => !DONE.includes(experiment.status)),
  )
  const refused =
    report.blockers.length > 0 || report.check?.differs === true || incomplete || unread > 0
  return refused ? EXIT.refused : EXIT.ok
}
