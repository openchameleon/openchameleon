/**
 * The cut's leak scan, proven both ways: each mode finds a planted needle (in text, in a binary file, in an old
 * blob a later commit deleted, in a commit message, in an author email), and does not fire on the look-alikes
 * (a needle's substring inside an unrelated word, a public repository URL, an example email address). The
 * needles here are made up; the real ones are never read (`LEAK_NEEDLES_FILE=/dev/null`).
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CUT_RULES, findings, labelPath } from '../../scripts/cut/lib.mjs'
import { scanHistory, scanTree } from '../../scripts/cut/leak-scan.mjs'
import { pullRequestTexts, scanTexts } from '../../scripts/cut/pr-text-scan.mjs'
import { entriesOf } from '../../scripts/cut/install-check.mjs'
import { parseExtraNeedles, scan, CUT_NEEDLES, NEEDLES } from '../../scripts/verify-tarballs.mjs'
import {
  FOLDER,
  GITHUB_TOKEN,
  HOME_PATH,
  LOG_DOC,
  OLD_OWNER_URL,
  PLANNING_DOC,
  WORK_EMAIL,
  mail,
  numbered,
} from './planted.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPTS = join(ROOT, 'scripts')
// Needle #1 is anchored (a word on its own); #2 is a private repository name shape.
const FIXTURE_NEEDLES = String.raw`# made-up needles
\bzzacme\b
zz-hidden-repo-[a-z]+`
const PRIVATE = parseExtraNeedles(FIXTURE_NEEDLES)
const RULES = [...CUT_RULES, ...PRIVATE]
// Every value the rules flag is built at run time (planted.mjs), so this file never holds the flagged text.
const HOME = HOME_PATH
const TOKEN = GITHUB_TOKEN
const CHILD_ENV = {
  ...process.env,
  LEAK_NEEDLES_FILE: '/dev/null',
  LEAK_SCAN_EXTRA: FIXTURE_NEEDLES,
}
const names = (hits) => hits.map((h) => h.rule).sort()
const sandbox = []
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), `cut-test-${prefix}-`))
  sandbox.push(d)
  return d
}
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

describe('the rules', () => {
  test('each public rule fires on its plant', () => {
    const plants = {
      'email address': `contact ${WORK_EMAIL}`,
      'old owner repository URL': OLD_OWNER_URL,
      'private documentation folder': `see ${FOLDER}`,
      'private document name': `see ${PLANNING_DOC}`,
      'internal numbered doc': `see ${numbered('42', 'EXAMPLE-SPEC')}`,
      'absolute home path': `at ${HOME}`,
      'GitHub token': TOKEN,
    }
    for (const [rule, text] of Object.entries(plants))
      assert.ok(scan(text, CUT_NEEDLES).includes(rule), `${rule} must fire`)
  })

  test('look-alikes do not fire', () => {
    for (const text of [
      'https://github.com/openchameleon/openchameleon',
      'user@example.com',
      'probe@example.invalid',
      'someone@example-employer.test',
      'a@mail.example.org and b@host.localhost and c@x.example',
      'built by 29205469+someone@users.noreply.github.com',
      'git@github.com:openchameleon/openchameleon.git',
      'install @openchameleon/s3 or pkg@1.2.3',
      'src/internal-helpers and an internal API',
    ])
      assert.deepEqual(findings(text, CUT_RULES), [], text)
  })

  test('a real-looking address still fires beside the reserved names', () => {
    for (const host of [
      'corp-zz.io',
      'example.io',
      'latest.io',
      'test.io',
      'example.com.evil.io',
      'corp.test.io',
    ])
      assert.deepEqual(names(findings(mail('me', host), CUT_RULES)), ['email address'], host)
  })

  test('a needle written as a high byte is found in a binary file only by the byte-per-character read', () => {
    // The needle matches the single character U+00E9. The file holds the single byte 0xE9, which is not valid
    // UTF-8, so only the one-byte-per-character read can see it.
    const high = [...CUT_RULES, ...parseExtraNeedles(String.raw`caf\xe9`)]
    const bytes = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9, 0])])
    assert.deepEqual(names(findings(bytes, high)), ['private needle #1'])
    assert.deepEqual(findings(Buffer.from('caf\u00e9'), high).length, 1, 'valid UTF-8 is found too')
    assert.deepEqual(findings(Buffer.from('cafe'), high), [])
  })

  test('a private needle fires when anchored, and not on a substring of another word', () => {
    assert.deepEqual(names(findings('works at zzacme.', RULES)), ['private needle #1'])
    for (const text of ['zzacmeology', 'xzzacme', 'zzacmecorp'])
      assert.deepEqual(findings(text, RULES), [], text)
  })

  test('every top-level document of the private folder is matched by name (drift check)', () => {
    const r = spawnSync('git', ['-C', ROOT, 'ls-files', FOLDER], { encoding: 'utf8' })
    const docs = r.stdout
      .split('\n')
      .filter((f) => new RegExp(`^${FOLDER}/[^/]+\\.md$`).test(f))
      .map((f) => f.split('/').pop())
    for (const doc of docs)
      assert.notDeepEqual(scan(doc, [...NEEDLES, ...CUT_NEEDLES]), [], `${doc} must be matched`)
  })

  test('a path that matches a rule is withheld from the report', () => {
    const { label, inPath } = labelPath('notes/zzacme.txt', RULES, 3)
    assert.ok(!label.includes('zzacme'))
    assert.deepEqual(names(inPath), ['private needle #1'])
    assert.equal(labelPath('notes/plain.txt', RULES, 4).label, 'notes/plain.txt')
  })
})

describe('snapshot scan', () => {
  let dir
  let result
  before(() => {
    dir = tmp('snap')
    writeFileSync(join(dir, 'text.md'), 'we work at zzacme today\n')
    writeFileSync(
      join(dir, 'binary.bin'),
      Buffer.concat([
        Buffer.from([0, 255, 254, 0]),
        Buffer.from('zz-hidden-repo-alpha'),
        Buffer.from([0, 1]),
      ]),
    )
    writeFileSync(join(dir, 'cred.js'), `const t = '${TOKEN}'\n`)
    writeFileSync(join(dir, 'mail.md'), `write to ${WORK_EMAIL}\n`)
    writeFileSync(join(dir, 'home.md'), `see ${HOME}\n`)
    writeFileSync(join(dir, 'links.md'), `[x](${FOLDER}/a.md) and ${LOG_DOC}\n`)
    writeFileSync(join(dir, 'url.md'), `${OLD_OWNER_URL}\n`)
    writeFileSync(join(dir, 'zzacme.txt'), 'harmless body\n')
    symlinkSync('points-at-zzacme', join(dir, 'link'))
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, '.git', 'config'), 'zzacme\n')
    writeFileSync(
      join(dir, 'clean.md'),
      [
        'zzacmeology and xzzacme',
        'https://github.com/openchameleon/openchameleon',
        'user@example.com',
        'a@users.noreply.github.com',
        '',
      ].join('\n'),
    )
    result = scanTree(dir, RULES)
  })

  const hitsFor = (file) => names(result.hits.filter((h) => h.where === file))

  test('finds a planted needle in a text file and in a binary file', () => {
    assert.deepEqual(hitsFor('text.md'), ['private needle #1'])
    assert.deepEqual(hitsFor('binary.bin'), ['private needle #2'])
  })

  test('finds each public plant', () => {
    assert.deepEqual(hitsFor('cred.js'), ['GitHub token'])
    assert.deepEqual(hitsFor('mail.md'), ['email address'])
    assert.deepEqual(hitsFor('home.md'), ['absolute home path'])
    assert.deepEqual(
      hitsFor('links.md'),
      [
        'private document name',
        'private documentation folder',
        'private/internal repo reference',
      ].sort(),
    )
    assert.deepEqual(hitsFor('url.md'), ['old owner repository URL'])
  })

  test('scans a symlink by its text, skips the .git folder, and withholds a matching path', () => {
    assert.deepEqual(hitsFor('link'), ['private needle #1'])
    assert.equal(
      result.hits.some((h) => h.where.includes('.git')),
      false,
    )
    const inName = result.hits.filter((h) => h.where.startsWith('<path #'))
    assert.deepEqual(names(inName), ['private needle #1 (in the path)'])
    assert.ok(!JSON.stringify(result.hits).includes('zzacme.txt'))
  })

  test('scans a nested .git folder (only the top-level one is left to the history scan)', () => {
    const d = tmp('nested-git')
    mkdirSync(join(d, 'vendor', '.git'), { recursive: true })
    writeFileSync(join(d, 'vendor', '.git', 'config'), 'zzacme\n')
    mkdirSync(join(d, '.git'))
    writeFileSync(join(d, '.git', 'config'), 'zzacme\n')
    writeFileSync(join(d, 'a.md'), 'ok\n')
    const { hits } = scanTree(d, RULES)
    assert.deepEqual(
      hits.map((h) => h.where),
      [join('vendor', '.git', 'config')],
    )
  })

  test('does not fire on the look-alikes', () => {
    assert.deepEqual(hitsFor('clean.md'), [])
  })

  test('the CLI exits 1 on hits, 0 on a clean folder, and never prints the needle', () => {
    const run = (target) =>
      spawnSync('node', [join(SCRIPTS, 'cut/leak-scan.mjs'), '--snapshot', target], {
        env: CHILD_ENV,
        encoding: 'utf8',
      })
    const dirty = run(dir)
    assert.equal(dirty.status, 1)
    assert.ok(!(dirty.stdout + dirty.stderr).includes('zzacme'))
    assert.ok(!(dirty.stdout + dirty.stderr).includes('zz-hidden'))
    const clean = tmp('snap-clean')
    writeFileSync(join(clean, 'a.md'), 'nothing to see\n')
    assert.equal(run(clean).status, 0)
    const empty = tmp('snap-empty')
    assert.equal(run(empty).status, 2)
  })

  test('the CLI refuses to run without private needles', () => {
    const r = spawnSync('node', [join(SCRIPTS, 'cut/leak-scan.mjs'), '--snapshot', dir], {
      env: { ...CHILD_ENV, LEAK_SCAN_EXTRA: '' },
      encoding: 'utf8',
    })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /refusing to certify/)
  })
})

describe('history scan', () => {
  const git = (cwd, args, env = {}) => {
    const r = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Tester',
        GIT_COMMITTER_NAME: 'Tester',
        GIT_AUTHOR_EMAIL: '1+tester@users.noreply.github.com',
        GIT_COMMITTER_EMAIL: '1+tester@users.noreply.github.com',
        ...env,
      },
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  const repo = (prefix) => {
    const d = tmp(prefix)
    git(d, ['init', '-q', '-b', 'main'])
    return d
  }

  test('finds a needle in an old blob that a later commit deleted', () => {
    const d = repo('old')
    writeFileSync(join(d, 'old.md'), 'the zzacme plan\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'add'])
    git(d, ['rm', '-q', 'old.md'])
    writeFileSync(join(d, 'new.md'), 'clean\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'remove'])
    const { hits, blobs, commits } = scanHistory(d, RULES)
    assert.equal(commits, 2)
    assert.ok(blobs >= 2)
    assert.deepEqual(names(hits), ['private needle #1'])
    assert.match(hits[0].where, /^old\.md \(blob [0-9a-f]{10}\)$/)
    // the working tree is clean: only the history holds it
    assert.deepEqual(names(scanTree(d, RULES).hits), [])
  })

  test('finds a needle on a branch no one merged, and in a binary blob', () => {
    const d = repo('branch')
    writeFileSync(join(d, 'a.md'), 'clean\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'base'])
    git(d, ['checkout', '-q', '-b', 'side'])
    writeFileSync(
      join(d, 'b.bin'),
      Buffer.concat([Buffer.from([0, 0]), Buffer.from('zz-hidden-repo-beta')]),
    )
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'side'])
    git(d, ['checkout', '-q', 'main'])
    assert.deepEqual(names(scanHistory(d, RULES).hits), ['private needle #2'])
  })

  test('finds a needle in a commit message, and a work email in an author', () => {
    const d = repo('commit')
    writeFileSync(join(d, 'a.md'), 'clean\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'notes from zzacme'], { GIT_AUTHOR_EMAIL: WORK_EMAIL })
    const { hits } = scanHistory(d, RULES)
    const where = (rule) =>
      hits.filter((h) => h.rule === rule).map((h) => h.where.replace(/ [0-9a-f]{10} /, ' <id> '))
    assert.deepEqual(where('private needle #1'), ['commit <id> message'])
    assert.deepEqual(where('email address'), ['commit <id> author'])
  })

  test('finds a needle in an annotated tag message', () => {
    const d = repo('tag')
    writeFileSync(join(d, 'a.md'), 'clean\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'base'])
    git(d, ['tag', '-a', 'v1', '-m', 'for zzacme'])
    const { hits, tags } = scanHistory(d, RULES)
    assert.equal(tags, 1)
    assert.deepEqual(
      hits.map((h) => h.where.replace(/ [0-9a-f]{10} /, ' <id> ')),
      ['tag <id> message'],
    )
  })

  test('a clean history, with the look-alikes, has no hit', () => {
    const d = repo('clean')
    writeFileSync(
      join(d, 'a.md'),
      'zzacmeology https://github.com/openchameleon/openchameleon user@example.com\n',
    )
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'a plain message'])
    assert.deepEqual(scanHistory(d, RULES).hits, [])
  })

  test('the CLI: exit 1 on a hit, 0 when clean, 2 on a non-repository; the needle is never printed', () => {
    const dirty = repo('cli-dirty')
    writeFileSync(join(dirty, 'a.md'), 'zzacme\n')
    git(dirty, ['add', '.'])
    git(dirty, ['commit', '-q', '-m', 'x'])
    const run = (target) =>
      spawnSync('node', [join(SCRIPTS, 'cut/leak-scan.mjs'), '--history', target], {
        env: CHILD_ENV,
        encoding: 'utf8',
      })
    const r = run(dirty)
    assert.equal(r.status, 1)
    assert.ok(!(r.stdout + r.stderr).includes('zzacme'))
    const clean = repo('cli-clean')
    writeFileSync(join(clean, 'a.md'), 'ok\n')
    git(clean, ['add', '.'])
    git(clean, ['commit', '-q', '-m', 'y'])
    assert.equal(run(clean).status, 0)
    assert.equal(run(tmp('not-a-repo')).status, 2)
  })
})

describe('pull request text', () => {
  const view = {
    title: 'A plain title',
    body: 'plain body',
    headRefName: 'feature/x',
    comments: [{ body: 'looks fine' }, { body: 'we met at zzacme' }],
    reviews: [{ body: '' }],
    commits: [
      {
        messageHeadline: 'a change',
        messageBody: '',
        authors: [{ name: 'T', email: WORK_EMAIL }],
      },
    ],
  }

  test('finds a needle in a comment and an email in a commit author, and names the place', () => {
    const hits = scanTexts(
      pullRequestTexts(7, view, [{ body: 'inline: zz-hidden-repo-gamma' }]),
      RULES,
    )
    assert.deepEqual(
      hits.map((h) => `${h.rule} @ ${h.where}`).sort(),
      [
        'email address @ pr 7 commit 1 author',
        'private needle #1 @ pr 7 comment 2',
        'private needle #2 @ pr 7 inline comment 1',
      ].sort(),
    )
  })

  test('a clean pull request, with look-alikes, has no hit', () => {
    const clean = { ...view, comments: [{ body: 'zzacmeology, user@example.com' }], commits: [] }
    assert.deepEqual(scanTexts(pullRequestTexts(8, clean), RULES), [])
  })

  test('the CLI reads through gh (a stub here) and exits 1 on a hit', () => {
    const bin = tmp('gh')
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh\nif [ "$1" = api ]; then echo '[[]]'; else echo '${JSON.stringify(view)}'; fi\n`,
    )
    chmodSync(join(bin, 'gh'), 0o755)
    const r = spawnSync('node', [join(SCRIPTS, 'cut/pr-text-scan.mjs'), 'o/r', '7'], {
      env: { ...CHILD_ENV, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /private needle #1/)
    assert.ok(!(r.stdout + r.stderr).includes('zzacme'))
  })
})

describe('install check', () => {
  test('entries come from the exports map: both conditions, no wildcards', () => {
    const entries = entriesOf('pkg', {
      exports: {
        '.': { import: { default: './a.js' }, require: { default: './a.cjs' } },
        './sub': { import: './s.js' },
        './glob/*': './g/*.js',
        './package.json': './package.json',
      },
    })
    assert.deepEqual(entries, [
      { spec: 'pkg', import: true, require: true },
      { spec: 'pkg/sub', import: true, require: false },
    ])
  })
})

describe('check:cut end to end on a small made-up cut', () => {
  const pkg = (root, name, dist) => {
    const d = join(root, 'packages', name)
    mkdirSync(join(d, 'dist'), { recursive: true })
    writeFileSync(
      join(d, 'package.json'),
      JSON.stringify({
        name: `zz-${name}`,
        version: '1.0.0',
        files: ['dist'],
        exports: { '.': { import: './dist/index.js', require: './dist/index.cjs' } },
      }),
    )
    writeFileSync(join(d, 'dist', 'index.js'), dist ?? 'export const a = 1\n')
    writeFileSync(join(d, 'dist', 'index.cjs'), 'module.exports = { a: 1 }\n')
  }
  const run = (dir) =>
    spawnSync('node', [join(SCRIPTS, 'cut/check-cut.mjs'), dir], {
      env: CHILD_ENV,
      encoding: 'utf8',
    })

  test('a clean cut passes; a needle in a built file, or a missing entry, fails', () => {
    const ok = tmp('e2e-ok')
    pkg(ok, 'one')
    pkg(ok, 'two')
    const pass = run(ok)
    assert.equal(pass.status, 0, pass.stdout + pass.stderr)
    assert.match(pass.stdout, /the cut is clean/)

    const leaky = tmp('e2e-leak')
    pkg(leaky, 'one', 'export const a = "zzacme"\n')
    const fail = run(leaky)
    assert.equal(fail.status, 1)
    assert.match(fail.stderr + fail.stdout, /private needle #1/)

    const broken = tmp('e2e-broken')
    pkg(broken, 'one')
    rmSync(join(broken, 'packages', 'one', 'dist', 'index.cjs'))
    assert.equal(run(broken).status, 1)

    const unbuilt = tmp('e2e-unbuilt')
    pkg(unbuilt, 'one')
    rmSync(join(unbuilt, 'packages', 'one', 'dist'), { recursive: true })
    const nb = run(unbuilt)
    assert.equal(nb.status, 1)
    assert.match(nb.stderr, /no dist\//)
  })

  const commitAll = (d, msg) => {
    for (const args of [
      ['add', '-A'],
      ['commit', '-q', '-m', msg],
    ]) {
      const r = spawnSync('git', ['-C', d, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'T',
          GIT_COMMITTER_NAME: 'T',
          GIT_AUTHOR_EMAIL: '1+t@users.noreply.github.com',
          GIT_COMMITTER_EMAIL: '1+t@users.noreply.github.com',
        },
      })
      assert.equal(r.status, 0, r.stderr)
    }
  }

  test('the history step: a needle only in a deleted blob fails a git-initialised cut', () => {
    const d = tmp('e2e-history')
    pkg(d, 'one')
    spawnSync('git', ['-C', d, 'init', '-q', '-b', 'main'])
    writeFileSync(join(d, 'old.md'), 'the zzacme plan\n')
    commitAll(d, 'add')
    rmSync(join(d, 'old.md'))
    commitAll(d, 'remove')
    const r = run(d)
    assert.equal(r.status, 1)
    assert.match(r.stdout, /history: \d+ blob/)
    assert.match(r.stderr, /check-cut history: private needle #1/)
    assert.ok(!/check-cut snapshot/.test(r.stderr), 'the working tree is clean')
    assert.ok(!(r.stdout + r.stderr).includes('zzacme'))
  })

  test('the tarball step applies the cut rules: a hit made only by packing reaches only that step', () => {
    const d = tmp('e2e-tarball')
    pkg(d, 'one')
    const file = join(d, 'packages', 'one', 'package.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    // `prepack` runs while the tarball is made, after the snapshot scan has read the folder.
    manifest.scripts = {
      prepack: `node -e "require('fs').writeFileSync('dist/made.js','// me@corp-'+'zz.io')"`,
    }
    writeFileSync(file, JSON.stringify(manifest))
    const r = run(d)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /tarball contains email address/)
    assert.ok(!/check-cut snapshot/.test(r.stderr), 'the folder itself is clean')
    // Without --cut the same tarball passes: the rule is the cut's.
    const plain = spawnSync('node', [join(SCRIPTS, 'verify-tarballs.mjs'), '--root', d], {
      env: CHILD_ENV,
      encoding: 'utf8',
    })
    assert.equal(plain.status, 0, plain.stdout + plain.stderr)
  })

  test('refuses to run without private needles', () => {
    const d = tmp('e2e-noneedle')
    pkg(d, 'one')
    const r = spawnSync('node', [join(SCRIPTS, 'cut/check-cut.mjs'), d], {
      env: { ...CHILD_ENV, LEAK_SCAN_EXTRA: '' },
      encoding: 'utf8',
    })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /refusing to certify/)
  })
})
