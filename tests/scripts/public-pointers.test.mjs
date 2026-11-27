/**
 * No file the public cut will publish may carry a pointer the public cannot follow, or a private name. Each
 * tracked file is scanned as the cut publishes it (see pointer-scan.mjs): a path the overlay replaces is
 * scanned as the overlay's version, `package.json` as rewritten, a symbolic link by its link text. The tarball
 * scan (scripts/verify-tarballs.mjs) guards what ships to npm; this guards everything else a reader of the
 * public repository sees — docs, workflows, comments, tests — with the same needles, private ones included,
 * so the two checks cannot drift apart.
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
import {
  PRE_CUT,
  scanLine,
  scanPublished,
  scanUnreleased,
  unreleasedClaims,
} from './pointer-scan.mjs'
import {
  FOLDER,
  LOG_DOC,
  PLANNING_DOC,
  RULES_DOC,
  numbered,
  UNRELEASED,
  RELEASED_OK,
} from './planted.mjs'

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
  const scanned = scanPublished(ROOT, extra)
  for (const { f, line, n, names } of scanned.hits) {
    const key = `${f}:${line.trim()}`
    if (known.has(key)) seen.add(key)
    else hits.push(`${f}:${n} — ${names.join(', ')}`)
  }
  const exemptUsed = scanned.exemptUsed
  assert.deepEqual(
    hits,
    [],
    `rewrite the sentence; do not just delete the token:\n${hits.join('\n')}`,
  )
  assert.deepEqual(
    PRE_CUT.filter((p) => !exemptUsed.has(p)),
    [],
    'these pre-cut exemptions no longer cover any pointer: remove them from PRE_CUT',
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

// The tests below pass their own lists, so they hold in a tree with no cut manifest too.
const REMOVED = [`${FOLDER}/`]

test('a pre-cut path stays scanned for credentials, home paths and private names', () => {
  for (const f of ['AGENTS.md'])
    for (const [kind, line] of Object.entries(PLANTED))
      assert.notDeepEqual(
        scanLine(f, line, PRIVATE, ['AGENTS.md'], REMOVED).hits,
        [],
        `${kind} in ${f} must fail`,
      )
})

test('a path the cut removes stays scanned for credentials, though its paths and pointers are its own', () => {
  const inTree = (line) => scanLine(`${FOLDER}/${PLANNING_DOC}`, line, [], PRE_CUT, REMOVED).hits
  assert.notDeepEqual(inTree(PLANTED.credential), [])
  assert.deepEqual(
    scanLine(`${FOLDER}/research/a.md`, PLANTED['home path'], [], PRE_CUT, REMOVED).hits,
    [],
  )
  assert.deepEqual(inTree(`see ${FOLDER}/${numbered('04', 'LIFECYCLE-SPEC')}.md`), [])
})

test('the same path outside the removed folders is not exempt', () => {
  const line = `see ${FOLDER}/${PLANNING_DOC} and ${LOG_DOC}`
  assert.notDeepEqual(scanLine('guide/usage.md', line, [], PRE_CUT, REMOVED).hits, [])
})

test('a pointer in a pre-cut path is absorbed, and the same pointer elsewhere fails', () => {
  const line = `see ${FOLDER}/${PLANNING_DOC}`
  assert.deepEqual(scanLine('AGENTS.md', line, [], ['AGENTS.md'], REMOVED), {
    hits: [],
    absorbedBy: 'AGENTS.md',
  })
  assert.notDeepEqual(scanLine('src/index.ts', line, [], ['AGENTS.md'], REMOVED).hits, [])
})

test('the rules-document needle is a pointer needle, absorbed in a pre-cut path', () => {
  const line = `per the ${RULES_DOC}`
  assert.notDeepEqual(scanLine('src/index.ts', line, [], ['AGENTS.md'], REMOVED).hits, [])
  assert.deepEqual(scanLine('AGENTS.md', line, [], ['AGENTS.md'], REMOVED).hits, [])
})

test('a pre-cut entry that absorbs no pointer is reported as stale', () => {
  const used = new Set()
  const entry = scanLine('AGENTS.md', 'a plain line', [], ['AGENTS.md'], []).absorbedBy
  if (entry !== undefined) used.add(entry)
  assert.deepEqual(
    ['AGENTS.md'].filter((p) => !used.has(p)),
    ['AGENTS.md'],
  )
  // a credential alone must not keep an entry alive
  assert.equal(
    scanLine('AGENTS.md', PLANTED.credential, [], ['AGENTS.md'], []).absorbedBy,
    undefined,
  )
})

test('no file the cut publishes says the packages are unreleased', () => {
  const hits = scanUnreleased(ROOT).map(({ f, names }) => `${f} — ${names.join(', ')}`)
  assert.deepEqual(
    hits,
    [],
    `the first release is on npm when these ship; say "first public release, 0.1.0":\n${hits.join('\n')}`,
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
