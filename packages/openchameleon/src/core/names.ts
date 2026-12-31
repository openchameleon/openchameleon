import { ValidationError } from './errors.js'

/** The grammar for instance, experiment and arm names: they become storage keys and file names. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** True when `value` is a string that matches {@link NAME_PATTERN}. */
export function isValidName(value: unknown): value is string {
  return typeof value === 'string' && NAME_PATTERN.test(value)
}

/**
 * Throw `INVALID_NAME` unless `value` matches the name grammar. `what` says which kind of name it
 * is ("experiment", "variation", ...); the message never repeats the value.
 */
export function assertValidName(value: unknown, what: string): asserts value is string {
  if (!isValidName(value)) {
    throw new ValidationError(
      'INVALID_NAME',
      `a ${what} name must be 1 to 64 characters, start with a lowercase letter or digit, and use only lowercase letters, digits, '_' and '-'`,
    )
  }
}

/** True for a C0 control (U+0000 to U+001F), DEL (U+007F) or a C1 control (U+0080 to U+009F). */
function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
}

/** True when `value` is a string with no control character. It may be empty. */
export function isTextWithoutControls(value: unknown): value is string {
  if (typeof value !== 'string') return false
  for (let i = 0; i < value.length; i++) {
    if (isControl(value.charCodeAt(i))) return false
  }
  return true
}

/** True when `value` is a non-empty string with no control character. */
export function isNonEmptyText(value: unknown): value is string {
  return isTextWithoutControls(value) && value.length > 0
}

/** The most notes an experiment may have. */
export const MAX_NOTES = 20

/** The most characters a note may have, as a JavaScript string counts them. */
export const MAX_NOTE_LENGTH = 1000

/** True when `value` is a note's text: not empty, not too long, no control character but line breaks. */
export function isNoteText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_NOTE_LENGTH &&
    isNonEmptyText(value.replace(/[\n\r]/g, ' '))
  )
}

/** The most characters a locale tag may have, stored or requested: the practical limit of a BCP 47 tag. */
export const MAX_LOCALE_LENGTH = 35

/**
 * The canonical form of a well-formed locale tag, or `null` when the tag is not well-formed. A tag
 * is well-formed when it has at most `MAX_LOCALE_LENGTH` characters and
 * `Intl.getCanonicalLocales` accepts it and returns exactly one tag. An
 * underscore is read as a hyphen first (`en_US` is `en-US`), since many platforms write tags so.
 */
export function canonicalLocale(tag: unknown): string | null {
  if (typeof tag !== 'string' || tag.length > MAX_LOCALE_LENGTH) return null
  try {
    // For one string, this gives exactly one tag or throws.
    return Intl.getCanonicalLocales(tag.replaceAll('_', '-'))[0] ?? null
  } catch {
    return null
  }
}
