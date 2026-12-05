/**
 * The pull request text scan in `--env` mode, the one the pull request workflow runs: the title, body and branch
 * name come from the environment and the commits from `git log BASE..HEAD`. Proven both ways: a clean text
 * passes, each public rule fires on a planted text in each place it reads, a private needle fires, and the
 * look-alikes do not. The needles are made up; the real ones are never read (`LEAK_NEEDLES_FILE=/dev/null`).
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCAN_RULES } from '../../scripts/scan/lib.mjs'
import {
  environmentTexts,
  parseCommit,
  parseCommitBatch,
  scanTexts,
  withoutBotTrailers,
} from '../../scripts/scan/pr-text-scan.mjs'
import { parseExtraNeedles } from '../../scripts/verify-tarballs.mjs'
import {
  AWS_KEY,
  FOLDER,
  GITHUB_TOKEN,
  HOME_PATH,
  KEY_HEADER,
  NPM_TOKEN,
  OLD_OWNER_URL,
  PLANNING_DOC,
  RULES_DOC,
  WORK_EMAIL,
  cite,
  mail,
  numbered,
} from './planted.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPT = join(ROOT, 'scripts/scan/pr-text-scan.mjs')
const FIXTURE_NEEDLES = String.raw`# made-up needles
\bzzacme\b
zz-hidden-repo-[a-z]+`
const RULES = [...SCAN_RULES, ...parseExtraNeedles(FIXTURE_NEEDLES)]
const NOREPLY = '1+tester@users.noreply.github.com'
const sandbox = []
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

/** One text per public rule, each written so that no rule matches this source file. */
const PLANTS = {
  'email address': `contact ${WORK_EMAIL}`,
  'old owner repository URL': OLD_OWNER_URL,
  'private documentation folder': `see ${FOLDER}`,
  'private/internal repo reference': `see ${FOLDER}/notes`,
  'reference to a private rules document': `see the ${RULES_DOC}`,
  'private document name': `see ${PLANNING_DOC}`,
  'internal numbered doc': `see ${numbered('42', 'EXAMPLE-SPEC')}`,
  'unresolvable internal citation': `as in ${cite('gap', '4')}`,
  'absolute home path': `at ${HOME_PATH}`,
  'GitHub token': GITHUB_TOKEN,
  'npm token': NPM_TOKEN,
  'AWS access key id': AWS_KEY,
  'private key': KEY_HEADER,
}

const git = (cwd, args, env = {}) => {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: NOREPLY,
      GIT_COMMITTER_EMAIL: NOREPLY,
      ...env,
    },
  })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

/** A repository with a base commit and then one commit per entry; returns the folder and the two ids. */
function repoWith(commits) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-text-env-'))
  sandbox.push(dir)
  git(dir, ['init', '-q', '-b', 'main'])
  writeFileSync(join(dir, 'f.txt'), 'base\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-q', '-m', 'base'])
  const base = git(dir, ['rev-parse', 'HEAD'])
  commits.forEach(({ message, author, committer }, i) => {
    writeFileSync(join(dir, 'f.txt'), `change ${i}\n`)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', message], {
      ...(author ? { GIT_AUTHOR_EMAIL: author } : {}),
      ...(committer ? { GIT_COMMITTER_EMAIL: committer } : {}),
    })
  })
  return { dir, base, head: git(dir, ['rev-parse', 'HEAD']) }
}

/** Run the CLI in `--env` mode inside `dir`. `extra` replaces the private needles; `''` supplies none. */
function run(dir, env, { extra = FIXTURE_NEEDLES } = {}) {
  return spawnSync('node', [SCRIPT, '--env'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      LEAK_NEEDLES_FILE: '/dev/null',
      LEAK_SCAN_EXTRA: extra,
      REQUIRE_NEEDLES: '',
      ...env,
    },
  })
}
const inputs = (repo, over = {}) => ({
  PR_TITLE: 'Add a retry to the store',
  PR_BODY: 'A short body.',
  PR_BRANCH: 'feature/retry',
  BASE_SHA: repo.base,
  HEAD_SHA: repo.head,
  ...over,
})
const out = (r) => r.stdout + r.stderr

describe('--env mode: what is read', () => {
  test('a clean text, with the look-alikes, passes', () => {
    const repo = repoWith([
      { message: 'Add a retry\n\nzzacmeology, user@example.com, a@mail.example.org' },
    ])
    const r = run(
      repo.dir,
      inputs(repo, { PR_BODY: 'see https://github.com/openchameleon/openchameleon' }),
    )
    assert.equal(r.status, 0, out(r))
    assert.match(r.stdout, /pull request text and 1 commit\(s\), 2 private needle\(s\)/)
    assert.match(r.stdout, /clean/)
  })

  test('an empty body is allowed', () => {
    const repo = repoWith([{ message: 'x' }])
    assert.equal(run(repo.dir, inputs(repo, { PR_BODY: '' })).status, 0)
  })

  test('only the commits of BASE..HEAD are read, not the history behind BASE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-text-env-'))
    sandbox.push(dir)
    git(dir, ['init', '-q', '-b', 'main'])
    writeFileSync(join(dir, 'f.txt'), 'old\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'an old message about zzacme'])
    const base = git(dir, ['rev-parse', 'HEAD'])
    writeFileSync(join(dir, 'f.txt'), 'new\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'a clean one'])
    const r = run(dir, inputs({ base, head: git(dir, ['rev-parse', 'HEAD']) }))
    assert.equal(r.status, 0, out(r))
    assert.match(r.stdout, /1 commit\(s\)/)
  })

  test('the places read: title, body, branch name, and each commit message, author and committer', () => {
    const texts = environmentTexts(inputs({ base: 'b', head: 'h' }), [
      parseCommit(
        'a'.repeat(40),
        'tree x\nauthor A <a@x.test> 1 +0000\ncommitter C <c@x.test> 1 +0000\n\nsubject\n',
      ),
    ])
    assert.deepEqual(
      texts.map((t) => t.where),
      [
        'pull request title',
        'pull request body',
        'pull request head branch name',
        `commit ${'a'.repeat(10)} message`,
        `commit ${'a'.repeat(10)} author`,
        `commit ${'a'.repeat(10)} committer`,
      ],
    )
  })
})

describe('--env mode: each rule fires', () => {
  test('every public rule, planted in the title, is found by name', () => {
    for (const [rule, text] of Object.entries(PLANTS)) {
      const hits = scanTexts(
        environmentTexts(inputs({ base: 'b', head: 'h' }, { PR_TITLE: text }), []),
        RULES,
      )
      assert.ok(
        hits.some((h) => h.rule === rule && h.where === 'pull request title'),
        `${rule} must fire in the title`,
      )
    }
  })

  test('a plant in each place fails the CLI with exit 1 and names the place, never the text', () => {
    const repo = repoWith([{ message: 'plain' }])
    const cases = [
      [{ PR_TITLE: PLANTS['GitHub token'] }, 'GitHub token', 'pull request title'],
      [{ PR_BODY: `see ${FOLDER}` }, 'private documentation folder', 'pull request body'],
      [{ PR_BRANCH: 'notes-zzacme' }, 'private needle #1', 'pull request head branch name'],
    ]
    for (const [env, rule, where] of cases) {
      const r = run(repo.dir, inputs(repo, env))
      assert.equal(r.status, 1, `${rule}: ${out(r)}`)
      assert.ok(out(r).includes(`${rule}: 1 place(s)`), out(r))
      assert.ok(out(r).includes(where), out(r))
      for (const text of Object.values(env)) assert.ok(!out(r).includes(text), 'text printed')
    }
  })

  test('a plant in a commit message, an author and a committer', () => {
    const message = repoWith([{ message: `Change\n\nnotes in ${FOLDER}` }])
    const m = run(message.dir, inputs(message))
    assert.equal(m.status, 1, out(m))
    assert.match(m.stderr, /private documentation folder: 1 place/)
    assert.match(m.stderr, /commit [0-9a-f]{10} message/)

    const author = repoWith([{ message: 'plain', author: WORK_EMAIL }])
    const a = run(author.dir, inputs(author))
    assert.equal(a.status, 1, out(a))
    assert.match(a.stderr, /email address: 1 place/)
    assert.match(a.stderr, /author/)
    assert.ok(!out(a).includes(WORK_EMAIL))

    const committer = repoWith([{ message: 'plain', committer: WORK_EMAIL }])
    const c = run(committer.dir, inputs(committer))
    assert.equal(c.status, 1, out(c))
    assert.match(c.stderr, /committer/)
  })

  test('a private needle fires, is named by number and is never printed', () => {
    const repo = repoWith([{ message: 'plain' }])
    const r = run(repo.dir, inputs(repo, { PR_BODY: 'met at zz-hidden-repo-delta' }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /private needle #2/)
    assert.ok(!out(r).includes('zz-hidden-repo-delta'))
  })

  const BOT = `Signed-off-by: dependabot[bot] <${mail('support', 'github.com')}>`

  test('the squash-merge committer and the exact Dependabot trailer in the final block do not fire', () => {
    const repo = repoWith([
      {
        message: `Bump a thing\n\nBumps a from 1 to 2.\n\n${BOT}`,
        committer: 'noreply@github.com',
      },
    ])
    const r = run(repo.dir, inputs(repo))
    assert.equal(r.status, 0, out(r))
  })

  test('the bot name with another address is reported: an email and a key-like token', () => {
    for (const [value, rule] of [
      [WORK_EMAIL, 'email address'],
      [AWS_KEY, 'AWS access key id'],
    ]) {
      for (const verb of ['Signed-off-by', 'Co-authored-by']) {
        const repo = repoWith([
          { message: `Bump a thing\n\nBumps a.\n\n${verb}: dependabot[bot] <${value}>` },
        ])
        const r = run(repo.dir, inputs(repo))
        assert.equal(r.status, 1, `${verb} ${rule}: ${out(r)}`)
        assert.ok(out(r).includes(`${rule}: 1 place(s)`), out(r))
      }
    }
  })

  test('the known trailer outside the final trailer block is scanned', () => {
    for (const message of [
      `subject\n\nnote\n${BOT}\nmore text\n`,
      `subject\n\n${BOT}\n\nA closing paragraph.\n`,
      `subject\n${BOT}\n`,
      `${BOT}\n`,
      `subject\n\nprose line\n${BOT}\n`,
    ])
      assert.equal(withoutBotTrailers(message), message, JSON.stringify(message))
    const repo = repoWith([{ message: `subject\n\nnote\n${BOT}\nmore text` }])
    const r = run(repo.dir, inputs(repo))
    assert.equal(r.status, 1, out(r))
    assert.match(r.stderr, /email address: 1 place/)
  })

  test('the exact trailer in the final block is removed, with `\\n` or `\\r\\n` line ends and other trailers kept', () => {
    assert.equal(withoutBotTrailers(`subject\n\nbody\n\n${BOT}\n`), 'subject\n\nbody\n')
    assert.equal(withoutBotTrailers(`subject\r\n\r\nbody\r\n\r\n${BOT}\r\n`), 'subject\n\nbody\n')
    assert.equal(
      withoutBotTrailers(`subject\n\nbody\n\nChange-Id: 1\n${BOT}\n`),
      'subject\n\nbody\n\nChange-Id: 1',
    )
    for (const line of [
      `Signed-off-by: someone-else[bot] <${WORK_EMAIL}>`,
      `Co-authored-by: A Person <${WORK_EMAIL}>`,
      `Signed-off-by: dependabot[bot] <${WORK_EMAIL}>`,
      `Signed-off-by: dependabot[bot] <${mail('support', 'github.com')}> and more`,
      `Co-authored-by: dependabot[bot] <${mail('support', 'github.com')}>`,
      ` ${BOT}`,
    ])
      assert.equal(
        withoutBotTrailers(`subject\n\nbody\n\n${line}`),
        `subject\n\nbody\n\n${line}`,
        line,
      )
  })
})

describe('--env mode: the private needles', () => {
  test('required and missing: exit 2, says it refuses, and scans nothing', () => {
    const repo = repoWith([{ message: 'plain' }])
    const r = run(repo.dir, inputs(repo, { REQUIRE_NEEDLES: 'true' }), { extra: '' })
    assert.equal(r.status, 2, out(r))
    assert.match(r.stderr, /no private needles supplied .* refusing to scan/)
    assert.doesNotMatch(r.stdout, /clean/)
  })

  test('required and present: runs with them', () => {
    const repo = repoWith([{ message: 'plain' }])
    const r = run(repo.dir, inputs(repo, { REQUIRE_NEEDLES: 'true' }))
    assert.equal(r.status, 0, out(r))
    assert.match(r.stdout, /2 private needle\(s\)/)
  })

  test('absent and not required: runs, says the private names are not checked, still applies the public rules', () => {
    const repo = repoWith([{ message: 'plain' }])
    const clean = run(repo.dir, inputs(repo, { REQUIRE_NEEDLES: 'false' }), { extra: '' })
    assert.equal(clean.status, 0, out(clean))
    assert.match(clean.stdout, /private names are NOT checked, only the public rules/)
    assert.match(clean.stdout, /0 private needle\(s\)/)
    const dirty = run(
      repo.dir,
      inputs(repo, { REQUIRE_NEEDLES: 'false', PR_TITLE: PLANTS['GitHub token'] }),
      { extra: '' },
    )
    assert.equal(dirty.status, 1, out(dirty))
    assert.match(dirty.stderr, /GitHub token/)
  })

  test('a needle that is not a regular expression is exit 2, named by number only', () => {
    const repo = repoWith([{ message: 'plain' }])
    const r = run(repo.dir, inputs(repo), { extra: '(unclosed' })
    assert.equal(r.status, 2, out(r))
    assert.match(r.stderr, /private needle #1 is not a valid regular expression/)
    assert.ok(!out(r).includes('(unclosed'))
  })
})

describe('--env mode: inputs it cannot read fail closed', () => {
  test('each missing input is exit 2 and is named', () => {
    const repo = repoWith([{ message: 'plain' }])
    for (const name of ['PR_TITLE', 'PR_BRANCH', 'BASE_SHA', 'HEAD_SHA']) {
      const r = run(repo.dir, inputs(repo, { [name]: '' }))
      assert.equal(r.status, 2, `${name}: ${out(r)}`)
      assert.match(r.stderr, new RegExp(`missing input: .*${name}`))
    }
    const env = inputs(repo)
    delete env.PR_BODY
    const r = run(repo.dir, { ...env, PR_BODY: undefined })
    assert.equal(r.status, 2, out(r))
    assert.match(r.stderr, /missing input: PR_BODY/)
  })

  test('a commit id that is not a full hex id is exit 2, never passed to git as an option', () => {
    const repo = repoWith([{ message: 'plain' }])
    for (const bad of ['--all', 'main', 'abc123']) {
      const r = run(repo.dir, inputs(repo, { BASE_SHA: bad }))
      assert.equal(r.status, 2, `${bad}: ${out(r)}`)
      assert.match(r.stderr, /must each be a full commit id/)
    }
  })

  test('an id git does not know is exit 2', () => {
    const repo = repoWith([{ message: 'plain' }])
    const r = run(repo.dir, inputs(repo, { BASE_SHA: 'f'.repeat(40) }))
    assert.equal(r.status, 2, out(r))
    assert.match(r.stderr, /could not read or scan/)
  })

  test('a commit object git did not write the way it should is an error, not a skipped commit', () => {
    assert.throws(() => parseCommit('a'.repeat(40), 'not a commit'), /could not be read/)
    assert.throws(
      () => parseCommit('a'.repeat(40), 'tree x\nauthor A <a@x.test> 1 +0000\n\nm'),
      /could not be read/,
    )
    assert.throws(() => parseCommitBatch(Buffer.from('garbage\n')), /could not be read/)
    assert.throws(
      () => parseCommitBatch(Buffer.from(`${'a'.repeat(40)} commit 99\nshort\n`)),
      /could not be read/,
    )
  })

  test('a message keeps every byte, including the unit separator and blank lines', () => {
    const raw =
      'tree x\nauthor A <a@x.test> 1 +0000\ncommitter C <c@x.test> 1 +0000\n\none\u001ftwo\n\nthree\n'
    assert.equal(parseCommit('a'.repeat(40), raw).message, 'one\u001ftwo\n\nthree\n')
  })

  test('a NUL byte in a message cuts nothing: the text after it is scanned', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-text-env-'))
    sandbox.push(dir)
    git(dir, ['init', '-q', '-b', 'main'])
    writeFileSync(join(dir, 'f.txt'), 'base\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'base'])
    const base = git(dir, ['rev-parse', 'HEAD'])
    const tree = git(dir, ['rev-parse', 'HEAD^{tree}'])
    const id = `Tester <${NOREPLY}> 1700000000 +0000`
    const raw = Buffer.concat([
      Buffer.from(
        `tree ${tree}\nparent ${base}\nauthor ${id}\ncommitter ${id}\n\nsubject\0 ${WORK_EMAIL}\n`,
      ),
    ])
    const made = spawnSync(
      'git',
      ['-C', dir, 'hash-object', '-t', 'commit', '--literally', '-w', '--stdin'],
      {
        input: raw,
        encoding: 'utf8',
      },
    )
    assert.equal(made.status, 0, made.stderr)
    const head = made.stdout.trim()
    const r = run(dir, inputs({ base, head }))
    assert.equal(r.status, 1, out(r))
    assert.match(r.stderr, /email address: 1 place/)
    assert.ok(!out(r).includes(WORK_EMAIL))
  })

  test('an empty range is exit 2: a pull request always has a commit', () => {
    const repo = repoWith([{ message: 'plain' }])
    const r = run(repo.dir, inputs(repo, { BASE_SHA: repo.head }))
    assert.equal(r.status, 2, out(r))
    assert.match(r.stderr, /holds no commit/)
    assert.doesNotMatch(r.stdout, /clean/)
  })

  test('the existing modes keep their usage line, now naming --env', () => {
    const r = spawnSync('node', [SCRIPT], { encoding: 'utf8' })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /\| --env/)
  })
})
