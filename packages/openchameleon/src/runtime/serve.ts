import { assign } from '../core/assign.js'
import { normalizeId } from '../core/bucket.js'
import { ValidationError } from '../core/errors.js'
import type { JsonValue } from '../core/json.js'
import { canonicalLocale } from '../core/names.js'
import type { Expose } from './exposure.js'
import type { Line } from './reporter.js'
import type { InstanceView, ServedArm, ServedExperiment } from './snapshot.js'
import type { GetVariationOptions } from './types.js'

/** What the request path produces: `Variation`, with the payload typed as plain JSON. */
export interface Served {
  readonly data: JsonValue
  readonly variation: string | null
  readonly experiment: string | null
  readonly forced?: true
}

/** What serving one request reads: the instance's name, its frozen default and where lines go. */
export interface ServeContext {
  readonly name: string
  readonly default: JsonValue
  readonly report: (line: Line) => void
  /** Records an exposure; absent when the app gave no `onExposure`. */
  readonly expose?: Expose
}

/** The result for a user who is in no experiment. */
function unassigned(context: ServeContext): Served {
  return Object.freeze({ data: context.default, variation: null, experiment: null })
}

/** What kind of value an id is, for the log line: a type name, never the value. */
function idType(id: unknown): string {
  return id === null ? 'null' : Array.isArray(id) ? 'array' : typeof id
}

function reportInvalidId(context: ServeContext, id: unknown): void {
  context.report({
    code: 'INVALID_ID',
    instance: context.name,
    message: 'getVariation got an id it cannot bucket: the default was served',
    fields: { idType: idType(id) },
  })
}

/** The longest locale string `getVariation` reads: the practical limit of a BCP 47 tag. */
export const MAX_LOCALE_LENGTH = 35

/**
 * The payload an arm serves for a requested locale: the overlay for the request's canonical tag,
 * else the one for its language alone, else the arm's base payload. An absent, `null`, non-string
 * or ill-formed locale means no overlay, and so does one longer than `MAX_LOCALE_LENGTH`
 * characters, which is never a real tag.
 */
export function localized(arm: ServedArm, locale: unknown): JsonValue {
  if (arm.locales.size === 0 || typeof locale !== 'string') return arm.data
  if (locale.length > MAX_LOCALE_LENGTH) return arm.data
  const tag = canonicalLocale(locale)
  if (tag === null) return arm.data
  const exact = arm.locales.get(tag)
  if (exact !== undefined) return exact
  const dash = tag.indexOf('-')
  if (dash > 0) {
    const language = arm.locales.get(tag.slice(0, dash))
    if (language !== undefined) return language
  }
  return arm.data
}

function armNamed(experiment: ServedExperiment, name: string): ServedArm | undefined {
  if (experiment.control.name === name) return experiment.control
  return experiment.variations.find((arm) => arm.name === name)
}

function unresolved(message: string): ValidationError {
  return new ValidationError('FORCE_UNRESOLVED', message)
}

/**
 * Serve a QA override: that variation of that experiment, in any state a snapshot holds
 * (live, stopped or draft), with its locale applied. Throws `FORCE_UNRESOLVED` when the override
 * names nothing that can be served. Writes no line and makes no assignment.
 */
function serveForced(view: InstanceView, force: unknown, locale: unknown): Served {
  if (typeof force !== 'object' || force === null) {
    throw unresolved('the force option must be an object with an experiment and a variation')
  }
  const { experiment: experimentName, variation: variationName } = force as {
    experiment?: unknown
    variation?: unknown
  }
  if (typeof experimentName !== 'string' || typeof variationName !== 'string') {
    throw unresolved('the force option needs an experiment name and a variation name, both text')
  }
  const experiment = view.experiments.find((held) => held.experiment.name === experimentName)
  if (experiment === undefined) {
    throw unresolved('the force option names no experiment on this instance that can be served')
  }
  if (!experiment.servable) {
    throw unresolved(
      'the forced experiment has a payload that fails the instance check on this server, so it cannot be served',
    )
  }
  const arm = armNamed(experiment, variationName)
  if (arm === undefined) {
    throw unresolved('the force option names no variation of that experiment')
  }
  return Object.freeze({
    data: localized(arm, locale),
    variation: arm.name,
    experiment: experiment.experiment.name,
    forced: true as const,
  })
}

/**
 * The one place an id is put in an arm: the arm `assign` chose for this id, ready to serve. It is
 * also the only place an exposure is recorded, after the result is built, so the default, a forced
 * view and an invalid id can never produce one.
 */
function serveAssigned(
  context: ServeContext,
  view: InstanceView,
  experiment: ServedExperiment,
  id: unknown,
  variation: string,
  locale: unknown,
): Served {
  const arm = armNamed(experiment, variation) as ServedArm
  const served: Served = Object.freeze({
    data: localized(arm, locale),
    variation: arm.name,
    experiment: experiment.experiment.name,
  })
  if (context.expose !== undefined && view.configVersion !== null) {
    const normalized = normalizeId(id)
    if (normalized.ok) {
      context.expose({
        instance: context.name,
        experiment,
        variation: arm.name,
        unitId: normalized.id,
        configVersion: view.configVersion,
      })
    }
  }
  return served
}

/**
 * The whole request path, synchronous and in memory. Never throws except for an override that does
 * not resolve.
 */
export function serve(
  context: ServeContext,
  view: InstanceView,
  id: unknown,
  options: GetVariationOptions | undefined,
): Served {
  const given: { locale?: unknown; force?: unknown } =
    typeof options === 'object' && options !== null ? options : {}
  if (given.force !== undefined) return serveForced(view, given.force, given.locale)
  const live = view.active
  if (live === null || !live.servable) {
    if (!normalizeId(id).ok) reportInvalidId(context, id)
    return unassigned(context)
  }
  const result = assign(id, {
    salt: live.experiment.salt,
    algorithmVersion: live.experiment.algorithmVersion,
    table: live.table,
  })
  switch (result.kind) {
    case 'invalid':
      reportInvalidId(context, id)
      return unassigned(context)
    case 'unassigned':
      return unassigned(context)
    case 'assigned':
      return serveAssigned(context, view, live, id, result.variation, given.locale)
  }
}
