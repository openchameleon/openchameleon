/**
 * No tracked file may carry a pointer the public cannot follow, or a private name. Each tracked file is scanned
 * line by line (a symbolic link by its link text). The tarball scan (scripts/verify-tarballs.mjs) guards what
 * ships to npm; this guards everything else a reader of the repository sees — docs, workflows, comments,
 * tests — with the same needles, private ones included, so the two checks cannot drift apart.
 *
 * Private needles come from `.leak-needles` or `LEAK_SCAN_EXTRA` (a repository secret in CI). Without them
 * only the public needles run, and the test says so; the release job is the one that refuses to run without.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadExtraNeedles } from '../../scripts/verify-tarballs.mjs'
import { scanLine, scanTracked, scanUnreleased, unreleasedClaims } from './pointer-scan.mjs'
import { FOLDER, LOG_DOC, PLANNING_DOC, RULES_DOC, UNRELEASED, RELEASED_OK } from './planted.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// Known lines still to fix, matched exactly, with the reason in the file. Every entry must still exist, so a
// fixed line cannot leave a stale exception behind.
const KNOWN_FILE = 'tests/scripts/fixtures/known-pointers.json'
const KNOWN = existsSync(join(ROOT, KNOWN_FILE))
  ? JSON.parse(readFileSync(join(ROOT, KNOWN_FILE), 'utf8')).lines
  : []

test('no tracked file points somewhere the public cannot follow, or names something private', (t) => {
  const extra = loadExtraNeedles()
  if (extra.length === 0)
    t.diagnostic('no private needles supplied — employer and private-repo names unchecked')
  const known = new Set(KNOWN.map((k) => `${k.file}:${k.text}`))
  const seen = new Set()
  const hits = []
  for (const { f, line, n, names } of scanTracked(ROOT, extra)) {
    const key = `${f}:${line.trim()}`
    if (known.has(key)) seen.add(key)
    else hits.push(`${f}:${n} — ${names.join(', ')}`)
  }
  assert.deepEqual(
    hits,
    [],
    `rewrite the sentence; do not just delete the token:\n${hits.join('\n')}`,
  )
  const stale = [...known].filter((k) => !seen.has(k))
  assert.deepEqual(stale, [], `remove these from ${KNOWN_FILE} — the line is gone or fixed`)
})

const PLANTED = {
  credential: `token ghp_${'a'.repeat(36)} here`,
  'home path': `see /${'Users'}/someone/x/ for it`,
  'private needle': 'mentions zzprivatezz here',
}
const PRIVATE = [{ name: 'private needle #1', re: /zzprivatezz/i }]

test('credentials, home paths and private names are hits in any file', () => {
  for (const [kind, line] of Object.entries(PLANTED))
    assert.notDeepEqual(scanLine(line, PRIVATE), [], `${kind} must fail`)
})

test('a pointer into the private tree is a hit', () => {
  assert.notDeepEqual(scanLine(`see ${FOLDER}/${PLANNING_DOC} and ${LOG_DOC}`, []), [])
})

test('the rules-document needle is a hit', () => {
  assert.notDeepEqual(scanLine(`per the ${RULES_DOC}`, []), [])
})

test('a plain line is not a hit', () => {
  assert.deepEqual(scanLine('plain words, nothing to follow', PRIVATE), [])
})

test('no tracked file says the packages are unreleased', () => {
  const hits = scanUnreleased(ROOT).map(({ f, names }) => `${f} — ${names.join(', ')}`)
  assert.deepEqual(
    hits,
    [],
    `the packages are on npm; say which release a doc describes, for example "release 0.2.0":\n${hits.join('\n')}`,
  )
})

test('the unreleased rules catch each wording, wrapped or not', () => {
  for (const [name, line] of Object.entries(UNRELEASED)) {
    const rule = name.replace(/ \((second|third) wording\)$/, '')
    assert.ok(unreleasedClaims(line).includes(rule), `${name}: ${line}`)
    assert.ok(unreleasedClaims(line.replace(/ /g, '\n  ')).includes(rule), `${name} wrapped`)
  }
})

test('a correct release status line, and look-alikes about other things, pass the unreleased rules', () => {
  for (const line of RELEASED_OK) assert.deepEqual(unreleasedClaims(line), [], line)
})
