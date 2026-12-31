import { ValidationError } from '../core/errors.js'
import { freezeJson } from '../core/json.js'
import type { JsonValue } from '../core/json.js'
import { matchesShape } from '../core/shape.js'
import type { PayloadCheck } from './snapshot.js'
import type { PayloadCheckOptions } from './types.js'

/** A deep-frozen copy of the default, which must be plain JSON data. */
export function frozenDefault(value: unknown): JsonValue {
  const frozen = freezeJson(value)
  if (!frozen.ok) {
    throw new ValidationError('INVALID_PAYLOAD', 'the default must be plain JSON data')
  }
  return frozen.value
}

/**
 * How a payload is judged: by `validate` when there is one, else by the shape of the default.
 * `undefined` when there is neither. A default that fails its own `validate` is refused.
 */
export function payloadCheck(
  defaultValue: JsonValue,
  validate: ((payload: unknown) => boolean) | undefined,
): PayloadCheck
export function payloadCheck(
  defaultValue: JsonValue | undefined,
  validate: ((payload: unknown) => boolean) | undefined,
): PayloadCheck | undefined
export function payloadCheck(
  defaultValue: JsonValue | undefined,
  validate: ((payload: unknown) => boolean) | undefined,
): PayloadCheck | undefined {
  if (validate !== undefined && typeof validate !== 'function') {
    throw new TypeError('validate must be a function')
  }
  if (validate === undefined) {
    return defaultValue === undefined ? undefined : (payload) => matchesShape(defaultValue, payload)
  }
  const check: PayloadCheck = (payload) => {
    try {
      return validate(payload) === true
    } catch {
      return false
    }
  }
  if (defaultValue !== undefined && !check(defaultValue)) {
    throw new ValidationError('INVALID_PAYLOAD', 'the default fails its own validate')
  }
  return check
}

/**
 * The check of a handle that serves nothing: `undefined` when it was given nothing to check with. A
 * `default` that is there at all is judged, so a lookup that found nothing does not turn the check off.
 */
export function writeCheck<T>(
  options: PayloadCheckOptions<T> | undefined,
): PayloadCheck | undefined {
  const given = options !== undefined && 'default' in options
  const defaultValue = given ? frozenDefault(options.default) : undefined
  return payloadCheck(defaultValue, options?.validate)
}
