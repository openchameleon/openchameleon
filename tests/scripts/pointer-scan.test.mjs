/**
 * The pointer scan reads each tracked file by its own text, proven on a made-up repository: a pointer in a
 * tracked file fails, a credential fails, a clean file passes, a binary file is skipped, the lockfile is
 * skipped, and a symbolic link is read by its link text, never by the file it points to. Every fixture is
 * invented here; nothing reads this repository.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FOLDER, GITHUB_TOKEN, PLANNING_DOC } from './planted.mjs'
import { scanTracked, trackedFiles } from './pointer-scan.mjs'

const sandbox = []
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

const GIT_ENV = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const POINTER = `see ${FOLDER}/${PLANNING_DOC} for the plan`
const CLEAN = 'plain words, nothing to follow'

/** A tracked repository: `files` maps a path to its text, or to `{ link }` for a symbolic link. */
function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'pointer-scan-'))
  sandbox.push(root)
  for (const [path, v] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    if (typeof v === 'string') writeFileSync(join(root, path), v)
    else symlinkSync(v.link, join(root, path))
  }
  const run = (...args) => {
    const r = spawnSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  run('init', '-q')
  run('add', '-A')
  return root
}
const hitFiles = (root) => scanTracked(root, []).map((h) => h.f)

test('a tracked file with a pointer fails, and a clean one passes', () => {
  assert.deepEqual(hitFiles(repo({ 'AGENTS.md': POINTER, 'README.md': CLEAN })), ['AGENTS.md'])
  assert.deepEqual(hitFiles(repo({ 'README.md': CLEAN })), [])
})

test('a credential fails', () => {
  assert.deepEqual(hitFiles(repo({ 'notes.md': `token ${GITHUB_TOKEN} here` })), ['notes.md'])
})

test('a file holding a NUL byte is skipped, and so is the lockfile', () => {
  const root = repo({ 'blob.bin': `${POINTER}\u0000`, 'pnpm-lock.yaml': POINTER, 'a.md': CLEAN })
  assert.deepEqual(hitFiles(root), [])
  assert.deepEqual(
    trackedFiles(root).map(({ f }) => f),
    ['a.md'],
  )
})

test('a symbolic link is scanned by its link text, never by the file it points to', () => {
  const viaTarget = repo({ 'target.md': CLEAN, 'notes-link.md': { link: 'target.md' } })
  assert.deepEqual(hitFiles(viaTarget), [])
  const text = trackedFiles(viaTarget).find(({ f }) => f === 'notes-link.md').text
  assert.equal(text, 'target.md')
  // the link text itself is a pointer
  const viaText = repo({ 'bad-link.md': { link: `${FOLDER}/${PLANNING_DOC}` } })
  assert.deepEqual(hitFiles(viaText), ['bad-link.md'])
})
