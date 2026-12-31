import type { StoredArm } from '../core/document.js'
import { countsToPercentages } from '../core/splits.js'
import type { HeldExperiment } from './snapshot.js'
import type { Experiment, ExperimentArm } from './types.js'

function armOf<T>(arm: StoredArm): ExperimentArm<T> {
  return Object.freeze({
    name: arm.name,
    data: arm.data as ExperimentArm<T>['data'],
    locales: arm.locales ?? Object.freeze({}),
  })
}

/**
 * The result a management call returns for one experiment: the stored fields, the state and the
 * times derived by replaying the history, the split counts shown as the percentages a caller
 * gave, and the version of the document it stands in. Nothing is stored twice; the stored
 * experiment and its view are already frozen.
 */
export function toExperiment<T>(
  { experiment, view }: HeldExperiment,
  configVersion: string,
): Experiment<T> {
  return Object.freeze({
    name: experiment.name,
    ...(experiment.label === undefined ? {} : { label: experiment.label }),
    ...(experiment.notes === undefined ? {} : { notes: experiment.notes }),
    unit: experiment.unit,
    state: view.state,
    revision: view.revision,
    ...(experiment.continueFrom === undefined ? {} : { continueFrom: experiment.continueFrom }),
    splits: Object.freeze(countsToPercentages(experiment.splits)),
    control: armOf<T>(experiment.control),
    variations: Object.freeze(experiment.variations.map((arm) => armOf<T>(arm))),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    activatedAt: view.activatedAt,
    deactivatedAt: view.deactivatedAt,
    archivedAt: view.archivedAt,
    history: experiment.history,
    configVersion,
  })
}
