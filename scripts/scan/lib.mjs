/**
 * What every script in this folder shares: the rules, the one loader for the private needles, and how a hit is
 * reported. The shared rules and the loader live in `scripts/verify-tarballs.mjs` (the tarball scan the release
 * runs); this file adds the scans' own rules and combines them, so there is one parser and one rule set.
 *
 * A hit is reported by rule name and place (a file, or a commit and field), never by the text it matched. A
 * private needle is reported as `private needle #N`. A path that itself matches a rule is not printed either:
 * the report would otherwise repeat the very name it is hiding.
 */
import { NEEDLES, loadExtraNeedles } from '../verify-tarballs.mjs'
import { URL } from 'node:url'

/**
 * Rules the scans add to the tarball scan's `NEEDLES`, which the release applies as it stands: these are for
 * scanning a whole folder, a repository's history or pull request text, and stay out of the release gate.
 */
export const SCAN_NEEDLES = [
  // Any address except a GitHub noreply (the per-user form, and exactly `noreply@github.com`, the committer
  // GitHub records on a squash merge, not a longer host that starts with it), an SSH git remote, and the
  // reserved names (the `.test`, `.invalid`, `.example` and `.localhost` top-level domains and `example.com`,
  // `.net` and `.org`, with any subdomain).
  {
    name: 'email address',
    re: /\b(?!git@(?:github|gitlab|bitbucket)\.|noreply@github\.com(?![\w-]|\.[A-Za-z0-9]))[A-Za-z0-9._%+-]+@(?!(?:[A-Za-z0-9-]+\.)*(?:users\.noreply\.github\.com|example\.(?:com|org|net)|example|localhost|test|invalid)(?![\w-]|\.[A-Za-z0-9]))[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  // The repository's former location. The current one lives under its own organisation.
  { name: 'old owner repository URL', re: /github\.com[/:]sharvilk\/openchameleon/i },
  // The private documentation folder by name, with or without the trailing slash `NEEDLES` requires.
  { name: 'private documentation folder', re: /docs[\\/]internal\b/i },
  // Private documents that carry no number; the numbered ones are matched by `NEEDLES`.
  { name: 'private document name', re: /\b(?:PRD|DECISIONS|PROGRESS-NARRATIVE)\.md\b/ },
]

/** The public rules every scan applies, before the private needles. */
export const SCAN_RULES = [...NEEDLES, ...SCAN_NEEDLES]

/**
 * Every rule a scan applies: the public ones and the private needles. By default it refuses (throws) when there
 * are no private needles, the way `verify-tarballs.mjs --require-extra` does: a scan with the employer and
 * private-repository names unchecked would read as clean when it is not. `{ require: false }` returns the
 * public rules alone, with `needles: 0`, for the caller that must run without the needles and say so (a fork's
 * pull request gets no repository secret).
 */
export function scanRules({ require = true } = {}) {
  const extra = loadExtraNeedles()
  if (extra.length === 0 && require) {
    throw new Error(
      'no private needles supplied (.leak-needles in the main checkout, or LEAK_SCAN_EXTRA): ' +
        'refusing to scan with the employer and private-repository names unchecked',
    )
  }
  return { rules: [...SCAN_RULES, ...extra], needles: extra.length }
}

/**
 * The bytes as the strings to scan. A text file is one string. When the bytes are not clean UTF-8 (a NUL or a
 * replacement character after decoding) the same bytes are also read one byte per character, so a needle inside
 * a binary file is found whatever surrounds it.
 */
function variants(data) {
  if (typeof data === 'string') return [data]
  const utf8 = data.toString('utf8')
  return utf8.includes('\u0000') || utf8.includes('�') ? [utf8, data.toString('latin1')] : [utf8]
}

/** The rules that match, with how many lines each matches (at least 1). */
export function findings(data, rules) {
  const texts = variants(data)
  const out = []
  for (const { name, re } of rules) {
    let lines = 0
    for (const text of texts) {
      if (!re.test(text)) continue
      lines = Math.max(lines, 1, text.split('\n').filter((l) => re.test(l)).length)
    }
    if (lines > 0) out.push({ rule: name, lines })
  }
  return out
}

/**
 * How to name a path in the report: itself when it is clean, else a number, and the rules it matches are
 * returned so the caller can record them as hits in the path.
 */
export function labelPath(path, rules, ordinal) {
  const inPath = findings(path, rules)
  if (inPath.length === 0) return { label: path, inPath }
  return { label: `<path #${ordinal}, withheld: the path itself matches a rule>`, inPath }
}

/** Print the hits grouped by rule, then one line per rule with its totals. Returns the number of hits. */
export function report(tool, hits, out = console.error) {
  const byRule = new Map()
  for (const h of hits) byRule.set(h.rule, [...(byRule.get(h.rule) ?? []), h])
  for (const [rule, list] of byRule) {
    out(`${tool}: ${rule}: ${list.length} place(s)`)
    for (const h of list.slice(0, 20)) out(`  ${h.where} (${h.lines} line(s))`)
    if (list.length > 20) out(`  ... ${list.length - 20} more`)
  }
  return hits.length
}

/** `true` when the program was started as `node <this file>`, so a module can be imported without running. */
export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && metaUrl === new URL(`file://${process.argv[1]}`).href
}
