import { isValidName } from 'openchameleon/adapter-kit'

/** The longest a name may be: the library's name rule allows 1 to 64 characters. */
const MOST_CHARACTERS = 64

/**
 * A valid key from free text: accents dropped, lower case, every run of anything else a hyphen, no
 * leading hyphen or underscore, at most 64 characters, no trailing hyphen. Text with nothing a key
 * can hold (a name in a script with no Latin letters or digits, say) becomes `x`. The result always
 * satisfies the library's own name rule; a value that somehow did not would fall back to `x`.
 */
export function toKey(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, MOST_CHARACTERS)
    .replace(/-+$/, '')
  return isValidName(slug) ? slug : 'x'
}

/** A key made from free text, and whether it is not simply the text itself. */
export interface MadeKey {
  readonly key: string
  /** The key the text alone makes, before any suffix. */
  readonly plain: string
  /** True when the key differs from the text it was made from. */
  readonly renamed: boolean
  /** True when another name had already taken the plain key, so `-2`, `-3`... was added. */
  readonly suffixed: boolean
}

/**
 * The key for `text`, made unique among the keys already `taken` (which records the one returned).
 * The first name to ask keeps the plain key; later ones get `-2`, `-3`... in the order they ask, so
 * the same names asked in the same order always get the same keys. A suffix never pushes a key past
 * 64 characters: the plain key is cut to make room.
 */
export function uniqueKey(
  text: string,
  taken: Set<string>,
  /** Per plain key, the last suffix tried: `taken` only grows, so none before it is free again. */
  tried = new Map<string, number>(),
): MadeKey {
  const plain = toKey(text)
  let key = plain
  let n = tried.get(plain) ?? 1
  while (taken.has(key)) {
    n += 1
    const suffix = `-${n}`
    key = `${plain.slice(0, MOST_CHARACTERS - suffix.length)}${suffix}`
  }
  tried.set(plain, n)
  taken.add(key)
  return { key, plain, renamed: key !== text, suffixed: key !== plain }
}

/**
 * {@link uniqueKey} for a set of names, in their order: those that are valid keys already take
 * theirs first, so no converted name can push one of them to a suffix.
 */
export function uniqueKeys(texts: readonly string[]): MadeKey[] {
  const taken = new Set<string>()
  const made = new Array<MadeKey>(texts.length)
  const tried = new Map<string, number>()
  for (const valid of [true, false]) {
    texts.forEach((text, i) => {
      if ((toKey(text) === text) === valid) made[i] = uniqueKey(text, taken, tried)
    })
  }
  return made
}

/** The plain keys that more than one of `names` make. */
export function sharedKeys(names: readonly Pick<MadeKey, 'plain'>[]): ReadonlySet<string> {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const { plain } of names) {
    if (seen.has(plain)) shared.add(plain)
    seen.add(plain)
  }
  return shared
}
