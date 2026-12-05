/**
 * What the pointer test scans, and how: every tracked file, each by its own text (a symbolic link by its link
 * text). Used by `public-pointers.test.mjs` (this repository) and `pointer-scan.test.mjs` (made-up
 * repositories).
 */
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { NEEDLES } from '../../scripts/verify-tarballs.mjs'

/** Scan one line of one file. Returns the names of the needles that match: every one is a hit. */
export function scanLine(line, extra) {
  return [...NEEDLES, ...extra].filter(({ re }) => re.test(line)).map(({ name }) => name)
}

// Generated, and every name in it is a public package; its integrity hashes are random base64.
const GENERATED = new Set(['pnpm-lock.yaml'])

const tracked = (root) =>
  execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)

// A file's own text; a symbolic link by its link text, as `leak-scan.mjs --snapshot` reads it, never by the
// file it points to.
const textOf = (root, f) => {
  const abs = join(root, f)
  return lstatSync(abs).isSymbolicLink() ? readlinkSync(abs) : readFileSync(abs, 'utf8')
}

/** Every tracked file except the generated ones, as `{ f, text }`; a file holding a NUL byte is binary and skipped. */
export function trackedFiles(root) {
  return tracked(root)
    .filter((f) => !GENERATED.has(f))
    .map((f) => ({ f, text: textOf(root, f) }))
    .filter(({ text }) => !text.includes('\u0000'))
}

/**
 * Scan every tracked file. Returns the hits, each `{ f, line, n, names }`: the file, the line's text, its
 * number and the needles it matched.
 */
export function scanTracked(root, extra = []) {
  const hits = []
  for (const { f, text } of trackedFiles(root)) {
    text.split('\n').forEach((line, i) => {
      const names = scanLine(line, extra)
      if (names.length > 0) hits.push({ f, line, n: i + 1, names })
    })
  }
  return hits
}

/**
 * Claims that the packages are unreleased: false from the day the first version is on npm, in a file that
 * ships with it. Each rule matches one family of wording; a correct status line ("first public release,
 * 0.1.0") matches none. Whitespace is collapsed first, so a claim that wraps across lines is still seen.
 * The rules are narrow on purpose: "not published" alone also describes a private package, and "not on npm"
 * alone also describes a version the release workflow is about to publish.
 */
export const UNRELEASED_RULES = [
  {
    name: 'says unreleased',
    re: /\bnot\s+(yet\s+)?(been\s+)?released\b|\bnone\s+is\s+released\b/i,
  },
  {
    name: 'says unpublished',
    re: /\b(has|have)\s+not\s+been\s+published\b|\bnot\s+published\s+yet\b|\bis\s+not\s+published\b/i,
  },
  {
    name: 'says nothing is on npm',
    re: /\b(packages?\s+(are|is)\s+not|nothing\s+is)\s+on\s+npm\s+yet\b/i,
  },
  { name: 'says nothing to install', re: /\bnothing\s+to\s+install\s+from\s+npm\b/i },
  { name: 'says npm holds a placeholder', re: /\bplaceholders?\s+with\s+no\s+code\b/i },
  { name: 'says install from source', re: /\binstall\s+from\s+this\s+repository\b/i },
  {
    name: 'pre-release status',
    re: /\bStatus\W{0,6}(\p{Extended_Pictographic}\s*)?pre-release\b/iu,
  },
  {
    name: 'says the release is still to come',
    re: /\b(before|until|once)\s+the\s+first\s+release\b|\bonce\s+(it\s+is\s+|they\s+are\s+|the\s+first\s+version\s+is\s+)?released\b/i,
  },
  { name: 'pre-release version', re: /\bpre-release\s*\(`?0\.0\.0`?\)/i },
]

/** The names of the rules a text trips. */
export const unreleasedClaims = (text) => {
  const flat = text.replace(/\s+/g, ' ')
  return UNRELEASED_RULES.filter(({ re }) => re.test(flat)).map(({ name }) => name)
}

/** Every tracked file that claims the packages are unreleased, as `{ f, names }`. */
export function scanUnreleased(root) {
  return trackedFiles(root)
    .map(({ f, text }) => ({ f, names: unreleasedClaims(text) }))
    .filter(({ names }) => names.length > 0)
}
