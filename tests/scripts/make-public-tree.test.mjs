/**
 * The public-tree maker, proven on a made-up repository: it removes exactly the manifest's paths, refuses a
 * manifest line that matches nothing, lays the overlay over the tree and then removes it, keeps `package.json`
 * runnable by dropping only the commands that named a removed path, and never writes into a non-empty folder.
 * Every fixture is invented here; nothing reads this repository.
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseManifest, rewriteScripts } from '../../scripts/cut/make-public-tree.mjs'

const TOOL = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../scripts/cut/make-public-tree.mjs',
)
const sandbox = []
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), `cut-tree-${prefix}-`))
  sandbox.push(d)
  return d
}
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
}
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

const PACKAGE = `{
  "name": "fixture",
  "scripts": {
    "check": "pnpm run lint && pnpm run check:docs",
    "check:docs": "python3 scripts/checks/links.py && python3 scripts/checks/private.py && python3 scripts/checks/gates.py",
    "lint": "eslint ."
  },
  "files": ["dist"]
}
`

/** A committed repository of made-up files; `files` adds to or overrides the defaults. */
function fixture(files = {}) {
  const repo = tmp('repo')
  const all = {
    'package.json': PACKAGE,
    'README.md': 'private readme\n',
    'AGENTS.md': 'private rules\n',
    'vault/private/plans.md': 'secret plans\n',
    'vault/private/research/a.md': 'more secret plans\n',
    'scripts/checks/links.py': 'print("links")\n',
    'scripts/checks/private.py': 'print("reads vault/private")\n',
    'scripts/checks/gates.py': 'print("gates")\n',
    'src/index.ts': 'export const x = 1\n',
    'scripts/cut/private-paths.txt': '# reasons\nvault/private/\nscripts/checks/private.py\n',
    'scripts/cut/public/README.md': 'the overlay folder itself\n',
    ...files,
  }
  for (const [path, content] of Object.entries(all)) {
    if (content === null) continue
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'fixture')
  return repo
}

function make(repo, out, ...extra) {
  return makeWith({}, repo, out, ...extra)
}
function makeWith(env, repo, out, ...extra) {
  const r = spawnSync('node', [TOOL, '--repo', repo, '--out', out, ...extra], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  })
  return { status: r.status, out: r.stdout, err: r.stderr }
}
const tree = (dir, base = dir) =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? tree(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)],
    )
    .sort()

describe('removing the manifest paths', () => {
  test('removes a folder and a file, keeps everything else, and no vault/private is left', () => {
    const out = join(tmp('out'), 'tree')
    const r = make(fixture(), out)
    assert.equal(r.status, 0, r.err)
    assert.ok(!existsSync(join(out, 'vault/private')), 'the private folder is gone')
    assert.ok(!existsSync(join(out, 'vault')), 'no empty parent folder is left behind either')
    assert.ok(!existsSync(join(out, 'scripts/checks/private.py')))
    assert.deepEqual(tree(out), [
      'AGENTS.md',
      'README.md',
      'package.json',
      'scripts/checks/gates.py',
      'scripts/checks/links.py',
      'src/index.ts',
    ])
    assert.match(r.out, /removed vault\/private\n/)
    assert.match(r.out, /removed scripts\/checks\/private\.py\n/)
  })

  test('a manifest line that matches nothing fails, names the path and leaves no finished tree to trust', () => {
    const repo = fixture({
      'scripts/cut/private-paths.txt': 'vault/private/\nscripts/checks/gone-already.py\n',
    })
    const r = make(repo, join(tmp('out'), 'tree'))
    assert.equal(r.status, 1)
    assert.match(r.err, /scripts\/checks\/gone-already\.py/)
    assert.match(r.err, /do not exist/)
  })

  test('a folder line must name a folder', () => {
    const repo = fixture({ 'scripts/cut/private-paths.txt': 'README.md/\n' })
    const r = make(repo, join(tmp('out'), 'tree'))
    assert.equal(r.status, 1)
    assert.match(r.err, /README\.md/)
  })

  test('reads the ref, not the working folder', () => {
    const repo = fixture()
    writeFileSync(join(repo, 'src/untracked.ts'), 'nope\n')
    writeFileSync(join(repo, 'src/index.ts'), 'edited but not committed\n')
    const out = join(tmp('out'), 'tree')
    assert.equal(make(repo, out).status, 0)
    assert.ok(!existsSync(join(out, 'src/untracked.ts')))
    assert.equal(readFileSync(join(out, 'src/index.ts'), 'utf8'), 'export const x = 1\n')
    const older = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'rm', '-q', 'README.md')
    git(repo, 'commit', '-q', '-m', 'later')
    const out2 = join(tmp('out'), 'tree')
    assert.equal(make(repo, out2, '--ref', older).status, 0)
    assert.ok(existsSync(join(out2, 'README.md')), 'the older ref still has its README')
  })

  test('parseManifest reads comments and blanks, and refuses globs, absolute and parent paths', () => {
    assert.deepEqual(parseManifest('# c\n\n  a/b/  \nc.txt\n'), [
      { path: 'a/b', folder: true },
      { path: 'c.txt', folder: false },
    ])
    for (const bad of ['/abs', '../up', 'a/../b', 'docs/*.md', 'a/{b,c}'])
      assert.throws(() => parseManifest(bad), /private-paths\.txt:1/, bad)
  })
})

describe('the overlay', () => {
  test('replaces and adds files, copies nothing of its own README, and is gone afterwards', () => {
    const repo = fixture({
      'scripts/cut/public/AGENTS.md': 'public rules\n',
      'scripts/cut/public/docs/guide.md': 'a public guide\n',
    })
    const out = join(tmp('out'), 'tree')
    const r = make(repo, out)
    assert.equal(r.status, 0, r.err)
    assert.equal(readFileSync(join(out, 'AGENTS.md'), 'utf8'), 'public rules\n')
    assert.equal(readFileSync(join(out, 'docs/guide.md'), 'utf8'), 'a public guide\n')
    assert.ok(
      !existsSync(join(out, 'scripts/cut')),
      'the manifest and the overlay folder are removed',
    )
    assert.match(r.out, /replaced AGENTS\.md\n/)
    assert.match(r.out, /added docs\/guide\.md\n/)
    assert.equal(
      readFileSync(join(out, 'README.md'), 'utf8'),
      'private readme\n',
      'the overlay README is not the root README',
    )
  })

  test('README.public.md becomes the root README.md', () => {
    const out = join(tmp('out'), 'tree')
    const r = make(fixture({ 'scripts/cut/public/README.public.md': 'public readme\n' }), out)
    assert.equal(r.status, 0, r.err)
    assert.equal(readFileSync(join(out, 'README.md'), 'utf8'), 'public readme\n')
    assert.ok(!existsSync(join(out, 'README.public.md')))
  })

  test('an overlay file that would land in a removed path fails', () => {
    const repo = fixture({ 'scripts/cut/public/vault/private/note.md': 'oops\n' })
    const r = make(repo, join(tmp('out'), 'tree'))
    assert.equal(r.status, 1)
    assert.match(r.err, /land in a removed path: vault\/private\/note\.md/)
  })

  test('an empty overlay (its README only) works, and so does no overlay folder at all', () => {
    assert.equal(make(fixture(), join(tmp('out'), 'tree')).status, 0)
    const repo = fixture({ 'scripts/cut/public/README.md': null })
    assert.equal(make(repo, join(tmp('out'), 'tree')).status, 0)
  })
})

describe('package.json', () => {
  test('drops only the commands that named a removed path and leaves every other byte as it was', () => {
    const out = join(tmp('out'), 'tree')
    const r = make(fixture(), out)
    assert.equal(r.status, 0, r.err)
    const text = readFileSync(join(out, 'package.json'), 'utf8')
    assert.equal(
      text,
      PACKAGE.replace(' && python3 scripts/checks/private.py', ''),
      'the check:docs line lost one command and nothing else changed',
    )
    assert.match(
      r.out,
      /package\.json: dropped `python3 scripts\/checks\/private\.py` from check:docs/,
    )
  })

  test('a package.json with no command naming a removed path is not rewritten or reported', () => {
    const repo = fixture({ 'scripts/cut/private-paths.txt': 'vault/private/\n' })
    const out = join(tmp('out'), 'tree')
    const r = make(repo, out)
    assert.equal(r.status, 0, r.err)
    assert.equal(readFileSync(join(out, 'package.json'), 'utf8'), PACKAGE)
    assert.doesNotMatch(r.out, /package\.json/)
  })

  test('every command that is left still points at a file that exists', () => {
    const out = join(tmp('out'), 'tree')
    assert.equal(make(fixture(), out).status, 0)
    const scripts = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')).scripts
    for (const command of Object.values(scripts).flatMap((v) => v.split(' && '))) {
      const file = /^python3 (\S+)$/.exec(command)?.[1]
      if (file) assert.ok(existsSync(join(out, file)), `${file} is named by a script`)
    }
  })

  test('a script left with no command is an error, not a silent empty script', () => {
    const text = '{ "scripts": { "only": "python3 scripts/checks/private.py" } }\n'
    assert.throws(() => rewriteScripts(text, ['scripts/checks/private.py']), /would be left empty/)
    const repo = fixture({ 'package.json': text })
    const r = make(repo, join(tmp('out'), 'tree'))
    assert.equal(r.status, 1)
    assert.match(r.err, /would be left empty/)
  })

  test('a command is dropped for a removed folder or a file inside it, not for a path that only shares its prefix', () => {
    const drops = (command, removed) =>
      rewriteScripts(`{ "scripts": { "a": "keep && ${command}" } }\n`, removed).notes.length
    assert.equal(drops('x vault/private', ['vault/private']), 1, 'the folder itself')
    assert.equal(drops('x vault/private/plans.md', ['vault/private']), 1, 'a file inside it')
    assert.equal(
      drops('x ./vault/private/', ['vault/private']),
      1,
      'with a leading ./ and a trailing /',
    )
    assert.equal(drops('x vault/private-notes', ['vault/private']), 0, 'a longer folder name')
    assert.equal(drops('x vault/privates.md', ['vault/private']), 0, 'a longer file name')
    assert.equal(
      drops('x not-vault/private/a', ['vault/private']),
      0,
      'the same names under another folder',
    )
  })
})

describe('the output folder', () => {
  test('refuses a non-empty folder and leaves it exactly as it was', () => {
    const out = tmp('out')
    writeFileSync(join(out, 'keep.txt'), 'mine\n')
    const r = make(fixture(), out)
    assert.equal(r.status, 1)
    assert.match(r.err, /is not empty/)
    assert.deepEqual(readdirSync(out), ['keep.txt'])
  })

  test('accepts an empty folder and creates a missing one, and needs --out', () => {
    assert.equal(make(fixture(), tmp('out')).status, 0)
    assert.equal(make(fixture(), join(tmp('out'), 'a', 'b')).status, 0)
    const r = spawnSync('node', [TOOL], { encoding: 'utf8' })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /usage: make-public-tree\.mjs --out/)
  })
})

describe('the export', () => {
  /** A fake home holding a hostile git setup: a global attributes file and autocrlf, reached three ways. */
  function hostileHome() {
    const home = tmp('home')
    mkdirSync(join(home, '.config/git'), { recursive: true })
    writeFileSync(join(home, '.config/git/attributes'), '*.md export-ignore\n*.ts export-ignore\n')
    writeFileSync(join(home, 'attrs'), '*.md export-ignore\n')
    const config = join(home, 'hostile-gitconfig')
    writeFileSync(config, `[core]\n\tautocrlf = true\n\tattributesFile = ${join(home, 'attrs')}\n`)
    writeFileSync(
      join(home, '.gitconfig'),
      `[core]\n\tautocrlf = true\n\tattributesFile = ${join(home, 'attrs')}\n`,
    )
    return {
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_GLOBAL: config,
      GIT_DIR: join(home, 'nope'),
    }
  }

  test('is not changed by the caller git config: attributes, autocrlf, GIT_DIR', () => {
    const repo = fixture({ 'notes.md': 'a note\n', 'src/two.ts': 'export {}\n' })
    const plain = join(tmp('out'), 'tree')
    assert.equal(make(repo, plain).status, 0)
    const out = join(tmp('out'), 'tree')
    const r = makeWith(hostileHome(), repo, out)
    assert.equal(r.status, 0, r.err)
    assert.deepEqual(tree(out), tree(plain), 'the same files as with no hostile setup')
    for (const f of tree(plain))
      assert.equal(readFileSync(join(out, f), 'utf8'), readFileSync(join(plain, f), 'utf8'), f)
    assert.ok(existsSync(join(out, 'notes.md')), 'a .md file is still there')
  })

  test('fails, before any removal, when the repository own .gitattributes changes the export', () => {
    const repo = fixture({ '.gitattributes': 'notes.md export-ignore\n', 'notes.md': 'a note\n' })
    const out = join(tmp('out'), 'tree')
    const r = make(repo, out)
    assert.equal(r.status, 1)
    assert.match(r.err, /exported folder differs from the tree of HEAD in 1 path/)
    assert.match(r.err, /notes\.md: in the git tree but not in the folder/)
    assert.ok(existsSync(join(out, 'vault/private/plans.md')), 'nothing had been removed yet')
  })

  test('fails when export-subst rewrites a byte', () => {
    const repo = fixture({
      '.gitattributes': 'stamp.txt export-subst\n',
      'stamp.txt': 'id $Format:%h$\n',
    })
    const r = make(repo, join(tmp('out'), 'tree'))
    assert.equal(r.status, 1)
    assert.match(r.err, /stamp\.txt: differs/)
  })
})

describe('overlay files that cannot be copied', () => {
  test('a link is refused, and so is a file that would replace a folder', () => {
    const repo = fixture()
    symlinkSync('README.md', join(repo, 'scripts/cut/public/AGENTS.md'))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'a link')
    const link = make(repo, join(tmp('out'), 'tree'))
    assert.equal(link.status, 1)
    assert.match(link.err, /AGENTS\.md is not a regular file; links are not supported/)
    const repo2 = fixture({ 'scripts/cut/public/src': 'a file where the tree has a folder\n' })
    const dir = make(repo2, join(tmp('out'), 'tree'))
    assert.equal(dir.status, 1)
    assert.match(dir.err, /would replace the folder src/)
  })
})

describe('other failures', () => {
  test('an unreadable ref, an --out that is a file, and a ref with no manifest', () => {
    const repo = fixture()
    const bad = make(repo, join(tmp('out'), 'tree'), '--ref', 'no-such-ref')
    assert.equal(bad.status, 1)
    assert.match(bad.err, /git archive failed/)
    const file = join(tmp('out'), 'afile')
    writeFileSync(file, 'x')
    assert.match(make(repo, file).err, /exists and is not a folder/)
    git(repo, 'rm', '-q', '-r', 'scripts/cut')
    git(repo, 'commit', '-q', '-m', 'no manifest')
    assert.match(
      make(repo, join(tmp('out'), 'tree')).err,
      /has no scripts\/cut\/private-paths\.txt/,
    )
  })

  test('package.json that cannot be edited safely (the script text appears twice) is an error', () => {
    const text =
      '{ "scripts": { "a": "keep && x vault/private", "b": "keep && x vault/private" } }\n'
    assert.throws(() => rewriteScripts(text, ['vault/private']), /cannot edit script "a" safely/)
  })
})
