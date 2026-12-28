/**
 * What the pointer test scans, and how: every tracked file, each by its own text (a symbolic link by its link
 * text). Used by `public-pointers.test.mjs`, on this repository and on a made-up one.
 */
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { NEEDLES } from '../../scripts/verify-tarballs.mjs'

/** Scan one line of one file. Returns the names of the needles that match: every one is a hit. */
function scanLine(line, extra) {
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

// A deletion that is not staged yet leaves the name in git's list and nothing to read. Asked with lstat, so a
// symbolic link whose target is missing still counts as there, and is scanned.
const isThere = (root, f) => lstatSync(join(root, f), { throwIfNoEntry: false }) !== undefined

/** Every tracked file except the generated ones, as `{ f, text }`; a file holding a NUL byte is binary and skipped. */
function trackedFiles(root) {
  return tracked(root)
    .filter((f) => !GENERATED.has(f) && isThere(root, f))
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
