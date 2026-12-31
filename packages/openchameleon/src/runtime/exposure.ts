import { exposureKey } from '../core/exposure-key.js'
import type { Clock } from './clock.js'
import type { Line } from './reporter.js'
import type { ServedArm, ServedExperiment } from './snapshot.js'
import type { ExposureEvent, PeekedVariation } from './types.js'

/** What serving knows when it puts an id in an arm: enough to build the event. */
export interface ExposureFacts {
  readonly instance: string
  readonly experiment: ServedExperiment
  readonly arm: ServedArm
  /** The id as the string the assignment used. */
  readonly unitId: string
  /** The SHA-256 of the instance document's bytes that decided it. */
  readonly configVersion: string
}

/** Takes one assignment's exposure. Never throws. */
export type Expose = (facts: ExposureFacts) => void

/** The exposure of one peek: the event, and the function that records it. */
export type HeldExposure = Pick<PeekedVariation<unknown>, 'exposure' | 'record'>

const nothingToRecord = (): void => undefined

/** What a peek holds when there is no exposure. */
export const NOTHING_HELD: HeldExposure = Object.freeze({
  exposure: null,
  record: nothingToRecord,
})

export interface Exposures {
  /** Records one exposure now. Absent when the app gave no `onExposure`. */
  readonly expose?: Expose
  /** Makes the event and records nothing until its `record` is called. Never throws. */
  readonly hold: (facts: ExposureFacts) => HeldExposure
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
  /** Absent when the app gave none: a peek still gets its event, and nothing is recorded. */
  readonly onExposure?: (event: ExposureEvent) => unknown
  readonly clock: Clock
  /** Delivers a request-path line after the call returns, under the shared rate limit. */
  readonly reportDeferred: (line: Line) => void
}

/**
 * Everything behind `onExposure`: builds the event, calls the function once and contains every way
 * it can fail. A throw, a rejection, a thenable whose `then` throws, and a clock that cannot make a
 * timestamp are all reported as `ON_EXPOSURE_FAILED` after the call returns; none reaches the
 * caller, and nothing is held once the call has been handed over.
 */
export function exposures(deps: ExposureDeps): Exposures {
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
  const eventOf = (facts: ExposureFacts): ExposureEvent => {
    const { instance, experiment, arm, unitId } = facts
    return {
      schemaVersion: 1,
      instance,
      experiment: experiment.experiment.name,
      variation: arm.name,
      unit: experiment.experiment.unit,
      unitId,
      revision: experiment.view.revision,
      configVersion: facts.configVersion,
      algorithmVersion: experiment.experiment.algorithmVersion,
      timestamp: timestamp(),
      exposureKey: exposureKey(arm.keyPrefix, unitId),
    }
  }

  const { onExposure } = deps
  /** Calls `onExposure`. A rejection is reported here; a throw is left to the caller. */
  const handOver =
    onExposure === undefined
      ? undefined
      : (event: ExposureEvent): void => {
          const { instance } = event
          const returned = onExposure(event)
          if (
            returned !== null &&
            (typeof returned === 'object' || typeof returned === 'function')
          ) {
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
        }

  const recorder = (exposure: ExposureEvent): (() => void) => {
    if (handOver === undefined) return nothingToRecord
    let recorded = false
    return () => {
      if (recorded) return
      // Set first: `onExposure` may call this again.
      recorded = true
      try {
        // A fresh object, which the function may add to, stamped with the time it is recorded.
        handOver({ ...exposure, timestamp: timestamp() })
      } catch (error) {
        failed(exposure.instance, error)
      }
    }
  }

  const hold = (facts: ExposureFacts): HeldExposure => {
    try {
      const exposure = Object.freeze(eventOf(facts))
      return { exposure, record: recorder(exposure) }
    } catch (error) {
      failed(facts.instance, error)
      return NOTHING_HELD
    }
  }

  if (handOver === undefined) return { hold }
  const expose: Expose = (facts) => {
    try {
      handOver(eventOf(facts))
    } catch (error) {
      failed(facts.instance, error)
    }
  }
  return { expose, hold }
}
