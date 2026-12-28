/**
 * `scripts/scan/install-check.mjs` on small made-up packages: a good one passes, and each fault the check exists
 * for fails it: a bin that exits non-zero, a bin that prints nothing, an `exports` entry that points at nothing.
 * A dependency's install script must not run. The packages have no dependencies, so the install needs no
 * registry; `pnpm` must be on the PATH, as it is for every gate.
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installCheck } from '../../scripts/scan/install-check.mjs'

const sandbox = []
after(() => sandbox.forEach((d) => rmSync(d, { recursive: true, force: true })))

/** A folder with `packages/a`: a package whose files and manifest fields the test chooses. */
function fixture({
  bin = "console.log('usage: fxa')",
  manifest = {},
  index = 'module.exports = {}',
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'install-check-test-'))
  sandbox.push(root)
  const dir = join(root, 'packages', 'a')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'fx-a',
      version: '1.0.0',
      main: 'index.js',
      bin: { fxa: 'bin.js' },
      files: ['index.js', 'bin.js'],
      ...manifest,
    }),
  )
  writeFileSync(join(dir, 'index.js'), index)
  writeFileSync(join(dir, 'bin.js'), bin)
  return root
}

/** Run `installCheck` quietly (it prints one line on success). */
function check(root) {
  const log = console.log
  console.log = () => {}
  try {
    return installCheck(root)
  } finally {
    console.log = log
  }
}

describe('install-check', () => {
  test('a good package passes', () => {
    assert.deepEqual(check(fixture()), [])
  })

  test('a bin that exits non-zero, or prints nothing on standard output, fails', () => {
    for (const [bin, exit] of [
      ["console.log('usage'); process.exit(3)", 3],
      ["console.error('usage')", 0],
    ]) {
      const failures = check(fixture({ bin }))
      assert.equal(failures.length, 1, failures.join('\n'))
      assert.ok(
        failures[0].includes(`fx-a: the executable bin.js did not print its help (exit ${exit})`),
        failures[0],
      )
    }
  })

  test('an exports entry that points at nothing fails', () => {
    const failures = check(fixture({ manifest: { exports: { '.': './missing.js' } } }))
    assert.match(failures.join('\n'), /import fx-a|require fx-a|npm install/)
  })

  test('the install runs no install script of the packages (--ignore-scripts)', () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'install-check-marker-')), 'ran')
    sandbox.push(join(marker, '..'))
    process.env.FX_MARKER = marker
    try {
      const failures = check(
        fixture({
          manifest: {
            scripts: {
              postinstall: `node -e "require('fs').writeFileSync(process.env.FX_MARKER,'x')"`,
            },
          },
        }),
      )
      assert.deepEqual(failures, [])
      assert.equal(existsSync(marker), false, 'a postinstall script ran')
    } finally {
      delete process.env.FX_MARKER
    }
  })
})
