/**
 * What the pointer test scans, and how: every tracked file as the public cut will publish it. The cut's own
 * exported functions decide what is removed, replaced or rewritten (`make-public-tree.mjs`), so the scan and
 * the cut cannot drift apart. Used by `public-pointers.test.mjs` (this repository) and
 * `public-pointers-published.test.mjs` (made-up repositories).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { NEEDLES } from '../../scripts/verify-tarballs.mjs'
import {
  MANIFEST,
  OVERLAY,
  overlayPlan,
  parseManifest,
  rewriteScripts,
} from '../../scripts/cut/make-public-tree.mjs'

// Paths that point into the private tree by design until the public cut replaces them with their public
// versions. Empty: the agent-rules file, the last entry, is scanned as the overlay's public version. Each entry
// added here must still match something, so an exemption cannot outlive the pointers it covers.
export const PRE_CUT = []
export const preCutEntry = (f, list = PRE_CUT) =>
  list.find((p) => (p.endsWith('/') ? f.startsWith(p) : f === p))

/**
 * The paths the cut removes, as the manifest names them (a folder ends in `/`). A tree with no manifest
 * removes nothing.
 */
export function manifestPaths(root) {
  const file = join(root, MANIFEST)
  if (!existsSync(file)) return []
  return parseManifest(readFileSync(file, 'utf8')).map((e) => (e.folder ? `${e.path}/` : e.path))
}

// What the cut removes is not public-bound, so its pointers and private names are its own: the manifest's
// paths, the manifest itself, which names them, and the overlay folder, which is removed once it is laid
// over the tree (its files are scanned at the paths they publish to). Credentials are still scanned there:
// nothing legitimate holds one.
export const removedByCut = (root) => [...manifestPaths(root), MANIFEST, `${OVERLAY}/`]

export const CREDENTIAL_NEEDLES = new Set([
  'private key',
  'AWS access key id',
  'npm token',
  'GitHub token',
])
// Only the needles that flag a reference into the private tree are exempt in a pre-cut path. Credential,
// home-path and private-name needles stay active everywhere.
export const POINTER_NEEDLES = new Set([
  'private/internal repo reference',
  'internal numbered doc',
  'unresolvable internal citation',
  'reference to a private rules document',
])

/**
 * Scan one line of one file. Returns the needles that count as hits and the pre-cut entry that absorbed any
 * pointer needles (undefined when nothing was absorbed). A path the cut removes keeps only the credential
 * needles.
 */
export function scanLine(f, line, extra, preCutList, removedList) {
  // Required, with no default: a caller that left out the removed paths would lose the credential-only
  // treatment without a sign.
  if (!Array.isArray(preCutList) || !Array.isArray(removedList))
    throw new TypeError('scanLine needs the pre-cut list and the removed-paths list')
  const names = [...NEEDLES, ...extra].filter(({ re }) => re.test(line)).map(({ name }) => name)
  if (preCutEntry(f, removedList) !== undefined)
    return { hits: names.filter((n) => CREDENTIAL_NEEDLES.has(n)), absorbedBy: undefined }
  const entry = preCutEntry(f, preCutList)
  if (entry === undefined) return { hits: names, absorbedBy: undefined }
  const absorbed = names.some((n) => POINTER_NEEDLES.has(n))
  return {
    hits: names.filter((n) => !POINTER_NEEDLES.has(n)),
    absorbedBy: absorbed ? entry : undefined,
  }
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

/**
 * Every file the cut will publish, as `{ f, text }` with `f` the path in the public tree, plus the files that
 * are scanned only for credentials (the paths the cut removes), at their own paths:
 *  - a tracked path the overlay replaces is the overlay's version; an overlay file with no tracked
 *    counterpart is added;
 *  - `package.json` has the commands that name a removed path dropped, as the cut drops them;
 *  - a symbolic link is its link text.
 */
export function publishedFiles(root) {
  const files = tracked(root).filter((f) => !GENERATED.has(f))
  const names = files
    .filter((f) => f.startsWith(`${OVERLAY}/`))
    .map((f) => f.slice(OVERLAY.length + 1))
  const replacedBy = new Map(overlayPlan(names).map(({ from, to }) => [to, `${OVERLAY}/${from}`]))
  const removed = manifestPaths(root).map((p) => p.replace(/\/$/, ''))
  const out = files.map((f) => ({ f, text: textOf(root, replacedBy.get(f) ?? f) }))
  const have = new Set(files)
  for (const [to, from] of replacedBy)
    if (!have.has(to)) out.push({ f: to, text: textOf(root, from) })
  return out
    .map(({ f, text }) => ({
      f,
      text: f === 'package.json' ? rewriteScripts(text, removed).text : text,
    }))
    .filter(({ text }) => !text.includes('\u0000'))
}

/**
 * Scan everything the cut will publish. Returns `{ hits, exemptUsed }`: each hit is
 * `{ f, line, n, names }` (the file as published, the line's text, its number and the needles it matched),
 * and `exemptUsed` holds the `preCut` entries that absorbed a pointer.
 */
export function scanPublished(root, extra = [], preCut = PRE_CUT) {
  const removed = removedByCut(root)
  const hits = []
  const exemptUsed = new Set()
  for (const { f, text } of publishedFiles(root)) {
    text.split('\n').forEach((line, i) => {
      const r = scanLine(f, line, extra, preCut, removed)
      if (r.absorbedBy !== undefined) exemptUsed.add(r.absorbedBy)
      if (r.hits.length > 0) hits.push({ f, line, n: i + 1, names: r.hits })
    })
  }
  return { hits, exemptUsed }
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

/**
 * Every file the cut publishes that claims the packages are unreleased, as `{ f, names }`. The files the cut
 * removes are not public, so they are not read.
 */
export function scanUnreleased(root) {
  const removed = removedByCut(root)
  return publishedFiles(root)
    .filter(({ f }) => preCutEntry(f, removed) === undefined)
    .map(({ f, text }) => ({ f, names: unreleasedClaims(text) }))
    .filter(({ names }) => names.length > 0)
}
