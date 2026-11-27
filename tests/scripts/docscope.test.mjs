/**
 * The doc checks' optional scope file (scripts/checks/docscope.py), proven in a throwaway git repository that
 * holds copies of the checks: every rule that must fail closed, the absent and empty scope, and `links.py`
 * taking its literal-path folders from the scope.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CHECKS = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/checks')
const SCOPE = 'doc-checks-scope.json'
let repo

const git = (...args) =>
  spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    encoding: 'utf8',
  })
const put = (rel, text) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  writeFileSync(join(repo, rel), text)
}
const run = (script, ...args) =>
  spawnSync('python3', [join(repo, 'scripts/checks', script), ...args], { encoding: 'utf8' })
const dump = () => run('docscope.py', '--dump')
/** Reset the repository to the given tracked files (path -> text), then stage them. */
function setup(files) {
  git('rm', '-rq', '--cached', '.')
  rmSync(join(repo, 'x'), { recursive: true, force: true })
  rmSync(join(repo, 'y'), { recursive: true, force: true })
  rmSync(join(repo, 'plans'), { recursive: true, force: true })
  rmSync(join(repo, 'guide'), { recursive: true, force: true })
  rmSync(join(repo, 'scripts/cut'), { recursive: true, force: true })
  for (const [rel, text] of Object.entries(files)) put(rel, text)
  git('add', '-A')
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'docscope-test-'))
  git('init', '-q', '.')
  mkdirSync(join(repo, 'scripts/checks'), { recursive: true })
  for (const f of ['docscope.py', 'links.py'])
    copyFileSync(join(CHECKS, f), join(repo, 'scripts/checks', f))
  put('scripts/checks/README.md', '# c\n')
})
after(() => rmSync(repo, { recursive: true, force: true }))

test('no scope file: an empty scope', () => {
  setup({ 'README.md': '# r\n', 'scripts/checks/README.md': '# c\n' })
  const r = dump()
  assert.equal(r.status, 0)
  assert.deepEqual(JSON.parse(r.stdout).onexposure_docs, [])
  assert.deepEqual(JSON.parse(r.stdout).literal_path_folders, [])
})

test('an empty object is an empty scope', () => {
  setup({ [`x/${SCOPE}`]: '{}' })
  assert.equal(dump().status, 0)
})

for (const [name, text, message] of [
  ['invalid JSON', '{nope', /not valid JSON/],
  ['not an object', '[]', /must hold one JSON object/],
  ['an unknown key', '{"literal_folders": []}', /unknown key/],
  ['a value that is a string', '{"release_docs": "a.md"}', /must be a list of non-empty strings/],
  ['a list holding a number', '{"release_docs": [1]}', /must be a list of non-empty strings/],
  ['a bad regular expression', '{"onexposure_doc_patterns": ["("]}', /bad regular expression/],
]) {
  test(`${name} fails closed`, () => {
    setup({ [`x/${SCOPE}`]: text })
    const r = dump()
    assert.equal(r.status, 1)
    assert.match(r.stdout, message)
  })
}

test('two tracked scope files fail', () => {
  setup({ [`x/${SCOPE}`]: '{}', [`y/${SCOPE}`]: '{}' })
  const r = dump()
  assert.equal(r.status, 1)
  assert.match(r.stdout, /more than one/)
})

test('a scope file that is not tracked fails, and node_modules is not searched', () => {
  setup({ 'README.md': '# r\n' })
  put(`x/${SCOPE}`, '{}')
  const r = dump()
  assert.equal(r.status, 1)
  assert.match(r.stdout, /present but not tracked/)
  rmSync(join(repo, 'x'), { recursive: true })
  put(`node_modules/p/${SCOPE}`, '{}')
  assert.equal(dump().status, 0)
  rmSync(join(repo, 'node_modules'), { recursive: true })
})

test('links.py takes its literal-path folders from the scope, and fails on an invalid scope', () => {
  const doc = 'see plans/ghost.md\n'
  const readmes = {
    'scripts/checks/README.md': '# c\n',
    'README.md': doc,
    'a.md': '#a\n',
    'b.md': '#b\n',
    'c.md': '#c\n',
  }
  setup(readmes)
  assert.equal(run('links.py').status, 0, 'no scope: the plans folder is not verified')
  setup({ ...readmes, [`plans/${SCOPE}`]: '{"literal_path_folders": ["plans"]}' })
  const withScope = run('links.py')
  assert.equal(withScope.status, 1)
  assert.match(withScope.stdout, /stale path\s+README.md:1 -> plans\/ghost.md/)
  setup({ ...readmes, [`plans/${SCOPE}`]: '{"bogus": []}' })
  const bad = run('links.py')
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /scope error\s+doc-checks-scope.json: unknown key/)
})

test('links.py resolves an overlay file from the path the cut puts it at', () => {
  const base = {
    'scripts/checks/README.md': '# c\n',
    'scripts/cut/public/README.md': '# o\n',
    'guide/usage.md': '# u\n',
    'a.md': '#a\n',
    'b.md': '#b\n',
  }
  setup({ ...base, 'scripts/cut/public/AGENTS.md': '[u](guide/usage.md)\n' })
  assert.equal(run('links.py').status, 0, 'a link written for the tree root resolves')
  setup({ ...base, 'scripts/cut/public/AGENTS.md': '[u](guide/ghost.md)\n' })
  const broken = run('links.py')
  assert.equal(broken.status, 1)
  assert.match(broken.stdout, /broken link\s+scripts\/cut\/public\/AGENTS.md:1 -> guide\/ghost.md/)
  setup({ ...base, 'scripts/cut/public/README.md': '[u](guide/usage.md)\n' })
  assert.equal(run('links.py').status, 1, 'the overlay README is an ordinary page: its own folder')
})

test('with git absent from the PATH a check reports a scope error, not a traceback', () => {
  setup({ 'README.md': '# r\n', 'scripts/checks/README.md': '# c\n' })
  const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8',
  }).stdout.trim()
  const emptyBin = mkdtempSync(join(tmpdir(), 'no-git-'))
  try {
    const r = spawnSync(python, [join(repo, 'scripts/checks/links.py')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyBin },
    })
    assert.equal(r.status, 1)
    assert.match(r.stdout, /scope error\s+git ls-files failed: git could not be run/)
    assert.doesNotMatch(r.stderr, /Traceback/)
    const d = spawnSync(python, [join(repo, 'scripts/checks/docscope.py'), '--dump'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyBin },
    })
    assert.equal(d.status, 1)
    assert.doesNotMatch(d.stderr, /Traceback/)
  } finally {
    rmSync(emptyBin, { recursive: true, force: true })
  }
})
