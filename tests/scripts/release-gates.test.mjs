/**
 * Tests for the two release-time gates that cannot be exercised by running the pipeline: the scoped
 * dependency audit, and the packed-artifact leak scan. Reaching either for real means being mid-release.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  partition,
  projectOf,
  publishableDirs,
  unexplained,
  workspaceProjects,
} from '../../scripts/audit-release.mjs'
import {
  compareTarballSet,
  scan,
  NEEDLES,
  parseExtraNeedles,
} from '../../scripts/verify-tarballs.mjs'
import {
  ARMORED_KEY_HEADER,
  AWS_KEY,
  AWS_SESSION_KEY,
  GITHUB_PAT,
  NPMRC_PASSWORD,
  NPMRC_TOKEN,
  SLACK_TOKEN,
  FOLDER,
  GITHUB_TOKEN,
  HOME_PATH,
  KEY_HEADER,
  NPM_TOKEN,
  RULES_DOC,
  TREE,
  cite,
  numbered,
} from './planted.mjs'

// Real `pnpm audit --json` output from pnpm 12.4.2, captured in the release template's own workspaces (another
// project's, not this repository's, which pins a newer pnpm) and copied here, never written by hand. The gate
// fails closed on a shape it cannot read, so a pnpm that changes the format stops the release instead of
// passing it. A
// hand-written fixture in pnpm 9's shape (`packages/core > dep@1.0.0`) once kept these tests green while pnpm
// 12 switched to `packages__core>dep` and the gate silently stopped blocking anything. Re-capture on a pnpm bump.
//   reaches-published: `pnpm audit --prod --json` on a real workspace whose published packages depend on
//                      sharp 0.34 and svgo 4.0
//   examples-only:     `pnpm audit --prod --json` on a real workspace where only examples/ is affected
//   full-every-root:   `pnpm audit --json` (no --prod) on a real workspace with packages/ and examples/
//                      (paths start at `.`, examples/ and packages/)
// One workspace package name was replaced with `app`; nothing else in the captured output was edited.
const HERE = dirname(fileURLToPath(import.meta.url))
const fixture = (name) =>
  JSON.parse(readFileSync(join(HERE, 'fixtures', `pnpm-12.4.2-audit-${name}.json`), 'utf8'))
const advisoriesOf = (report) => Object.values(report.advisories)

describe('audit-release — real pnpm 12 output, both directions', () => {
  test('BLOCKS high advisories that reach published packages', () => {
    const published = [
      'packages/cli',
      'packages/core',
      'packages/image',
      'packages/pdf',
      'packages/svg',
    ]
    const projects = new Set(['.', ...published, 'packages/testkit'])
    const report = fixture('prod-reaches-published')
    assert.deepEqual(unexplained(report, 'high'), [])
    const { blocking, informational } = partition(advisoriesOf(report), published, projects, 'high')
    assert.equal(blocking.length, 3)
    assert.deepEqual(informational, [])
    for (const a of blocking) {
      assert.ok(a.reaches.length > 0, `${a.module_name} should reach a published package`)
      assert.deepEqual(a.unplaced, [])
    }
  })

  test('does NOT block advisories that only reach a project that is never published', () => {
    const published = ['packages/core', 'packages/cli']
    const projects = new Set(['.', ...published, 'examples/users-api'])
    const report = fixture('prod-examples-only')
    assert.deepEqual(unexplained(report, 'moderate'), [])
    const { blocking, informational } = partition(
      advisoriesOf(report),
      published,
      projects,
      'moderate',
    )
    assert.deepEqual(blocking, [])
    assert.equal(informational.length, 4)
    for (const a of informational) assert.deepEqual(a.roots, ['examples/users-api'])
  })

  test('places every path start pnpm 12 writes: the root, examples/ and packages/', () => {
    const roots = advisoriesOf(fixture('full-every-root'))
      .flatMap((a) => a.findings.flatMap((f) => f.paths))
      .map(projectOf)
    assert.ok(roots.includes('.'))
    assert.ok(roots.includes('examples/users-api'))
    assert.ok(roots.includes('packages/core'))
    for (const r of roots)
      assert.match(r, /^(\.|(packages|examples)\/[\w.-]+)$/, `unplaceable root: ${r}`)
  })

  test('the workspace projects come from the lockfile, including pnpm 12 multi-document lockfiles', () => {
    const projects = workspaceProjects(
      readFileSync(join(HERE, '..', '..', 'pnpm-lock.yaml'), 'utf8'),
    )
    assert.ok(projects.has('.'))
    for (const dir of publishableDirs())
      assert.ok(projects.has(dir), `${dir} missing from the lockfile`)
  })
})

describe('audit-release — fails closed on what it cannot read', () => {
  const adv = (severity, ...paths) => ({ severity, module_name: 'x', findings: [{ paths }] })
  const published = ['packages/core']
  const projects = new Set(['.', 'packages/core', 'examples/app'])

  test('a path starting at an unknown project blocks', () => {
    const { blocking } = partition([adv('high', 'mystery__thing>x')], published, projects, 'high')
    assert.equal(blocking.length, 1)
    assert.deepEqual(blocking[0].unplaced, ['mystery/thing'])
  })

  test('an advisory with no path at all blocks', () => {
    const { blocking } = partition(
      [{ severity: 'high', module_name: 'x' }],
      published,
      projects,
      'high',
    )
    assert.equal(blocking.length, 1)
  })

  test('totals the listed advisories do not account for are reported', () => {
    const report = {
      advisories: { 1: adv('high', 'examples__app>x') },
      metadata: { vulnerabilities: { high: 2 } },
    }
    assert.deepEqual(unexplained(report, 'high'), ['pnpm counts 2 high but lists 1'])
    assert.deepEqual(unexplained({ advisories: {} }, 'high'), [
      'the report carries no metadata.vulnerabilities totals',
    ])
  })

  test('respects the severity threshold in both directions', () => {
    const a = [adv('moderate', 'packages__core>x')]
    assert.equal(partition(a, published, projects, 'high').blocking.length, 0)
    assert.equal(partition(a, published, projects, 'moderate').blocking.length, 1)
  })
})

describe('verify-tarballs — what must never reach the registry', () => {
  test('catches a token that starts a line inside a sourcemap', () => {
    for (const token of [AWS_KEY, NPM_TOKEN, GITHUB_TOKEN, SLACK_TOKEN]) {
      assert.equal(scan(JSON.stringify({ sourcesContent: [`first line\n${token}\n`] })).length, 1)
    }
  })

  test('catches each needle class', () => {
    // Each plant is built at run time (planted.mjs), so this file never holds the text its rules flag.
    const cases = {
      'private key': [`${KEY_HEADER}\nabc`, ARMORED_KEY_HEADER],
      'AWS access key id': [AWS_KEY, AWS_SESSION_KEY],
      'npm token': [NPM_TOKEN],
      'GitHub token': [GITHUB_TOKEN, GITHUB_PAT],
      'Slack token': [SLACK_TOKEN],
      'npm auth token in a config line': [NPMRC_TOKEN],
      'npm login in a config line': [NPMRC_PASSWORD, `//registry.npmjs.org/:${NPMRC_PASSWORD}`],
      'absolute home path': [`at ${HOME_PATH}`],
      'private/internal repo reference': [`see the acme-${TREE} repo`, `moved to ${FOLDER}/notes`],
      // With and without the extension: a sourcemap once carried three references written each way.
      'internal numbered doc': [
        `described in ${numbered('42', 'EXAMPLE')}.md`,
        `see ${numbered('42', 'EXAMPLE')}`,
        `documented in docs/${numbered('43', 'SAMPLE-DOC')}`,
      ],
      'unresolvable internal citation': [
        `closes ${cite('gap', '#1')}`,
        `per ${cite('finding', 'S2')}`,
        `see ${cite('ADR', '88')}`,
        `from ${numbered('PRD', '22')}`,
        `covered by ${cite('test-strategy', 'T3')}`,
      ],
      'reference to a private rules document': [`typed errors, per the ${RULES_DOC}`],
    }
    for (const [name, texts] of Object.entries(cases)) {
      for (const text of texts) {
        assert.ok(scan(text).includes(name), `${name} not detected in: ${text}`)
      }
    }
    assert.equal(NEEDLES.length, Object.keys(cases).length, 'every needle needs a case here')
  })

  test('does NOT fire on the legitimate look-alikes a real package contains', () => {
    // A gate that fires on everything only teaches people to route around it.
    const benign = [
      'import { readFileSync } from "node:fs"',
      'https://github.com/acme/widget#readme',
      'see ./docs/guide/getting-started.md',
      'the internal cache is keyed by connection id', // "internal" as an ordinary word
      'node_modules/.pnpm/typescript@6.0.3/node_modules',
      'relative path packages/core/src/index.ts',
      'Apache-2.0',
      'version 2 of the protocol',
      'Phase 0 supports exactly one service', // a phase the public getting-started guide defines
      'UTF-8 and x86-64 at 2026-09-22T10:00:00Z',
      'grid-template-columns: 1fr; gap: 8px',
      'finding the right driver',
      'redactSecrets("AKIAIOSFODNN7EXAMPLE")', // AWS's documented example key
      '//registry.npmjs.org/:_auth' + 'Token=${NODE_AUTH_TOKEN}',
      '_auth' + '=${NPM_AUTH}',
      'this._auth = o.auth; this._password = o.password',
    ]
    for (const text of benign) assert.deepEqual(scan(text), [], `false positive on: ${text}`)
  })
})

test('every needle stays linear on a long unbroken run (a minified bundle or an embedded token)', () => {
  // One needle once took 50 s on 300 KB of `ab-c.d_` repeated, which would hold an approved release job.
  const run = 'ab-c.d_'.repeat(43000)
  const started = Date.now()
  scan(run)
  assert.ok(Date.now() - started < 10_000, `scan took ${Date.now() - started} ms`)
})

describe('verify-tarballs — private needles come from outside the repository', () => {
  // The real ones (an employer's name, private repository names) live in a gitignored file or a CI secret:
  // committing them here would publish what they guard. These tests use made-up values.
  test('one case-insensitive expression per line; blanks and comments ignored', () => {
    const extra = parseExtraNeedles('# employer\nexample-employer\\.test\n\n', 'acme corp')
    assert.equal(extra.length, 2)
    assert.deepEqual(scan('contact: someone@EXAMPLE-EMPLOYER.test', extra), ['private needle #1'])
    assert.deepEqual(scan('built at Acme Corp', extra), ['private needle #2'])
    assert.deepEqual(scan('nothing to see', extra), [])
  })

  test('a hit is reported by number, never by the text it matched', () => {
    const [hit] = scan('mail someone@example-employer.test', parseExtraNeedles('example-employer'))
    assert.equal(hit, 'private needle #1')
    assert.doesNotMatch(hit, /example-employer/)
  })

  test('an invalid expression is an error naming only its number, not a silent skip', () => {
    assert.throws(
      () => parseExtraNeedles('ok\n(unclosed'),
      (err) => {
        assert.match(err.message, /private needle #2 is not a valid regular expression/)
        assert.doesNotMatch(err.message, /unclosed/)
        return true
      },
    )
  })
})

describe('verify-tarballs --from — scan the tarballs that will be published', () => {
  const SCRIPT = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../scripts/verify-tarballs.mjs',
  )

  test('compareTarballSet reports a missing, an unexpected and a duplicate tarball', () => {
    const f = (name, file = `${name}.tgz`) => ({ name, file })
    assert.deepEqual(compareTarballSet([f('a'), f('b')], ['a', 'b']), [])
    assert.deepEqual(compareTarballSet([f('a')], ['a', 'b']), ['no tarball for b'])
    assert.match(
      compareTarballSet([f('a'), f('x')], ['a'])[0],
      /x\.tgz is for x, which is not a publishable/,
    )
    assert.deepEqual(compareTarballSet([f('a'), f('a', 'a2.tgz')], ['a']), [
      'more than one tarball for a',
    ])
  })

  /** A made-up workspace with two packages and a folder of tarballs, built with the system `tar`. */
  function withWorkspace(tarballs, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'tarballs-from-'))
    try {
      for (const n of ['a', 'b']) {
        mkdirSync(join(dir, 'packages', n), { recursive: true })
        writeFileSync(
          join(dir, 'packages', n, 'package.json'),
          JSON.stringify({ name: n, version: '1.0.0' }),
        )
      }
      const out = join(dir, 'out')
      mkdirSync(out)
      for (const [file, { name, extra, env }] of Object.entries(tarballs)) {
        const src = join(dir, `src-${file}`)
        mkdirSync(join(src, 'package'), { recursive: true })
        writeFileSync(
          join(src, 'package', 'package.json'),
          JSON.stringify({ name, version: '1.0.0' }),
        )
        if (extra !== undefined) writeFileSync(join(src, 'package', 'index.js'), extra)
        if (env !== undefined) writeFileSync(join(src, 'package', env), 'A=1')
        const r = spawnSync('tar', ['-czf', join(out, file), '-C', src, 'package'])
        assert.equal(r.status, 0)
      }
      return fn(dir, out)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const scanFrom = (dir, out) =>
    spawnSync('node', [SCRIPT, '--root', dir, '--from', out], {
      encoding: 'utf8',
      env: { ...process.env, LEAK_NEEDLES_FILE: '/dev/null', LEAK_SCAN_EXTRA: '' },
    })

  test('passes a folder that holds exactly one clean tarball per package', () => {
    withWorkspace(
      { 'a-1.0.0.tgz': { name: 'a', extra: 'ok' }, 'b-1.0.0.tgz': { name: 'b' } },
      (d, o) => {
        const r = scanFrom(d, o)
        assert.equal(r.status, 0, r.stderr)
        assert.match(r.stdout, /2 tarball\(s\) clean/)
      },
    )
  })

  test('fails on a planted needle inside one tarball, naming the package and the kind', () => {
    withWorkspace(
      { 'a-1.0.0.tgz': { name: 'a', extra: `at ${HOME_PATH}` }, 'b-1.0.0.tgz': { name: 'b' } },
      (d, o) => {
        const r = scanFrom(d, o)
        assert.equal(r.status, 1)
        assert.match(r.stderr, /a tarball contains absolute home path/)
      },
    )
  })

  test('fails on an env file inside a tarball, whatever it holds', () => {
    withWorkspace(
      { 'a-1.0.0.tgz': { name: 'a', env: '.env.local' }, 'b-1.0.0.tgz': { name: 'b' } },
      (d, o) => {
        const r = scanFrom(d, o)
        assert.equal(r.status, 1)
        assert.match(r.stderr, /a tarball contains env file/)
      },
    )
  })

  test('fails on a missing tarball and on an extra one', () => {
    withWorkspace({ 'a-1.0.0.tgz': { name: 'a' } }, (d, o) => {
      const r = scanFrom(d, o)
      assert.equal(r.status, 1)
      assert.match(r.stderr, /no tarball for b/)
    })
    withWorkspace(
      { 'a-1.0.0.tgz': { name: 'a' }, 'b-1.0.0.tgz': { name: 'b' }, 'x-1.0.0.tgz': { name: 'x' } },
      (d, o) => {
        const r = scanFrom(d, o)
        assert.equal(r.status, 1)
        assert.match(r.stderr, /x-1\.0\.0\.tgz is for x/)
      },
    )
  })
})
