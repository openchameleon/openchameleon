/** A locale tag in the form the library matches on (`_` read as `-`), or `undefined` when ill-formed. */
export function localeOf(tag: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(tag.replaceAll('_', '-'))[0]
  } catch {
    return undefined
  }
}
