import type { StoredArm } from '../core/document.js'
import { N_BUCKETS } from '../core/splits.js'
import type { HeldExperiment } from './snapshot.js'
import type { Experiment, ExperimentArm } from './types.js'

const BUCKETS_PER_PERCENT = N_BUCKETS / 100

function armOf<T>(arm: StoredArm): ExperimentArm<T> {
  return Object.freeze({
    name: arm.name,
    data: arm.data as ExperimentArm<T>['data'],
    locales: arm.locales ?? Object.freeze({}),
  })
}

/**
 * The result a management call returns for one experiment: the stored fields, the state and the
 * times derived by replaying the history, and the split counts shown as the percentages a caller
 * gave. Nothing is stored twice; the stored experiment and its view are already frozen.
 */
export function toExperiment<T>({ experiment, view }: HeldExperiment): Experiment<T> {
  return Object.freeze({
    name: experiment.name,
    ...(experiment.label === undefined ? {} : { label: experiment.label }),
    unit: experiment.unit,
    state: view.state,
    revision: view.revision,
    ...(experiment.continueFrom === undefined ? {} : { continueFrom: experiment.continueFrom }),
    splits: Object.freeze(experiment.splits.map((count) => count / BUCKETS_PER_PERCENT)),
    control: armOf<T>(experiment.control),
    variations: Object.freeze(experiment.variations.map((arm) => armOf<T>(arm))),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    activatedAt: view.activatedAt,
    deactivatedAt: view.deactivatedAt,
    archivedAt: view.archivedAt,
    history: experiment.history,
  })
}
