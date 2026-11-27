import type { Clock } from './clock.js'
import type { Line } from './reporter.js'
import type { ServedExperiment } from './snapshot.js'
import type { ExposureEvent } from './types.js'

/** What serving knows when it puts an id in an arm: enough to build the event. */
export interface ExposureFacts {
  readonly instance: string
  readonly experiment: ServedExperiment
  readonly variation: string
  /** The id as the string the assignment used. */
  readonly unitId: string
  /** The SHA-256 of the instance document's bytes that decided it. */
  readonly configVersion: string
}

/** Records one exposure. Never throws. */
export type Expose = (facts: ExposureFacts) => void

/** The one string that is the same for every repeat of one exposure. */
export function exposureKey(
  instance: string,
  experiment: string,
  variation: string,
  unitId: string,
): string {
  return JSON.stringify([instance, experiment, variation, unitId])
}

function safeText(read: () => unknown): string | undefined {
  try {
    const value = read()
    return typeof value === 'string' ? value.slice(0, 64) : undefined
  } catch {
    return undefined
  }
}

/** The fields of the failure line: the error's name and code, never its message. */
function failureFields(error: unknown): Record<string, unknown> {
  const isObject = typeof error === 'object' && error !== null
  const name = isObject ? safeText(() => (error as { name?: unknown }).name) : undefined
  const code = isObject ? safeText(() => (error as { code?: unknown }).code) : undefined
  return {
    errorName: name ?? typeof error,
    ...(code === undefined ? {} : { errorCode: code }),
  }
}

export interface ExposureDeps {
  readonly onExposure: (event: ExposureEvent) => unknown
  readonly clock: Clock
  /** Delivers a request-path line after the call returns, under the shared rate limit. */
  readonly reportDeferred: (line: Line) => void
}

/**
 * The sink behind `onExposure`: builds the event, calls the function once and contains every way
 * it can fail. A throw, a rejection, a thenable whose `then` throws, and a clock that cannot make a
 * timestamp are all reported as `ON_EXPOSURE_FAILED` after the call returns; none reaches the
 * caller, and nothing is held once the call has been handed over.
 */
export function exposureSink(deps: ExposureDeps): Expose {
  const failed = (instance: string, error: unknown): void => {
    try {
      deps.reportDeferred({
        code: 'ON_EXPOSURE_FAILED',
        instance,
        message: 'onExposure threw or rejected',
        fields: failureFields(error),
      })
    } catch {
      // Reporting must not become a second failure.
    }
  }
  // The last timestamp made: calls in the same millisecond reuse its string. One entry, so the
  // memory is constant and holds nothing about any user.
  let lastNow = Number.NaN
  let lastIso = ''
  const timestamp = (): string => {
    const now = deps.clock.now()
    if (now !== lastNow) {
      lastIso = new Date(now).toISOString()
      lastNow = now
    }
    return lastIso
  }
  return (facts) => {
    const { instance, experiment, variation, unitId } = facts
    try {
      const event: ExposureEvent = {
        schemaVersion: 1,
        instance,
        experiment: experiment.experiment.name,
        variation,
        unit: experiment.experiment.unit,
        unitId,
        revision: experiment.view.revision,
        configVersion: facts.configVersion,
        algorithmVersion: experiment.experiment.algorithmVersion,
        timestamp: timestamp(),
        exposureKey: exposureKey(instance, experiment.experiment.name, variation, unitId),
      }
      const returned = deps.onExposure(event)
      if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')) {
        const onRejected = (error: unknown): void => failed(instance, error)
        const then = (returned as { then?: unknown }).then
        if (typeof then === 'function') {
          const next: unknown = then.call(returned, undefined, onRejected)
          // A thenable's own `then` may hand back a promise that rejects: that one is handled too.
          if (next !== null && (typeof next === 'object' || typeof next === 'function')) {
            Promise.resolve(next).then(undefined, onRejected)
          }
        }
      }
    } catch (error) {
      failed(instance, error)
    }
  }
}
