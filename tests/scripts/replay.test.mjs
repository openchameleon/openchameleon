/**
 * The replay tool, proven on a made-up tree: commits come out in plan order with the plan's dates and the given
 * author and committer, and nothing from a hostile git setup reaches them; the last tree equals the input byte
 * for byte (and the tool fails when git would change a byte); a file no layer matches is reported and lands in
 * the last commit; an empty output folder is required. Every fixture is invented here.
 */
import { test, describe, after } from 'node:test'
import { Buffer } from 'node:buffer'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { globMatcher, loadPlan, parseAuthor } from '../../scripts/cut/replay.mjs'

const TOOL = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/cut/replay.mjs')
const AUTHOR = 'Public Author <1234+public-author@users.noreply.github.com>'
const sandbox = []
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), `cut-replay-${prefix}-`))
  sandbox.push(d)
  return d
}
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

function makeTree(files) {
  const dir = tmp('tree')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}
const TREE = {
  'package.json': '{}\n',
  '.gitignore': 'dist\n',
  'src/a.ts': 'a\n',
  'src/b.ts': 'b\n',
  'docs/guide.md': 'guide\n',
  'bin/run.sh': '#!/bin/sh\n',
}
const PLAN = [
  {
    message: 'Set up tooling',
    date: '2026-09-12T12:33:46-07:00',
    paths: ['package.json', '.gitignore'],
  },
  {
    message: 'Add the source\n\nIn two files.',
    date: '2026-11-26T11:51:22-08:00',
    paths: ['src/**'],
  },
  { message: 'Add the guide', date: '2026-11-27T21:14:19Z', paths: ['docs/', 'bin/**'] },
]
const writePlan = (plan) => {
  const file = join(tmp('plan'), 'plan.json')
  writeFileSync(file, JSON.stringify(plan))
  return file
}

/** Run the CLI with a clean environment plus `env`; returns the exit status and both streams. */
function replayCli({
  tree,
  plan = PLAN,
  out = join(tmp('out'), 'repo'),
  author = AUTHOR,
  env = {},
}) {
  const r = spawnSync(
    'node',
    [TOOL, '--tree', tree, '--plan', writePlan(plan), '--out', out, '--author', author],
    {
      env: { PATH: process.env.PATH, ...env },
      encoding: 'utf8',
    },
  )
  return { status: r.status, out: r.stdout, err: r.stderr, repo: out }
}
const gitIn = (repo, ...args) => {
  const r = spawnSync('git', args, {
    cwd: repo,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

describe('the commits', () => {
  test('are in plan order, with the plan dates and messages and the given author and committer', () => {
    const r = replayCli({ tree: makeTree(TREE) })
    assert.equal(r.status, 0, r.err)
    const log = gitIn(r.repo, 'log', '--reverse', '--format=%an|%ae|%aI|%cn|%ce|%cI|%B%x00')
      .split('\0')
      .map((s) => s.trim())
      .filter(Boolean)
    assert.equal(log.length, 3)
    const expect = [
      ['2026-09-12T12:33:46-07:00', 'Set up tooling'],
      ['2026-11-26T11:51:22-08:00', 'Add the source\n\nIn two files.'],
      ['2026-11-27T21:14:19Z', 'Add the guide'],
    ]
    log.forEach((entry, i) => {
      const [an, ae, ad, cn, ce, cd, ...message] = entry.split('|')
      assert.deepEqual(
        [an, ae, cn, ce],
        Array(2).fill(['Public Author', '1234+public-author@users.noreply.github.com']).flat(),
      )
      assert.equal(new Date(ad).getTime(), new Date(expect[i][0]).getTime(), 'author date')
      assert.equal(new Date(cd).getTime(), new Date(expect[i][0]).getTime(), 'committer date')
      assert.equal(message.join('|'), expect[i][1])
    })
    assert.match(r.out, /3 commit\(s\)/)
  })

  test('each layer holds only the files its globs match that no earlier layer took', () => {
    const tree = makeTree({ ...TREE, 'src/also.ts': 'x\n' })
    const plan = [
      { message: 'one', date: '2026-01-01T00:00:00Z', paths: ['src/a.ts'] },
      { message: 'two', date: '2026-01-02T00:00:00Z', paths: ['src/**'] },
      { message: 'three', date: '2026-01-03T00:00:00Z', paths: ['**'] },
    ]
    const r = replayCli({ tree, plan })
    assert.equal(r.status, 0, r.err)
    const files = gitIn(r.repo, 'log', '--reverse', '--name-only', '--format=--%s')
      .split('--')
      .filter(Boolean)
    assert.deepEqual(
      files.map((s) => s.trim().split('\n').filter(Boolean)),
      [
        ['one', 'src/a.ts'],
        ['two', 'src/also.ts', 'src/b.ts'],
        ['three', '.gitignore', 'bin/run.sh', 'docs/guide.md', 'package.json'],
      ],
    )
  })

  test('nothing from a hostile git setup reaches them: not its identity, template, hooks or environment', () => {
    const home = tmp('home')
    const hook = join(home, 'hooks')
    mkdirSync(hook)
    writeFileSync(join(hook, 'pre-commit'), `#!/bin/sh\ntouch ${join(home, 'hook-ran')}\n`)
    chmodSync(join(hook, 'pre-commit'), 0o755)
    writeFileSync(join(home, 'template.txt'), 'TEMPLATE-LINE\n')
    const hostile = join(home, 'hostile-gitconfig')
    writeFileSync(
      hostile,
      `[user]\n\tname = Someone Else\n\temail = someone.else@corp.example\n[commit]\n\ttemplate = ${join(home, 'template.txt')}\n\tgpgsign = true\n[core]\n\thooksPath = ${hook}\n`,
    )
    const r = replayCli({
      tree: makeTree(TREE),
      env: {
        HOME: home,
        XDG_CONFIG_HOME: home,
        GIT_CONFIG_GLOBAL: hostile,
        GIT_AUTHOR_NAME: 'Env Author',
        GIT_AUTHOR_EMAIL: 'env.author@corp.example',
        GIT_COMMITTER_NAME: 'Env Committer',
        GIT_COMMITTER_EMAIL: 'env.committer@corp.example',
        GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z',
        GIT_DIR: join(home, 'not-a-repo'),
        TZ: 'Asia/Tokyo',
      },
    })
    assert.equal(r.status, 0, r.err)
    const raw = gitIn(r.repo, 'log', '--format=%an %ae %cn %ce %ad %cd%n%B', '--date=iso-strict')
    assert.doesNotMatch(raw, /Someone|Env |corp\.example|TEMPLATE-LINE|2001-01-01|Asia|\+09:00/)
    assert.match(raw, /Public Author 1234\+public-author@users\.noreply\.github\.com Public Author/)
    assert.ok(!existsSync(join(home, 'hook-ran')), 'the hostile pre-commit hook did not run')
    assert.equal(gitIn(r.repo, 'config', '--local', '--list').includes('someone'), false)
    assert.equal(gitIn(r.repo, 'status', '--porcelain'), '')
    assert.ok(!existsSync(join(home, 'not-a-repo')))
  })
})

describe('the final tree', () => {
  test('equals the input byte for byte, with executable files and links kept', () => {
    const tree = makeTree(TREE)
    writeFileSync(join(tree, 'bin/blob.bin'), Buffer.from([0, 255, 13, 10, 1]))
    chmodSync(join(tree, 'bin/run.sh'), 0o755)
    symlinkSync('src/a.ts', join(tree, 'link-to-a'))
    const r = replayCli({ tree })
    assert.equal(r.status, 0, r.err)
    const listing = gitIn(r.repo, 'ls-tree', '-r', 'HEAD')
    assert.match(listing, /^100755 blob \w+\tbin\/run\.sh$/m)
    assert.match(listing, /^120000 blob \w+\tlink-to-a$/m)
    assert.equal(gitIn(r.repo, 'status', '--porcelain'), '')
    assert.equal(
      gitIn(r.repo, 'rev-parse', 'HEAD:bin/blob.bin'),
      gitIn(tree, 'hash-object', '--no-filters', join(tree, 'bin/blob.bin')),
      'a binary file with a CRLF in it is the same blob',
    )
  })

  test('keeps a tracked file that a .gitignore line would ignore', () => {
    const tree = makeTree({
      ...TREE,
      '.gitignore': 'kept-anyway.txt\n',
      'kept-anyway.txt': 'tracked\n',
    })
    const r = replayCli({ tree })
    assert.equal(r.status, 0, r.err)
    assert.match(gitIn(r.repo, 'ls-files'), /^kept-anyway\.txt$/m)
  })

  test('fails when git would change a byte on the way in', () => {
    const tree = makeTree({ ...TREE, '.gitattributes': '* text eol=lf\n' })
    writeFileSync(join(tree, 'src/a.ts'), 'line one\r\nline two\r\n')
    const r = replayCli({ tree })
    assert.equal(r.status, 1)
    assert.match(r.err, /final commit's tree differs from .* in \d+ path\(s\)/)
    assert.match(r.err, /src\/a\.ts: differs/)
  })
})

describe('layers and glob characters', () => {
  test('a file name with glob characters in it is taken literally by git: x[12].txt does not pull in x1.txt', () => {
    const tree = makeTree({ 'x[12].txt': 'one\n', 'x1.txt': 'two\n', 'y.txt': 'y\n' })
    const plan = [
      { message: 'first', date: '2026-01-01T00:00:00Z', paths: ['x[12].txt'] },
      { message: 'second', date: '2026-01-02T00:00:00Z', paths: ['**'] },
    ]
    const r = replayCli({ tree, plan })
    assert.equal(r.status, 0, r.err)
    const first = gitIn(r.repo, 'show', '--name-only', '--format=', 'HEAD~1').trim().split('\n')
    assert.deepEqual(first, ['x[12].txt'])
  })
})

describe('files no layer takes', () => {
  test('are reported by path and land in a last commit with the last plan date', () => {
    const tree = makeTree({ ...TREE, 'extra/one.txt': '1\n', 'extra/two.txt': '2\n' })
    const r = replayCli({ tree })
    assert.equal(r.status, 0, r.err)
    assert.match(r.out, /2 file\(s\) matched no layer and are in the last commit/)
    assert.match(r.out, /^ {2}extra\/one\.txt$/m)
    assert.match(r.out, /^ {2}extra\/two\.txt$/m)
    assert.match(r.out, /4 commit\(s\)/)
    const last = gitIn(r.repo, 'log', '-1', '--format=%s|%aI', '--name-only').trim().split('\n')
    assert.equal(last[0].split('|')[0], 'Add the remaining files')
    assert.equal(
      new Date(last[0].split('|')[1]).getTime(),
      new Date('2026-11-27T21:14:19Z').getTime(),
    )
    assert.deepEqual(last.slice(1).filter(Boolean), ['extra/one.txt', 'extra/two.txt'])
  })

  test('make no extra commit when every file is taken', () => {
    const r = replayCli({ tree: makeTree(TREE) })
    assert.doesNotMatch(r.out, /matched no layer/)
    assert.equal(gitIn(r.repo, 'rev-list', '--count', 'HEAD').trim(), '3')
  })

  test('a layer that matches nothing new fails, so the plan cannot rot', () => {
    const plan = [
      ...PLAN,
      { message: 'Add nothing', date: '2026-12-01T00:00:00Z', paths: ['src/**'] },
    ]
    const r = replayCli({ tree: makeTree(TREE), plan })
    assert.equal(r.status, 1)
    assert.match(r.err, /plan layer\(s\) 4 match no file/)
  })
})

describe('the output folder', () => {
  test('must be empty: a folder with anything in it is refused and left as it was', () => {
    const out = tmp('out')
    writeFileSync(join(out, 'keep.txt'), 'mine\n')
    const r = replayCli({ tree: makeTree(TREE), out })
    assert.equal(r.status, 1)
    assert.match(r.err, /is not empty/)
    assert.deepEqual(readdirSync(out), ['keep.txt'])
  })

  test('an empty folder and a missing one both work', () => {
    assert.equal(replayCli({ tree: makeTree(TREE), out: tmp('out') }).status, 0)
    assert.equal(replayCli({ tree: makeTree(TREE), out: join(tmp('out'), 'x', 'y') }).status, 0)
  })

  test('a tree that already holds a .git folder is refused', () => {
    const tree = makeTree({ ...TREE, '.git/HEAD': 'ref: refs/heads/main\n' })
    const r = replayCli({ tree })
    assert.equal(r.status, 1)
    assert.match(r.err, /holds a \.git entry/)
  })
})

describe('the arguments', () => {
  test('the author must be a name and an email in angle brackets', () => {
    assert.deepEqual(parseAuthor(AUTHOR), {
      name: 'Public Author',
      email: '1234+public-author@users.noreply.github.com',
    })
    for (const bad of ['Public Author', 'a@b.c', 'Name <not-an-email>', '<a@b.c>', undefined])
      assert.throws(() => parseAuthor(bad), /--author must look like/, String(bad))
    assert.equal(replayCli({ tree: makeTree(TREE), author: 'nobody' }).status, 1)
  })

  test('the plan is checked: a list, a message, a real date, dates that never go backwards, globs', () => {
    const bad = (plan) => {
      const file = writePlan(plan)
      return () => loadPlan(file)
    }
    const ok = { message: 'm', date: '2026-01-01T00:00:00Z', paths: ['a'] }
    assert.throws(bad({}), /non-empty list/)
    assert.throws(bad([]), /non-empty list/)
    assert.throws(bad([{ ...ok, message: ' ' }]), /layer 1: no message/)
    assert.throws(bad([{ ...ok, date: 'yesterday' }]), /layer 1: "date" must look like/)
    for (const date of [
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:60:00Z',
      '2026-01-01T00:00:60Z',
      '2026-01-01T00:00:00',
    ])
      assert.throws(bad([{ ...ok, date }]), /layer 1: "date" must look like/, date)
    assert.throws(
      bad([ok, { ...ok, date: '2025-12-31T00:00:00Z' }]),
      /layer 2: its date is earlier/,
    )
    assert.throws(bad([{ ...ok, paths: [] }]), /layer 1: "paths"/)
    assert.throws(bad([{ ...ok, paths: ['/etc'] }]), /not a path inside the tree/)
    assert.throws(bad([{ ...ok, paths: ['../x'] }]), /not a path inside the tree/)
    assert.deepEqual(loadPlan(writePlan([ok, ok])).length, 2)
  })

  test('missing arguments print the usage and exit 2', () => {
    const r = spawnSync('node', [TOOL, '--tree', 'x'], { encoding: 'utf8' })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /usage: replay\.mjs --tree/)
  })
})

describe('globs', () => {
  const matches = (glob, ...paths) => paths.map((p) => globMatcher(glob)(p))
  test('* stays inside a folder, ** crosses folders, ? is one character', () => {
    assert.deepEqual(matches('src/*.ts', 'src/a.ts', 'src/x/a.ts', 'src/a.js'), [
      true,
      false,
      false,
    ])
    assert.deepEqual(matches('src/**/*.ts', 'src/a.ts', 'src/x/y/a.ts', 'lib/a.ts'), [
      true,
      true,
      false,
    ])
    assert.deepEqual(matches('**/README.md', 'README.md', 'a/b/README.md', 'a/README.mdx'), [
      true,
      true,
      false,
    ])
    assert.deepEqual(matches('a?.ts', 'ab.ts', 'a.ts', 'a/b.ts'), [true, false, false])
  })
  test('{a,b} picks one part, including with a * after it', () => {
    assert.deepEqual(
      matches('src/{hash,bucket}.ts', 'src/hash.ts', 'src/bucket.ts', 'src/other.ts'),
      [true, true, false],
    )
    assert.deepEqual(
      matches(
        'packages/*/{package,tsconfig*}.json',
        'packages/a/package.json',
        'packages/a/tsconfig.build.json',
        'packages/a/x.json',
      ),
      [true, true, false],
    )
    assert.throws(() => globMatcher('src/{a,b'), /unclosed/)
  })
  test('a plain path or a path ending in / also matches everything inside that folder, and only that folder', () => {
    assert.deepEqual(matches('docs', 'docs', 'docs/a.md', 'docs-old/a.md', 'docsx'), [
      true,
      true,
      false,
      false,
    ])
    assert.deepEqual(matches('docs/', 'docs/a/b.md', 'docs', 'docsx/a.md'), [true, false, false])
  })
  test('a dot is a dot and the dotfiles match like any file', () => {
    assert.deepEqual(matches('.env.example', '.env.example', 'xenvxexample'), [true, false])
    assert.deepEqual(matches('**', '.github/ci.yml', 'a'), [true, true])
  })
})
