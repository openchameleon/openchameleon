/**
 * What the workflows must never lose in an edit: read-only tokens, secrets only where they are needed, untrusted
 * text kept out of scripts, and pinned actions. What a job runs is not repeated here: the run itself shows it, and
 * `scripts/checks/gates.py` compares the gates. `release-workflow.test.mjs` covers `release.yml`.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../.github/workflows')
const workflows = readdirSync(DIR)
  .filter((file) => file.endsWith('.yml'))
  .map((file) => {
    const raw = readFileSync(join(DIR, file), 'utf8')
    return { file, raw, wf: parse(raw) }
  })
/** Every job of the workflows that run on a pull request. */
const jobs = workflows
  .filter(({ wf }) => 'pull_request' in wf.on)
  .flatMap(({ file, wf }) =>
    Object.entries(wf.jobs).map(([name, job]) => ({ at: `${file}: ${name}`, name, wf, job })),
  )

describe('the workflows that run on a pull request', () => {
  test('are found', () => {
    assert.ok(jobs.some(({ at }) => at === 'ci.yml: build-test'))
    assert.ok(jobs.some(({ at }) => at === 'pr-text.yml: pr-text'))
  })

  test('hold a read-only token, except the one permission CodeQL uploads its results with', () => {
    for (const { at, name, wf, job } of jobs) {
      const writes = Object.entries(job.permissions ?? wf.permissions).filter(
        ([, access]) => access !== 'read',
      )
      assert.deepEqual(writes, name === 'analyze' ? [['security-events', 'write']] : [], at)
    }
  })

  test('run on GitHub-hosted runners with a timeout, and no failure is let through', () => {
    for (const { at, job } of jobs) {
      assert.match(job['runs-on'], /^(ubuntu|windows)-latest$/, at)
      assert.ok(Number.isInteger(job['timeout-minutes']), at)
      assert.doesNotMatch(JSON.stringify(job), /continue-on-error/, at)
    }
  })

  test('keep the checkout token and the one secret away from code that does not need them', () => {
    for (const { at, job } of jobs) {
      for (const step of job.steps) {
        if (step.uses?.startsWith('actions/checkout@'))
          assert.equal(step.with['persist-credentials'], false, at)
        if (JSON.stringify(step).includes('secrets.'))
          assert.match(
            step.run,
            /^(pnpm test:release|node scripts\/scan\/pr-text-scan\.mjs --env)$/,
            at,
          )
      }
    }
  })

  test('never run with a fork’s code and a write token, and never splice an expression into a script', () => {
    for (const { file, raw } of workflows) assert.doesNotMatch(raw, /pull_request_target/, file)
    for (const { at, job } of jobs)
      for (const step of job.steps) assert.doesNotMatch(step.run ?? '', /\$\{\{/, at)
  })

  test('scan the pull request’s text again when it is edited, and require the private needles outside forks', () => {
    const { wf } = workflows.find(({ file }) => file === 'pr-text.yml')
    assert.ok(wf.on.pull_request.types.includes('edited'))
    const scan = wf.jobs['pr-text'].steps.find((step) => step.run?.includes('pr-text-scan.mjs'))
    assert.equal(
      scan.env.REQUIRE_NEEDLES,
      "${{ github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]' }}",
    )
  })
})

test('every action is pinned to a full commit id with a version comment, one commit per repository', () => {
  const pinned = new Map()
  for (const { file, raw } of workflows) {
    for (const [line, ref, rest] of raw.matchAll(/^\s*(?:- )?uses:\s*(\S+)(.*)$/gm)) {
      const [, repo, sha] = /^([\w.-]+\/[\w.-]+)(?:\/[\w-]+)*@([0-9a-f]{40})$/.exec(ref) ?? []
      assert.ok(sha, `${file}: not pinned to a full commit id: ${line.trim()}`)
      assert.match(rest, /^\s+# v\d+(?:\.\d+){0,2}\s*$/, `${file}: no version comment: ${ref}`)
      assert.equal(pinned.get(repo) ?? sha, sha, `${file}: ${repo} is pinned to two commits`)
      pinned.set(repo, sha)
    }
  }
  assert.ok(pinned.size >= 3)
})

test('Dependabot waits at least 7 days before it proposes a new release, in every ecosystem', () => {
  const { updates } = parse(readFileSync(join(DIR, '../dependabot.yml'), 'utf8'))
  assert.ok(updates.length > 0)
  for (const u of updates) assert.ok(u.cooldown?.['default-days'] >= 7, u['package-ecosystem'])
})
