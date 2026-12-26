/**
 * Tests for the release-setup gate.
 *
 * These exist because the guards they cover were verified once, by hand, against planted defects — and a
 * hand sweep is not a gate. Every branch below is one that needs a deleted environment, a registry outage
 * or an unpublished package name to reach for real, which is exactly why it would otherwise never be
 * exercised again.
 *
 * The load-bearing one is `parsePublishedPackages` against the REAL release.yml: the regex is an undeclared
 * formatting contract on that file (two-space indent, single quotes, one line), and prettier rewrites these files
 * on every commit. That the list matches the real workspace, and that this tree passes every offline rule, is
 * what the `check:release` gate proves by running the script.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import {
  TAG_PATTERN,
  changesetPackages,
  checkChangesets,
  checkLockstep,
  checkTag,
  comparePackages,
  evaluateEnvironment,
  findEscapedManifests,
  parsePublishedPackages,
  repoSlugFrom,
} from '../../scripts/check-release.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')

describe('parsePublishedPackages — the formatting contract on release.yml', () => {
  test('reads the real workflow', () => {
    const names = parsePublishedPackages(WORKFLOW)
    assert.ok(
      Array.isArray(names) && names.length > 0,
      'the real release.yml must yield a package list',
    )
  })

  test('fails CLOSED on every reshaping prettier or an edit could produce', () => {
    for (const bad of [
      '  PUBLISHED_PACKAGES: "a b"', // double quotes
      "    PUBLISHED_PACKAGES: 'a b'", // four-space indent
      "PUBLISHED_PACKAGES: 'a b'", // no indent
      '  PUBLISHED_PACKAGES: >-\n    a b', // folded block scalar
      "  PUBLISHED_PACKAGE: 'a b'", // typo'd key
      "# PUBLISHED_PACKAGES: 'a b'", // only a comment mention
    ]) {
      assert.equal(
        parsePublishedPackages(bad),
        null,
        `should not have matched: ${JSON.stringify(bad)}`,
      )
    }
  })
})

describe('comparePackages — both directions', () => {
  const m = (name, priv = false) => ({ name, version: '1.0.0', private: priv })

  test('accepts an exact match, and a private package that is deliberately unlisted', () => {
    for (const [listed, manifests] of [
      [
        ['a', '@s/b'],
        [m('a'), m('@s/b')],
      ],
      // A workspace package that exists only to serve the others' tests. The guard must NOT fire, and must not
      // achieve that by skipping private packages, which would blind it to the accident it hunts.
      [['a'], [m('a'), m('@s/testkit', true)]],
    ]) {
      assert.deepEqual(comparePackages(listed, manifests), [], listed.join(' '))
    }
  })

  test('refuses every way the list and the workspace can disagree', () => {
    // Each row: the listed names, the manifests, and one pattern per problem that must be reported.
    for (const [listed, manifests, ...expected] of [
      [['a'], [m('a'), m('@s/new')], /@s\/new is publishable but is not in/],
      [['a', '@s/b'], [m('a'), m('@s/b', true)], /carries `private: true`/],
      [['a', '@s/gone'], [m('a')], /renamed, moved or removed/],
      // A rename+add leaves the COUNT unchanged, which a count-based check passes. Both halves are reported.
      [['a', '@s/old'], [m('a'), m('@s/new')], /@s\/old/, /@s\/new/],
    ]) {
      const problems = comparePackages(listed, manifests)
      assert.equal(problems.length, expected.length, problems.join('\n'))
      for (const re of expected)
        assert.ok(
          problems.some((p) => re.test(p)),
          `${re}: ${problems}`,
        )
    }
  })

  test('refuses a duplicate name, which a set comparison cannot see', () => {
    // The workflow counts tokens against manifests, so a duplicate would fail the RELEASE job with a
    // misleading "renamed, moved or lost". Catch it here, where the fix is free.
    const [p] = comparePackages(['a', 'a'], [m('a')])
    assert.match(p, /lists a more than once/)
  })
})

describe('evaluateEnvironment — fails closed', () => {
  const slug = 'o/r'
  const tagPolicy = [{ name: TAG_PATTERN, type: 'tag' }]
  const ok = {
    status: 200,
    slug,
    policies: tagPolicy,
    body: {
      protection_rules: [
        { type: 'required_reviewers', reviewers: [{ reviewer: { login: 'someone' } }] },
        { type: 'branch_policy' },
      ],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    },
  }

  test('accepts an environment with a reviewer and a custom policy that allows the version tag', () => {
    assert.equal(TAG_PATTERN, 'v*.*.*')
    for (const policies of [
      tagPolicy,
      // The shape of GET .../environments/release/deployment-branch-policies, captured from a repository that
      // releases from tags (the ids and node ids elided): one entry, a tag pattern.
      [{ id: 1, node_id: 'x', name: 'v*.*.*', type: 'tag' }],
    ]) {
      assert.deepEqual(evaluateEnvironment({ ...ok, policies }), [], JSON.stringify(policies))
    }
  })

  test('refuses a MISSING environment, naming the auto-create behaviour', () => {
    const [p] = evaluateEnvironment({ status: 404, slug, repoExists: true })
    assert.match(p, /auto-creates a referenced environment with NO protection rules/)
    assert.match(p, /v\*\.\*\.\*/)
  })

  test('distinguishes a missing REPO from a missing environment', () => {
    const [p] = evaluateEnvironment({ status: 404, slug, repoExists: false })
    assert.match(p, /GitHub has no repository/)
  })

  test('refuses an environment that exists but pauses for nobody', () => {
    const [p] = evaluateEnvironment({
      ...ok,
      body: { ...ok.body, protection_rules: [{ type: 'branch_policy' }] },
    })
    assert.match(p, /NO required reviewers/)
  })

  test('refuses a required_reviewers rule with an EMPTY reviewer list', () => {
    const body = {
      ...ok.body,
      protection_rules: [{ type: 'required_reviewers', reviewers: [] }, { type: 'branch_policy' }],
    }
    assert.match(evaluateEnvironment({ ...ok, body })[0], /NO required reviewers/)
  })

  test('refuses "protected branches only": it would refuse the tag run', () => {
    const body = {
      ...ok.body,
      deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
    }
    assert.match(
      evaluateEnvironment({ ...ok, body, policies: undefined })[0],
      /does not use a custom deployment policy/,
    )
  })

  test('refuses NO deployment policy at all: any branch or tag could be approved', () => {
    const body = {
      protection_rules: [{ type: 'required_reviewers', reviewers: [{ reviewer: { login: 'x' } }] }],
    }
    assert.match(evaluateEnvironment({ ...ok, body })[0], /does not use a custom deployment policy/)
    const body2 = { ...ok.body, deployment_branch_policy: null }
    assert.match(evaluateEnvironment({ ...ok, body: body2 })[0], /does not use a custom/)
  })

  test('refuses a custom policy that does not hold the version tag, naming what GitHub would do', () => {
    for (const policies of [
      [],
      [{ name: 'main', type: 'branch' }],
      // The same text as a BRANCH pattern is a different thing: it admits a branch, not a tag push.
      [{ name: TAG_PATTERN, type: 'branch' }],
      [{ name: 'v*', type: 'tag' }],
    ]) {
      const [p] = evaluateEnvironment({ ...ok, policies })
      assert.match(
        p,
        /no `tag` entry named `v\*\.\*\.\*`.*refused by GitHub/,
        JSON.stringify(policies),
      )
    }
  })

  test('refuses a pattern that matches every ref, even beside the right one', () => {
    for (const name of ['*', '**']) {
      for (const type of ['branch', 'tag']) {
        const problems = evaluateEnvironment({ ...ok, policies: [...tagPolicy, { name, type }] })
        assert.equal(problems.length, 1, `${type} ${name}`)
        assert.match(problems[0], /matches every ref/)
      }
    }
  })

  test('allows a narrower extra entry, such as main, beside the version tag', () => {
    // A maintainer may admit `main` so a dry run can reach `publish`. That is not "any ref".
    const policies = [...tagPolicy, { name: 'main', type: 'branch' }]
    assert.deepEqual(evaluateEnvironment({ ...ok, policies }), [])
  })

  test('refuses a custom policy whose list could not be read, rather than assuming', () => {
    assert.match(
      evaluateEnvironment({ ...ok, policies: undefined })[0],
      /could not read the deployment policies/,
    )
  })

  test('refuses a 5xx, a rate limit and a malformed body rather than guessing', () => {
    for (const status of [500, 403, 429, 301]) {
      assert.match(evaluateEnvironment({ status, slug })[0], /refusing to\s+assume the gate exists/)
    }
    assert.match(evaluateEnvironment({ status: 200, slug, body: {} })[0], /NO required reviewers/)
  })
})

describe('checkLockstep — one version across the family', () => {
  const m = (name, version, priv = false) => ({ name, version, private: priv })

  test('accepts three packages at one version, and ignores a private one at another', () => {
    assert.deepEqual(checkLockstep([m('a', '0.1.0'), m('b', '0.1.0'), m('c', '0.1.0')]), [])
    assert.deepEqual(checkLockstep([m('a', '0.1.0'), m('kit', '0.0.0', true)]), [])
  })

  test('refuses a manifest that lags a bump, naming every package and version', () => {
    const [p, ...rest] = checkLockstep([m('a', '0.1.0'), m('b', '0.1.0'), m('c', '0.0.1')])
    assert.match(p, /a@0\.1\.0, b@0\.1\.0, c@0\.0\.1/)
    assert.deepEqual(rest, [])
  })
})

describe('checkTag — a version tag against the tree it would release', () => {
  const m = (name, version, priv = false) => ({ name, version, private: priv })
  const tree = [m('a', '0.1.0'), m('b', '0.1.0')]
  const log = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] — 2026-12-05\n\n- first\n'
  const note = { file: 'x.md', text: '---\n---\n' }

  test('accepts a tag that matches every package, with no note pending and a changelog section', () => {
    assert.deepEqual(checkTag('v0.1.0', tree, [], log), [])
  })

  test('refuses a tag that is not `v` plus a version', () => {
    for (const tag of ['0.1.0', 'v1.2', 'release-0.1.0', 'v0.1.0 ', 'v']) {
      assert.match(checkTag(tag, tree, [], log)[0], /is not `v` followed by a version/, tag)
    }
  })

  test('refuses a tag that disagrees with ANY package, one problem per package', () => {
    const problems = checkTag(
      'v0.1.0',
      [m('a', '0.1.0'), m('b', '0.0.1'), m('c', '0.2.0')],
      [],
      log,
    )
    assert.deepEqual(problems, [
      'tag v0.1.0 does not match b version 0.0.1',
      'tag v0.1.0 does not match c version 0.2.0',
    ])
  })

  test('refuses a commit that still carries a changeset note', () => {
    const [p] = checkTag('v0.1.0', tree, [note], log)
    assert.match(p, /1 changeset note\(s\) are still pending \(x\.md\)/)
  })

  test('refuses a version with no changelog section, an empty one, or no changelog at all', () => {
    assert.match(checkTag('v0.2.0', [m('a', '0.2.0')], [], log)[0], /no "## \[0\.2\.0\]" section/)
    assert.match(checkTag('v0.1.0', tree, [], '## [0.1.0]\n\n## [0.0.1]\n\n- x\n')[0], /is empty/)
    assert.match(checkTag('v0.1.0', tree, [], '')[0], /CHANGELOG\.md cannot supply/)
  })

  test('reports every problem at once, so one run shows all of them', () => {
    assert.equal(checkTag('v0.1.0', [m('a', '0.0.1')], [note], '').length, 3)
  })

  test('refuses a tree with no publishable manifest rather than matching nothing', () => {
    assert.match(
      checkTag('v0.1.0', [m('kit', '0.1.0', true)], [], log)[0],
      /no publishable manifest/,
    )
  })

  test('accepts a prerelease tag whose manifests carry the same prerelease', () => {
    const pre = [m('a', '1.0.0-rc.1')]
    assert.deepEqual(checkTag('v1.0.0-rc.1', pre, [], '## [1.0.0-rc.1]\n\n- x\n'), [])
  })
})

describe('check-release — the command line', () => {
  const run = (...args) =>
    spawnSync('node', [join(ROOT, 'scripts/check-release.mjs'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_REPOSITORY: 'o/r' },
    })

  test('refuses a tag the tree does not match, with every problem, and exits 1', () => {
    const r = run('--tag', 'v9.9.9')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /tag v9\.9\.9 does not match openchameleon version/)
    // Whether a changeset is pending depends on where the tree is in the release cycle, so that rule is
    // covered by the checkTag unit tests, not asserted on the real tree.
    assert.match(r.stderr, /no "## \[9\.9\.9\]" section/)
  })

  test('exits 2 on a --tag with no value, and on an unknown argument', () => {
    assert.equal(run('--tag').status, 2)
    assert.equal(run('--nope').status, 2)
    assert.match(run('--nope').stderr, /usage: node scripts\/check-release\.mjs/)
  })
})

describe('repoSlugFrom', () => {
  test('parses the real manifest forms, including a hyphenated org', () => {
    const cases = {
      'git+https://github.com/acme/widget.git': 'acme/widget',
      // A hyphenated org, the form that would break a lazier regex.
      'git+https://github.com/some-org/some-repo.git': 'some-org/some-repo',
      'git@github.com:some-org/some-repo.git': 'some-org/some-repo',
      'https://github.com/some-org/some-repo': 'some-org/some-repo',
    }
    for (const [url, want] of Object.entries(cases)) {
      assert.equal(repoSlugFrom({}, { repository: { url } }), want, url)
    }
  })
})

describe('findEscapedManifests — mangled manifest metadata must not ship', () => {
  const withFiles = (files, fn) => {
    const dir = mkdtempSync(join(tmpdir(), 'manifest-'))
    try {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, dirname(rel)), { recursive: true })
        writeFileSync(join(dir, rel), body)
      }
      return fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('catches an escape a re-serialiser left behind', () => {
    // How this happened for real: Python's json.dumps escapes non-ASCII by default, turning an em-dash in
    // the description into the six literal characters \u2014. Valid JSON, invisible to prettier, and it is
    // the text on the package's registry page.
    const bad = withFiles({ 'package.json': '{"description":"a \\u2014 b"}' }, (d) =>
      findEscapedManifests(d, ['package.json']),
    )
    assert.equal(bad.length, 1)
    assert.deepEqual(bad[0].hits, ['\\u2014'])
  })

  test('does NOT fire on the real character, or on an escape inside a normal string', () => {
    const ok = withFiles(
      {
        'package.json': '{"description":"a — b","homepage":"https://x/y"}',
        'packages/core/package.json': '{"name":"@s/core","version":"1.0.0"}',
      },
      (d) => findEscapedManifests(d, ['package.json', 'packages/core/package.json']),
    )
    assert.deepEqual(ok, [])
  })
})

describe('pending changesets — every name must be able to publish', () => {
  const manifests = [
    { name: 'pkg-a', version: '1.0.0', private: false },
    { name: '@scope/b', version: '1.0.0', private: false },
    { name: '@scope/kit', version: '0.0.0', private: true },
  ]
  const cs = (file, front) => ({ file, text: `---\n${front}---\n\nSomething changed.\n` })

  test('reads quoted and unquoted names, and an empty changeset', () => {
    assert.deepEqual(changesetPackages("---\n'@scope/b': patch\npkg-a: minor\n---\n\nx\n"), [
      '@scope/b',
      'pkg-a',
    ])
    assert.deepEqual(changesetPackages('---\n---\n\nnothing to release\n'), [])
    assert.equal(changesetPackages('no frontmatter here'), null)
    assert.equal(changesetPackages('---\npkg-a: huge\n---\n'), null)
  })

  test('accepts and rejects exactly what Changesets itself does', () => {
    // Accepted by @changesets/parse 1.0: a quoted value, a trailing comment, a leading blank line, flow style.
    for (const [text, names] of [
      ['---\n"@x/y": "minor"\n---\n\nx\n', ['@x/y']],
      ["---\n'@x/y': patch # why\n---\n\nx\n", ['@x/y']],
      ["\n---\n'@x/y': patch\n---\n\nx\n", ['@x/y']],
      ["---\n{ '@x/y': patch, pkg-a: none }\n---\n\nx\n", ['@x/y', 'pkg-a']],
    ]) {
      assert.deepEqual(changesetPackages(text), names, text)
    }
    // Rejected by it: an unquoted scoped name (`@` cannot start a plain YAML key), and a duplicate key.
    assert.equal(changesetPackages('---\n@x/y: minor\n---\n\nx\n'), null)
    assert.equal(changesetPackages("---\n'@x/y': patch\n'@x/y': minor\n---\n\nx\n"), null)
  })

  test('passes changesets that name only publishable packages', () => {
    assert.deepEqual(
      checkChangesets([cs('ok.md', "'@scope/b': patch\npkg-a: minor\n")], manifests),
      [],
    )
  })

  test('refuses a private package, alone or alongside a public one', () => {
    for (const front of ["'@scope/kit': patch\n", "'@scope/kit': patch\npkg-a: patch\n"]) {
      const [problem, ...rest] = checkChangesets([cs('kit.md', front)], manifests)
      assert.match(problem, /kit\.md names @scope\/kit, which is private/)
      assert.deepEqual(rest, [])
    }
  })

  test('refuses a name no manifest declares, and unreadable frontmatter', () => {
    assert.match(checkChangesets([cs('typo.md', 'pkg-z: patch\n')], manifests)[0], /no manifest/)
    assert.match(checkChangesets([{ file: 'x.md', text: 'hello' }], manifests)[0], /no readable/)
  })
})
