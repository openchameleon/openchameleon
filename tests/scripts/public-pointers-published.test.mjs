/**
 * The pointer scan reads each file as the public cut will publish it, proven on a made-up repository: an
 * overlay file with a pointer fails though the tracked file it replaces is clean; a tracked pointer that the
 * overlay replaces with a clean version passes; a symbolic link is read by its link text, never by its target.
 * Every fixture is invented here; nothing reads this repository, and no real overlay file is touched.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FOLDER, GITHUB_TOKEN, PLANNING_DOC } from './planted.mjs'
import { publishedFiles, scanPublished } from './pointer-scan.mjs'

const sandbox = []
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

const GIT_ENV = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const POINTER = `see ${FOLDER}/${PLANNING_DOC} for the plan`
const CLEAN = 'plain words, nothing to follow'

/** A tracked repository: `files` maps a path to its text, or to `{ link }` for a symbolic link. */
function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'pointer-published-'))
  sandbox.push(root)
  const base = {
    'scripts/cut/private-paths.txt': 'private/\n',
    'private/notes.md': POINTER,
    ...files,
  }
  for (const [path, v] of Object.entries(base)) {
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
const hitFiles = (root) => scanPublished(root, [], []).hits.map((h) => h.f)

test('an overlay file with a pointer fails, though the tracked file it replaces is clean', () => {
  const root = repo({ 'AGENTS.md': CLEAN, 'scripts/cut/public/AGENTS.md': POINTER })
  assert.deepEqual(hitFiles(root), ['AGENTS.md'])
})

test('a tracked file with a pointer passes when the overlay replaces it with a clean version', () => {
  const root = repo({ 'AGENTS.md': POINTER, 'scripts/cut/public/AGENTS.md': CLEAN })
  assert.deepEqual(hitFiles(root), [])
})

test('the same tracked file fails when nothing replaces it', () => {
  assert.deepEqual(hitFiles(repo({ 'AGENTS.md': POINTER })), ['AGENTS.md'])
})

test('the overlay root README is scanned as the root README, and an added file at its own path', () => {
  const root = repo({
    'README.md': CLEAN,
    'scripts/cut/public/README.public.md': POINTER,
    'scripts/cut/public/README.md': POINTER,
    'scripts/cut/public/docs/extra.md': POINTER,
  })
  assert.deepEqual(hitFiles(root).sort(), ['README.md', 'docs/extra.md'])
})

test('a symbolic link is scanned by its link text, never by the file it points to', () => {
  // the target holds a pointer, but sits in a removed folder, where only credentials are scanned
  const viaTarget = repo({ 'notes-link.md': { link: 'private/notes.md' } })
  assert.deepEqual(hitFiles(viaTarget), [])
  const text = publishedFiles(viaTarget).find(({ f }) => f === 'notes-link.md').text
  assert.equal(text, 'private/notes.md')
  // the link text itself is a pointer
  const viaText = repo({ 'bad-link.md': { link: `${FOLDER}/${PLANNING_DOC}` } })
  assert.deepEqual(hitFiles(viaText), ['bad-link.md'])
})

const pkg = (scripts) => JSON.stringify({ name: 'fixture', scripts }, null, 2)

test('an overlay package.json is scanned as the cut publishes it: rewritten, so a dropped command is not read', () => {
  // `check` names the removed folder, so the cut drops that command; `lint` is kept whole
  const dropped = repo({
    'package.json': pkg({ lint: 'eslint .' }),
    'scripts/cut/public/package.json': pkg({
      lint: 'eslint .',
      check: `eslint . && node private/run.mjs ${FOLDER}/${PLANNING_DOC}`,
    }),
  })
  assert.deepEqual(hitFiles(dropped), [])
  const text = publishedFiles(dropped).find(({ f }) => f === 'package.json').text
  assert.ok(!text.includes('private/run.mjs'))
  // the same pointer in a command the rewrite keeps is reported, though the tracked package.json is clean
  const kept = repo({
    'package.json': pkg({ lint: 'eslint .' }),
    'scripts/cut/public/package.json': pkg({ lint: `eslint . && echo ${FOLDER}/${PLANNING_DOC}` }),
  })
  assert.deepEqual(hitFiles(kept), ['package.json'])
})

test('a removed path is scanned for credentials only: a pointer there passes, a credential fails', () => {
  assert.deepEqual(hitFiles(repo({})), [])
  const withToken = repo({ 'private/key.md': `token ${GITHUB_TOKEN} here` })
  assert.deepEqual(hitFiles(withToken), ['private/key.md'])
})
