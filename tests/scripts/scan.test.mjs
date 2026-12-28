/**
 * The scan rules, proven both ways: each fires on its plant and not on the look-alikes (a needle's substring
 * inside an unrelated word, a public repository URL, an example email address). Of the leak scan itself: it
 * finds a needle in a text file, in a binary file, in a path, in a link's text, in an old blob a later commit
 * deleted and in commit and tag messages on any ref, and its command line never prints a needle and refuses an
 * empty folder or a run without private ones. The needles here are made up; the real ones are never read
 * (`LEAK_NEEDLES_FILE=/dev/null`).
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCAN_NEEDLES, SCAN_RULES, findings, labelPath } from '../../scripts/scan/lib.mjs'
import { scanHistory, scanTree } from '../../scripts/scan/leak-scan.mjs'
import { parseExtraNeedles, scan } from '../../scripts/verify-tarballs.mjs'
import {
  DECISION_LOG,
  FOLDER,
  GITHUB_TOKEN,
  HOME_PATH,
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
const RULES = [...SCAN_RULES, ...PRIVATE]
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
  const d = mkdtempSync(join(tmpdir(), `scan-test-${prefix}-`))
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
      assert.ok(scan(text, SCAN_NEEDLES).includes(rule), `${rule} must fire`)
    assert.ok(scan(`see ${DECISION_LOG}`, SCAN_NEEDLES).includes('private document name'))
  })

  test('look-alikes do not fire', () => {
    for (const text of [
      'https://github.com/openchameleon/openchameleon',
      'user@example.com',
      'probe@example.invalid',
      'someone@example-employer.test',
      'a@mail.example.org and b@host.localhost and c@x.example',
      'built by 29205469+someone@users.noreply.github.com',
      'GitHub <noreply@github.com>',
      'git@github.com:openchameleon/openchameleon.git',
      'install @openchameleon/s3 or pkg@1.2.3',
      'src/internal-helpers and an internal API',
    ])
      assert.deepEqual(findings(text, SCAN_RULES), [], text)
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
      assert.deepEqual(names(findings(mail('me', host), SCAN_RULES)), ['email address'], host)
  })

  test('only the exact squash-merge committer address is allowed', () => {
    for (const text of ['GitHub <noreply@github.com>', 'committed by noreply@github.com.'])
      assert.deepEqual(findings(text, SCAN_RULES), [], text)
    for (const text of [
      'x-noreply@github.com',
      'noreply+x@github.com',
      'noreply@github.com.evil.io',
      'noreply@github.com-evil.io',
      'noreply@github.com.au',
      'noreply@github.company.io',
    ])
      assert.deepEqual(names(findings(text, SCAN_RULES)), ['email address'], text)
  })

  test('a needle written as a high byte is found in a binary file only by the byte-per-character read', () => {
    // The needle matches the single character U+00E9. The file holds the single byte 0xE9, which is not valid
    // UTF-8, so only the one-byte-per-character read can see it.
    const high = [...SCAN_RULES, ...parseExtraNeedles(String.raw`caf\xe9`)]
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
    writeFileSync(join(dir, 'zzacme.txt'), 'a clean text under a private name\n')
    // A link to nothing: only its own text can be read. Windows needs a privilege to make one.
    if (process.platform !== 'win32') symlinkSync('zz-hidden-repo-beta', join(dir, 'link'))
    result = scanTree(dir, RULES)
  })

  const hitsFor = (file) => names(result.hits.filter((h) => h.where === file))

  test('finds a planted needle in a text file and in a binary file', () => {
    assert.deepEqual(hitsFor('text.md'), ['private needle #1'])
    assert.deepEqual(hitsFor('binary.bin'), ['private needle #2'])
    const inPath = result.hits.filter((h) => h.rule.endsWith('(in the path)'))
    assert.deepEqual(names(inPath), ['private needle #1 (in the path)'])
    if (process.platform !== 'win32') assert.deepEqual(hitsFor('link'), ['private needle #2'])
  })

  test('the CLI exits 1 on a hit and 0 on a clean folder, and never prints the needle', () => {
    const run = (target) =>
      spawnSync('node', [join(SCRIPTS, 'scan/leak-scan.mjs'), '--snapshot', target], {
        env: CHILD_ENV,
        encoding: 'utf8',
      })
    const dirty = run(dir)
    assert.equal(dirty.status, 1)
    assert.doesNotMatch(dirty.stdout + dirty.stderr, /zzacme|zz-hidden/)
    const clean = tmp('snap-clean')
    writeFileSync(join(clean, 'a.md'), 'nothing to see\n')
    assert.equal(run(clean).status, 0)
    const empty = run(tmp('snap-empty'))
    assert.equal(empty.status, 2)
    assert.match(empty.stderr, /holds no file/)
  })

  test('the CLI refuses to run without private needles', () => {
    const r = spawnSync('node', [join(SCRIPTS, 'scan/leak-scan.mjs'), '--snapshot', dir], {
      env: { ...CHILD_ENV, LEAK_SCAN_EXTRA: '' },
      encoding: 'utf8',
    })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /refusing to scan/)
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

  test("finds a needle in a commit's author, and a second one in its committer", () => {
    const d = repo('who')
    git(d, ['commit', '-q', '--allow-empty', '-m', 'clean'], {
      GIT_AUTHOR_NAME: 'zzacme',
      GIT_COMMITTER_NAME: 'zz-hidden-repo-delta',
    })
    assert.deepEqual(
      scanHistory(d, RULES)
        .hits.map((h) => `${h.rule}: ${h.where.replace(/[0-9a-f]{10}/, 'ID')}`)
        .sort(),
      ['private needle #1: commit ID author', 'private needle #2: commit ID committer'],
    )
  })

  test('finds a needle in a deleted blob, and in a commit and a tag message off HEAD', () => {
    const d = repo('old')
    writeFileSync(join(d, 'old.md'), 'the zzacme plan\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'add'])
    git(d, ['rm', '-q', 'old.md'])
    writeFileSync(join(d, 'new.md'), 'clean\n')
    git(d, ['add', '.'])
    git(d, ['commit', '-q', '-m', 'remove'])
    git(d, ['switch', '-q', '-c', 'side'])
    git(d, ['commit', '-q', '--allow-empty', '-m', 'about zzacme'])
    git(d, ['tag', '--no-sign', '-m', 'from zz-hidden-repo-gamma', 'v0'])
    git(d, ['switch', '-q', 'main'])
    const { hits, blobs, commits, tags } = scanHistory(d, RULES)
    assert.deepEqual([commits, tags], [3, 1])
    assert.ok(blobs >= 2)
    assert.deepEqual(
      hits.map((h) => `${h.rule}: ${h.where.replace(/[0-9a-f]{10}/, 'ID')}`).sort(),
      [
        'private needle #1: commit ID message',
        'private needle #1: old.md (blob ID)',
        'private needle #2: tag ID message',
      ],
    )
    // the working tree is clean: only the history holds it
    assert.deepEqual(names(scanTree(d, RULES).hits), [])
  })
})
