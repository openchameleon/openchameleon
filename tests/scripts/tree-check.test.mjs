/**
 * The comparison both cut tools end with: a folder against a git tree, by path, mode and blob. Each way the two
 * can differ is proven on its own, on a made-up folder; the blob id is computed outside git.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanEnv, compareWithTree, listTree } from '../../scripts/cut/tree-check.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cut-treecheck-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const id = (text) =>
  createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest('hex')
writeFileSync(join(dir, 'a.txt'), 'alpha\n')
writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\n')
chmodSync(join(dir, 'run.sh'), 0o755)
const files = listTree(dir)
const entry = (mode, text, path) => `${mode} blob ${id(text)}\t${path}\0`
const MATCHING = entry('100644', 'alpha\n', 'a.txt') + entry('100755', '#!/bin/sh\n', 'run.sh')

test('a folder that matches its git tree has no problems', () => {
  assert.deepEqual(compareWithTree(dir, files, MATCHING), [])
})

test('a path in the git tree that the folder lacks is reported', () => {
  const problems = compareWithTree(dir, files, MATCHING + entry('100644', 'x', 'gone.txt'))
  assert.deepEqual(problems, ['gone.txt: in the git tree but not in the folder'])
})

test('a path in the folder that the git tree lacks is reported', () => {
  const problems = compareWithTree(dir, files, entry('100644', 'alpha\n', 'a.txt'))
  assert.deepEqual(problems, ['run.sh: not in the git tree'])
})

test('a different mode is reported even when the bytes are equal', () => {
  const problems = compareWithTree(
    dir,
    files,
    entry('100644', 'alpha\n', 'a.txt') + entry('100644', '#!/bin/sh\n', 'run.sh'),
  )
  assert.deepEqual(problems, ['run.sh: differs'])
})

test('a different byte is reported', () => {
  const problems = compareWithTree(
    dir,
    files,
    entry('100644', 'alpha\r\n', 'a.txt') + entry('100755', '#!/bin/sh\n', 'run.sh'),
  )
  assert.deepEqual(problems, ['a.txt: differs'])
})

test('the child environment carries PATH and the empty home and nothing else of the caller', () => {
  process.env.GIT_DIR = '/nowhere'
  process.env.TAR_OPTIONS = '--bad'
  try {
    const env = cleanEnv('/empty-home', { GIT_AUTHOR_NAME: 'x' })
    assert.deepEqual(Object.keys(env).sort(), [
      'GIT_AUTHOR_NAME',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_LITERAL_PATHSPECS',
      'GIT_TERMINAL_PROMPT',
      'HOME',
      'LC_ALL',
      'PATH',
      'XDG_CONFIG_HOME',
    ])
    assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null')
    assert.equal(env.HOME, '/empty-home')
  } finally {
    delete process.env.GIT_DIR
    delete process.env.TAR_OPTIONS
  }
})
