/**
 * scripts/checks/gates.py, run on copies of the real `package.json` and `ci.yml`: it passes as they are and
 * names the gate that either one lacks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FILES = ['scripts/checks/gates.py', 'package.json', '.github/workflows/ci.yml']

/** Runs the check on a copy of the repository's files, after putting `other` (nothing) for `text` in `file`. */
function run(file, text, other = '') {
  const copy = mkdtempSync(join(tmpdir(), 'gates-test-'))
  try {
    for (const rel of FILES) {
      mkdirSync(dirname(join(copy, rel)), { recursive: true })
      copyFileSync(join(ROOT, rel), join(copy, rel))
    }
    if (file) {
      const before = readFileSync(join(copy, file), 'utf8')
      assert.ok(before.includes(text), `${file} no longer holds ${text}`)
      writeFileSync(join(copy, file), before.replace(text, other))
    }
    return spawnSync('python3', [join(copy, FILES[0])], { encoding: 'utf8' })
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

test('the repository passes', () => {
  const result = run()
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('a gate that CI runs as `pnpm run <gate>` counts', () => {
  const result = run(
    '.github/workflows/ci.yml',
    '- run: pnpm lint:arch',
    '- run: pnpm run lint:arch',
  )
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('a gate missing from CI fails by name', () => {
  const result = run('.github/workflows/ci.yml', '- run: pnpm lint:arch')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /`lint:arch` is in `scripts.check` but CI does not run it/)
})

test('a gate missing from scripts.check fails by name', () => {
  const result = run('package.json', 'pnpm run lint:arch && ')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /`lint:arch` is run by CI but is not in `scripts.check`/)
})
