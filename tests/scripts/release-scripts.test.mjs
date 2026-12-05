/**
 * Tests for the two release scripts that had no coverage: the post-publish verifier and the changelog-section
 * extractor. Both run at moments where a wrong answer is expensive, one deciding whether a release is reported
 * as successful and the other gating the publish on notes existing, and neither could be exercised by running
 * the pipeline, because reaching them means publishing.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSets } from '../../scripts/verify-published.mjs'
import { extractSection, MAX_BODY } from '../../scripts/changelog-section.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

describe('verify-published — compareSets', () => {
  const pkgs = (...names) => names.map((n) => ({ name: n, version: '1.0.0' }))

  test('accepts the declared set, in any order', () => {
    assert.equal(compareSets(pkgs('b', 'a'), 'a b'), null)
  })

  test('REFUSES an empty expected list rather than proving nothing', () => {
    // `[] vs []` compares equal. The script's whole thesis is "a green run is not proof", so being asked
    // to verify nothing must be a failure, not a pass: otherwise an unset variable silently disarms it.
    assert.match(compareSets([], ''), /nothing to verify/)
    assert.match(compareSets(pkgs('a'), ''), /nothing to verify/)
  })

  test('refuses a run that published NOTHING when something was expected', () => {
    assert.match(compareSets([], 'a b'), /reports\s+publishing \[\(none\)\]/)
  })

  test('refuses a PARTIAL publish', () => {
    assert.match(compareSets(pkgs('a'), 'a b'), /declares \[a, b\]/)
  })

  test('refuses a package nobody expected', () => {
    assert.match(compareSets(pkgs('a', 'evil'), 'a'), /evil/)
  })

  test('tolerates the whitespace a workflow value can carry', () => {
    assert.equal(compareSets(pkgs('a', 'b'), '  a   b  '), null)
  })
})

describe('changelog-section — extractSection', () => {
  const CL = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '- not yet',
    '',
    '## [1.2.3] — 2026-12-05',
    '',
    '### Added',
    '',
    '- the new thing',
    '',
    '## [1.2.2] — 2026-12-01',
    '',
    '- the old thing',
    '',
  ].join('\n')

  test('extracts the right section, subsections included, and stops at the next version', () => {
    assert.equal(extractSection(CL, '1.2.3'), '### Added\n\n- the new thing')
    assert.equal(extractSection(CL, '1.2.2'), '- the old thing')
    assert.equal(
      extractSection(CL, '1.2.3'),
      extractSection(CL, 'v1.2.3'),
      'a leading v is accepted',
    )
  })

  test('accepts the heading variants a release must not fail over', () => {
    assert.equal(extractSection('# t\n\n## [0.1.0]\n\n- a\n', '0.1.0'), '- a')
    assert.equal(extractSection('# t\n\n## 0.1.0\n\n- a\n', '0.1.0'), '- a')
    assert.equal(extractSection('# t\n\n## [0.1.0] - 2026-12-05\n\n- a\n', '0.1.0'), '- a')
  })

  test('extracts the last section, which has no following heading', () => {
    assert.equal(extractSection('# t\n\n## [0.1.0] — d\n\n- only\n', '0.1.0'), '- only')
  })

  test('fails loudly on a missing section rather than emitting nothing', () => {
    assert.throws(() => extractSection(CL, '9.9.9'), /no "## \[9.9.9\]" section/)
    // `Unreleased` is not a version: a tag cut before the section was renamed must refuse.
    assert.throws(() => extractSection(CL, '0.0.0'), /no "## \[0.0.0\]" section/)
  })

  test('fails loudly on an EMPTY section, and on one holding only a comment', () => {
    assert.throws(
      () => extractSection('# t\n\n## [1.0.0]\n\n## [0.9.0]\n\n- x\n', '1.0.0'),
      /is empty/,
    )
    assert.throws(() => extractSection('# t\n\n## [1.0.0]\n\n<!-- note -->\n', '1.0.0'), /is empty/)
  })

  test('drops a trailing editorial comment from the last section, and keeps one in the middle', () => {
    assert.equal(
      extractSection('# t\n\n## [1.0.0]\n\n- a\n\n<!-- note to editors -->\n', '1.0.0'),
      '- a',
    )
    assert.equal(
      extractSection('# t\n\n## [1.0.0]\n\n- a\n<!-- keep -->\n- b\n', '1.0.0'),
      '- a\n<!-- keep -->\n- b',
    )
  })

  test("fails on a body past the cap, so GitHub's body limit is met before the publish", () => {
    const huge = `# t\n\n## [1.0.0]\n\n${'x'.repeat(MAX_BODY + 1)}\n`
    assert.throws(() => extractSection(huge, '1.0.0'), /over the 120000/)
  })

  test('accepts a body exactly at the cap — the guard must not fire on the legitimate edge', () => {
    const atCap = `# t\n\n## [1.0.0]\n\n${'x'.repeat(MAX_BODY)}\n`
    assert.equal(extractSection(atCap, '1.0.0').length, MAX_BODY)
  })

  test('does not confuse a version that is a prefix of another', () => {
    const cl = '# t\n\n## [1.2.30]\n\n- thirty\n\n## [1.2.3]\n\n- three\n'
    assert.equal(extractSection(cl, '1.2.3'), '- three')
    assert.equal(extractSection(cl, '1.2.30'), '- thirty')
  })

  test('does not treat the dots of a version as wildcards', () => {
    assert.throws(() => extractSection('# t\n\n## [1x2x3]\n\n- a\n', '1.2.3'), /no "## \[1.2.3\]"/)
  })
})

describe('changelog-section — the command', () => {
  const run = (args) =>
    spawnSync('node', [join(ROOT, 'scripts/changelog-section.mjs'), ...args], { encoding: 'utf8' })
  const withChangelog = (text, fn) => {
    const dir = mkdtempSync(join(tmpdir(), 'changelog-'))
    try {
      const file = join(dir, 'CHANGELOG.md')
      writeFileSync(file, text)
      return fn(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('prints the section for the version and exits 0', () => {
    withChangelog('# t\n\n## [Unreleased]\n\n## [0.1.0] — 2026-12-05\n\n- first\n', (file) => {
      const r = run(['v0.1.0', '--file', file])
      assert.equal(r.status, 0, r.stderr)
      assert.equal(r.stdout, '- first\n')
      assert.equal(run(['--file', file, '0.1.0']).stdout, '- first\n', 'the flag may come first')
    })
  })

  test('exits 1 with the reason on a missing section, and 2 with no version', () => {
    withChangelog('# t\n\n## [Unreleased]\n\n- not cut yet\n', (file) => {
      const r = run(['0.1.0', '--file', file])
      assert.equal(r.status, 1)
      assert.match(r.stderr, /changelog-section: no "## \[0.1.0\]" section/)
      assert.equal(r.stdout, '')
    })
    assert.equal(run([]).status, 2)
  })

  test("the repository's own changelog has an [Unreleased] heading", () => {
    // Heading only: right after a release the section is empty by design (RELEASING.md opens a new one).
    const text = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
    assert.match(text, /^## \[Unreleased\]$/m)
  })

  test('an empty [Unreleased] section is an error, not a Release', () => {
    withChangelog('# t\n\n## [Unreleased]\n\n## [0.1.0] — 2026-12-05\n\n- first\n', (file) => {
      const r = run(['Unreleased', '--file', file])
      assert.equal(r.status, 1)
      assert.match(r.stderr, /the "## \[Unreleased\]" section is empty/)
    })
  })
})
