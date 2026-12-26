// The exposure key is the JSON text of [instance, experiment, variation, unit id]. All but the id is
// fixed for an arm, so that part is written once and the id is added to it on each call.

/** What `JSON.stringify` writes unchanged between quotes: no quote, backslash, control character or surrogate. */
// eslint-disable-next-line no-control-regex -- control characters are what it has to find
const NEEDS_NO_ESCAPE = /^[^"\\\0-\x1f\ud800-\udfff]*$/

/** The part of an arm's exposure keys that comes before the id. */
export function exposureKeyPrefix(instance: string, experiment: string, variation: string): string {
  return `${JSON.stringify([instance, experiment, variation]).slice(0, -1)},`
}

/** The one string that is the same for every repeat of one exposure. */
export function exposureKey(prefix: string, unitId: string): string {
  return NEEDS_NO_ESCAPE.test(unitId)
    ? `${prefix}"${unitId}"]`
    : `${prefix}${JSON.stringify(unitId)}]`
}
