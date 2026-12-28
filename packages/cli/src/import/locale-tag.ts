/** The longest locale the library serves: a longer one gets the base payload, so it cannot be carried. */
const MAX_LOCALE_LENGTH = 35

/** A locale tag in the form the library matches on (`_` read as `-`), or `undefined` when ill-formed or too long. */
export function localeOf(tag: string): string | undefined {
  if (tag.length > MAX_LOCALE_LENGTH) return undefined
  try {
    return Intl.getCanonicalLocales(tag.replaceAll('_', '-'))[0]
  } catch {
    return undefined
  }
}
