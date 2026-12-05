/**
 * Guards the repository's scanning workflow and its Dependabot file, which no other test reads.
 *
 * `codeql.yml` is the one workflow that holds `security-events: write`, so the test pins where that permission may
 * live (the analysing job alone), what triggers the workflow, and that every action in it is pinned to a full commit
 * SHA with its version in a trailing comment. `dependabot.yml` is checked for the rule it exists to state: a major
 * update is never grouped with minor and patch updates.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const RAW = readFileSync(join(ROOT, '.github/workflows/codeql.yml'), 'utf8')
const wf = parse(RAW)

describe('codeql workflow', () => {
  test('runs on pushes to main, on pull requests and weekly', () => {
    assert.deepEqual(wf.on.push.branches, ['main'])
    assert.ok('pull_request' in wf.on)
    assert.equal(wf.on.schedule.length, 1)
    assert.match(wf.on.schedule[0].cron, /^\d+ \d+ \* \* \d$/, 'one cron entry, weekly')
  })

  test('the workflow grants contents: read and nothing else', () => {
    assert.deepEqual(wf.permissions, { contents: 'read' })
  })

  test('only the analysing job holds security-events: write, with the permissions it needs', () => {
    const jobs = Object.entries(wf.jobs)
    assert.equal(jobs.length, 1, 'one job: no other job may inherit or hold the write permission')
    const [name, job] = jobs[0]
    assert.equal(name, 'analyze')
    assert.deepEqual(job.permissions, {
      contents: 'read',
      'security-events': 'write',
      actions: 'read',
    })
    assert.ok(job['timeout-minutes'] > 0)
    assert.equal(job['runs-on'], 'ubuntu-latest')
  })

  test('analyses javascript-typescript from source and uploads under its own category', () => {
    const steps = wf.jobs.analyze.steps
    const init = steps.find((s) => (s.uses ?? '').startsWith('github/codeql-action/init@'))
    const analyze = steps.find((s) => (s.uses ?? '').startsWith('github/codeql-action/analyze@'))
    assert.equal(init.with.languages, 'javascript-typescript')
    assert.equal(init.with['build-mode'], 'none')
    assert.equal(analyze.with.category, '/language:javascript-typescript')
  })

  test('every action is pinned to a full commit SHA with its version in a comment', () => {
    const lines = RAW.split('\n')
    const uses = Object.values(wf.jobs).flatMap((j) =>
      (j.steps ?? []).map((s) => s.uses).filter(Boolean),
    )
    assert.equal(uses.length, 3, 'checkout, init and analyze')
    for (const u of uses) {
      assert.match(u, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${u} is not pinned to a full commit SHA`)
      const line = lines.find((l) => l.includes(u))
      assert.ok(line, `no raw line for ${u}`)
      assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/, `${u} lacks a version comment`)
    }
  })

  test('init and analyze are pinned to the same commit', () => {
    const pins = RAW.split('\n')
      .filter((l) => l.includes('github/codeql-action/'))
      .map((l) => l.match(/@([0-9a-f]{40})/)[1])
    assert.equal(pins.length, 2)
    assert.equal(pins[0], pins[1])
  })

  test('the checkout does not keep the token', () => {
    const co = wf.jobs.analyze.steps.find((s) => (s.uses ?? '').startsWith('actions/checkout@'))
    assert.equal(co.with['persist-credentials'], false)
  })
})

describe('dependabot', () => {
  const db = parse(readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8'))

  test('lists npm and github-actions, monthly, with the limits and cooldown', () => {
    const ecosystems = db.updates.map((u) => u['package-ecosystem']).sort()
    assert.deepEqual(ecosystems, ['github-actions', 'npm'])
    for (const u of db.updates) {
      assert.equal(u.schedule.interval, 'monthly')
      assert.equal(u['open-pull-requests-limit'], 5)
      assert.equal(u.cooldown['default-days'], 7)
    }
  })

  test('the two ignore rules stay', () => {
    const npm = db.updates.find((u) => u['package-ecosystem'] === 'npm')
    assert.deepEqual(npm.ignore, [
      { 'dependency-name': 'typescript', versions: ['>=6.1.0'] },
      { 'dependency-name': '@types/node', 'update-types': ['version-update:semver-major'] },
    ])
  })

  test('github-actions names its directories as a list, so a group spans them as documented', () => {
    const actions = db.updates.find((u) => u['package-ecosystem'] === 'github-actions')
    assert.deepEqual(actions.directories, ['/'])
  })

  test('a major update is never grouped with minor and patch updates', () => {
    for (const u of db.updates) {
      const groups = Object.entries(u.groups ?? {})
      assert.ok(
        groups.length >= 2,
        `${u['package-ecosystem']}: a minor/patch group and a major group`,
      )
      for (const [name, g] of groups) {
        const types = g['update-types'] ?? []
        assert.ok(
          types.length > 0,
          `${name} names its update types: with none it would take majors too`,
        )
        assert.ok(
          !types.includes('major') || types.length === 1,
          `${name} mixes major with other update types`,
        )
      }
      const majors = groups.filter(([, g]) => g['update-types'].includes('major'))
      assert.equal(majors.length, 1, `${u['package-ecosystem']}: exactly one major group`)
      assert.equal(
        majors[0][1]['group-by'],
        'dependency-name',
        'a major group is split per dependency',
      )
    }
  })

  test('the npm entry covers the root and every package', () => {
    const npm = db.updates.find((u) => u['package-ecosystem'] === 'npm')
    assert.deepEqual(npm.directories, [
      '/',
      '/packages/openchameleon',
      '/packages/s3',
      '/packages/cli',
    ])
  })
})
