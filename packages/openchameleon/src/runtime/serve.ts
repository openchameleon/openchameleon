import { normalizeId, placeId } from '../core/bucket.js'
import { ValidationError } from '../core/errors.js'
import type { JsonValue } from '../core/json.js'
import { canonicalLocale } from '../core/names.js'
import { NOTHING_HELD } from './exposure.js'
import type { Expose, Exposures, HeldExposure } from './exposure.js'
import type { Line } from './reporter.js'
import type { InstanceView, Served, ServedArm, ServedExperiment } from './snapshot.js'
import type { GetVariationOptions } from './types.js'

/** What serving one request reads: the instance's name, its frozen default and where lines go. */
export interface ServeContext {
  readonly name: string
  readonly default: JsonValue
  readonly report: (line: Line) => void
  /** Takes an assignment's exposure; absent when the app gave no `onExposure`. */
  readonly expose?: Expose
  /** Told when a default is served because no experiment is live here; absent when nothing can be missing. */
  readonly noneLive?: () => void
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

/**
 * What a requested locale gets: the entry for the request's canonical tag, else the one for its
 * language alone, else `base`. An absent, `null`, non-string or ill-formed locale means `base`
 * (a tag over `MAX_LOCALE_LENGTH` characters counts as ill-formed).
 */
export function localized<T>(base: T, byTag: ReadonlyMap<string, T>, locale: unknown): T {
  if (byTag.size === 0 || typeof locale !== 'string') return base
  const tag = canonicalLocale(locale)
  if (tag === null) return base
  const exact = byTag.get(tag)
  if (exact !== undefined) return exact
  const dash = tag.indexOf('-')
  if (dash > 0) {
    const language = byTag.get(tag.slice(0, dash))
    if (language !== undefined) return language
  }
  return base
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
  const arm = experiment.arms.find((held) => held.name === variationName)
  if (arm === undefined) {
    throw unresolved('the force option names no variation of that experiment')
  }
  const {
    data,
    variation,
    experiment: servedName,
  } = localized(arm.served, arm.servedLocales, locale)
  // Written out, not spread: a spread costs more on every forced call.
  return Object.freeze({ data, variation, experiment: servedName, forced: true as const })
}

/**
 * The one place an id is put in an arm: the arm whose range holds its bucket. It is also the only
 * place an exposure comes from, after the result is chosen, so the default, a forced view and an
 * invalid id can never produce one. `context.expose` records it, or holds it for a peek.
 */
function serveAssigned(
  context: ServeContext,
  view: InstanceView,
  experiment: ServedExperiment,
  arm: ServedArm,
  unitId: string,
  locale: unknown,
): Served {
  const served = localized(arm.served, arm.servedLocales, locale)
  if (context.expose !== undefined && view.configVersion !== null) {
    context.expose({
      instance: context.name,
      experiment,
      arm,
      unitId,
      configVersion: view.configVersion,
    })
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
    context.noneLive?.()
    if (!normalizeId(id).ok) reportInvalidId(context, id)
    return unassigned(context)
  }
  const placed = placeId(live.experiment.seed, id)
  if (!placed.ok) {
    reportInvalidId(context, id)
    return unassigned(context)
  }
  for (const arm of live.arms) {
    if (placed.bucket < arm.end) {
      return serveAssigned(context, view, live, arm, placed.id, given.locale)
    }
  }
  return unassigned(context)
}

/** `serve`, with the exposure held back instead of recorded. */
export function peek(
  context: ServeContext,
  hold: Exposures['hold'],
  view: InstanceView,
  id: unknown,
  options: GetVariationOptions | undefined,
): HeldExposure & { readonly view: Served } {
  let held = NOTHING_HELD
  const expose: Expose = (facts) => {
    held = hold(facts)
  }
  const served = serve({ ...context, expose }, view, id, options)
  return Object.freeze({ view: served, exposure: held.exposure, record: held.record })
}
