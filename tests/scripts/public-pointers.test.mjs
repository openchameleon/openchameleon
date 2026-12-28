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
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadExtraNeedles } from '../../scripts/verify-tarballs.mjs'
import { scanTracked } from './pointer-scan.mjs'
import { FOLDER, PLANNING_DOC } from './planted.mjs'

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

// The control: a scan that reported nothing whatever it read would pass the test above.
test('a tracked file or link with a pointer fails; a clean one and a deleted one pass', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pointer-scan-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'AGENTS.md'), `see ${FOLDER}/${PLANNING_DOC} for the plan`)
  writeFileSync(join(root, 'README.md'), 'plain words, nothing to follow')
  writeFileSync(join(root, 'NOTES.md'), 'the zzneedle plan')
  writeFileSync(join(root, 'deleted.md'), 'deleted below, and not staged')
  const links = process.platform !== 'win32' // making one there can need a privilege
  if (links) symlinkSync(`${FOLDER}/${PLANNING_DOC}`, join(root, 'dangling'))
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  for (const args of [
    ['init', '-q'],
    ['add', '-A'],
  ]) {
    const r = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  rmSync(join(root, 'deleted.md'))
  assert.deepEqual(
    scanTracked(root, [{ name: 'private needle #1', re: /zzneedle/ }]).map((h) => h.f),
    links ? ['AGENTS.md', 'NOTES.md', 'dangling'] : ['AGENTS.md', 'NOTES.md'],
  )
})
