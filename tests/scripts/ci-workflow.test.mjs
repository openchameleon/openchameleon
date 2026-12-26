/**
 * Guards the SHAPE of the two workflows that run on every pull request: `ci.yml` (the build and test job, the
 * dependency audit, the consumer install, the other platforms and the S3 conformance run) and `pr-text.yml`
 * (the pull request text scan).
 *
 * The assertions are about effective permissions, triggers, how untrusted text reaches a script, caches and
 * pins, because each is a claim the workflows' comments make and a later edit can silently break while every
 * name still looks right. `release-workflow.test.mjs` does the same for `release.yml`.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const DIR = join(ROOT, '.github/workflows')
const load = (file) => {
  const raw = readFileSync(join(DIR, file), 'utf8')
  return { raw, wf: parse(raw) }
}
const ci = load('ci.yml')
const prText = load('pr-text.yml')

/** Every job but `build-test`: they run third-party code and hold nothing worth taking. */
const OTHER_JOBS = ['dependency-audit', 'consumer-install', 'platforms', 's3-conformance']

const job = ({ wf }, name) => {
  const j = wf.jobs[name]
  if (!j) throw new Error(`no "${name}" job`)
  return j
}
/** Permissions as GitHub resolves them: the job block wins, else the workflow block. */
const effective = (file, name) => job(file, name).permissions ?? file.wf.permissions ?? {}
const stepsUsing = (j, action) => j.steps.filter((s) => (s.uses ?? '').startsWith(`${action}@`))
const runs = (j) => j.steps.map((s) => s.run).filter((r) => r !== undefined)

describe('ci.yml', () => {
  test('runs on a push to main and on every pull request', () => {
    assert.deepEqual(Object.keys(ci.wf.on).sort(), ['pull_request', 'push'])
    assert.deepEqual(ci.wf.on.push, { branches: ['main'] })
    assert.equal(ci.wf.on.pull_request, null, 'no branch or path filter on pull_request')
  })

  test('has the build and test job and the four beside it', () => {
    assert.deepEqual(Object.keys(ci.wf.jobs).sort(), ['build-test', ...OTHER_JOBS].sort())
  })

  test('every job reads the repository and nothing more, on a hosted runner, with a timeout', () => {
    assert.deepEqual(ci.wf.permissions, { contents: 'read' })
    for (const name of Object.keys(ci.wf.jobs)) {
      assert.deepEqual(effective(ci, name), { contents: 'read' }, `${name} must only read contents`)
      const hosted = name === 'platforms' ? '${{ matrix.os }}' : 'ubuntu-latest'
      assert.equal(job(ci, name)['runs-on'], hosted, `${name} must run on a hosted runner`)
      assert.ok(Number.isInteger(job(ci, name)['timeout-minutes']), `${name} needs a timeout`)
    }
  })

  test('the new jobs have a permissions block of their own, so a workflow-level change cannot widen them', () => {
    for (const name of OTHER_JOBS)
      assert.deepEqual(job(ci, name).permissions, { contents: 'read' }, name)
  })

  test('the dependency audit runs the release audit at the high level, after an install', () => {
    const j = job(ci, 'dependency-audit')
    assert.equal(j.name, 'dependency audit (prod, high)')
    const r = runs(j)
    const install = r.findIndex((x) => /^pnpm install --frozen-lockfile$/.test(x.trim()))
    const audit = r.findIndex((x) => x.trim() === 'node scripts/audit-release.mjs --level=high')
    assert.ok(install >= 0, 'the audit script imports `yaml`, so it needs the install')
    assert.ok(audit > install, 'the audit runs after the install')
    assert.equal(
      r.filter((x) => /\bpnpm audit\b/.test(x)).length,
      0,
      'a bare `pnpm audit` is not the publish-scoped filter',
    )
  })

  test('the consumer install builds, then runs the install check over the packed tarballs, on the build lines and the oldest Node', () => {
    const j = job(ci, 'consumer-install')
    assert.equal(j.name, 'consumer install (node ${{ matrix.node }})')
    const r = runs(j).map((x) => x.trim())
    const build = r.indexOf('pnpm -r run build')
    const check = r.indexOf('node scripts/scan/install-check.mjs .')
    assert.ok(build >= 0 && check > build, 'build first, then the install check')
    const lines = j.strategy.matrix.node.filter((n) => typeof n === 'number')
    assert.ok(lines.length >= 2, 'at least two Node lines')
    const tested = job(ci, 'build-test').strategy.matrix.node
    for (const n of lines)
      assert.ok(tested.includes(n), `Node ${n} must be one build-test already runs`)
    // The one exact version is the oldest that every published package's `engines` admits.
    const exact = j.strategy.matrix.node.filter((n) => typeof n === 'string')
    for (const dir of ['openchameleon', 's3', 'cli']) {
      const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', dir, 'package.json'), 'utf8'))
      const floor = /^>=(\d+)$/.exec(pkg.engines.node)?.[1]
      assert.deepEqual(exact, [`${floor}.0.0`], `${pkg.name}: engines is ${pkg.engines.node}`)
    }
    // That version is switched to after the build, and only then are the tarballs installed.
    const switched = j.steps.findIndex((s) => s.if === `matrix.node == '${exact[0]}'`)
    assert.ok(switched > j.steps.findIndex((s) => s.run === 'pnpm -r run build'))
    assert.ok(switched < j.steps.findIndex((s) => (s.run ?? '').includes('install-check.mjs')))
    assert.equal(j.steps[switched].with['node-version'], '${{ matrix.node }}')
    assert.equal(j.strategy['fail-fast'], false)
  })

  test('macOS and Windows build, smoke, install the tarballs and run the file adapter tests', () => {
    const j = job(ci, 'platforms')
    assert.equal(j.name, 'platforms (${{ matrix.os }})')
    assert.deepEqual(j.strategy.matrix.os, ['macos-latest', 'windows-latest'])
    assert.equal(j.strategy['fail-fast'], false)
    assert.equal(j.defaults.run.shell, 'bash')
    const r = runs(j).map((x) => x.trim())
    const order = [
      'pnpm -r run build',
      'node scripts/smoke.mjs',
      'node scripts/scan/install-check.mjs .',
    ].map((step) => r.indexOf(step))
    assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], String(order))
    // The file adapter's tests run twice: on Node 24, then on the oldest Node the test runner supports.
    const nodes = stepsUsing(j, 'actions/setup-node').map((s) => String(s.with['node-version']))
    assert.deepEqual(nodes, ['24', '22.12.0'])
    const files = ['storage', 'runtime'].map(
      (folder) => `packages/openchameleon/tests/${folder}/file-adapter.test.ts`,
    )
    for (const file of files) assert.ok(readFileSync(join(ROOT, file)).length > 0, file)
    const command = `node node_modules/vitest/vitest.mjs run --maxWorkers=2 ${files.join(' ')}`
    const tests = j.steps.filter((s) => s.run?.includes('vitest.mjs run'))
    assert.deepEqual(
      tests.map((s) => [s.if, s.run.trim()]),
      [
        ['${{ !cancelled() }}', command],
        ['${{ !cancelled() }}', `node --version && ${command}`],
      ],
    )
  })

  test('no job and no step may fail without failing the run', () => {
    for (const [name, j] of Object.entries(ci.wf.jobs)) {
      assert.equal(j['continue-on-error'], undefined, name)
      for (const s of j.steps) assert.equal(s['continue-on-error'], undefined, `${name}: ${s.name}`)
    }
  })

  test('the S3 conformance job builds, then runs the script, whose image is pinned by digest', () => {
    const j = job(ci, 's3-conformance')
    assert.equal(j.name, 's3 conformance (MinIO)')
    const r = runs(j).map((x) => x.trim())
    const build = r.indexOf('pnpm -r run build')
    assert.ok(build >= 0 && r.indexOf('node packages/s3/scripts/minio-conformance.mjs') > build)
    const script = readFileSync(join(ROOT, 'packages/s3/scripts/minio-conformance.mjs'), 'utf8')
    assert.match(script, /'cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64}'/)
    assert.doesNotMatch(JSON.stringify(j), /MINIO_IMAGE/, 'CI runs the pinned image')
  })

  test('the gate steps stay in the one job gates.py reads', () => {
    for (const name of OTHER_JOBS)
      for (const r of runs(job(ci, name)))
        assert.doesNotMatch(
          r.trim(),
          /^pnpm (?:run )?(?:lint|build|test|smoke|typecheck|check)\b/,
          `${name} must not hold a \`pnpm <gate>\` step`,
        )
  })

  test('the jobs that run third-party code hold no secret, no cache and no stored credential', () => {
    for (const name of OTHER_JOBS) {
      const j = job(ci, name)
      assert.doesNotMatch(JSON.stringify(j), /secrets\./, `${name} must not read a secret`)
      for (const s of stepsUsing(j, 'actions/setup-node')) {
        assert.equal(s.with['package-manager-cache'], false, `${name}: setup-node caches`)
        assert.equal(s.with.cache, undefined, `${name}: setup-node has a cache key`)
      }
      for (const s of stepsUsing(j, 'actions/checkout'))
        assert.equal(s.with['persist-credentials'], false, `${name}: checkout keeps the token`)
      assert.equal(
        j.steps.filter((s) => /actions\/cache/.test(s.uses ?? '')).length,
        0,
        `${name} must not use a cache action`,
      )
    }
  })
})

describe('pr-text.yml', () => {
  const j = job(prText, 'pr-text')
  const scan = j.steps.find((s) => (s.run ?? '').includes('pr-text-scan.mjs'))

  test('runs when a pull request is opened, edited, pushed to or reopened, and on nothing else', () => {
    assert.deepEqual(Object.keys(prText.wf.on), ['pull_request'])
    assert.deepEqual(prText.wf.on.pull_request.types, [
      'opened',
      'edited',
      'synchronize',
      'reopened',
    ])
    assert.doesNotMatch(prText.raw, /pull_request_target/, 'the secret must not reach a fork')
  })

  test('holds only contents: read, at the workflow and the job, and cancels a superseded run per pull request', () => {
    assert.deepEqual(prText.wf.permissions, { contents: 'read' })
    assert.deepEqual(effective(prText, 'pr-text'), { contents: 'read' })
    assert.equal(
      prText.wf.concurrency.group,
      '${{ github.workflow }}-${{ github.event.pull_request.number }}',
    )
    assert.equal(prText.wf.concurrency['cancel-in-progress'], true)
    assert.equal(j['runs-on'], 'ubuntu-latest')
    assert.ok(Number.isInteger(j['timeout-minutes']))
  })

  test('checks out the whole history without keeping the token, and sets Node up from .nvmrc with no cache', () => {
    const [co] = stepsUsing(j, 'actions/checkout')
    assert.equal(co.with['fetch-depth'], 0)
    assert.equal(co.with['persist-credentials'], false)
    const [node] = stepsUsing(j, 'actions/setup-node')
    assert.equal(node.with['node-version-file'], '.nvmrc')
    assert.equal(node.with['package-manager-cache'], false)
  })

  test('installs nothing: the one script it runs uses Node built-ins only', () => {
    assert.deepEqual(runs(j), ['node scripts/scan/pr-text-scan.mjs --env'])
  })

  test('the title, body, branch name and commit range reach the script through env, never a run: script', () => {
    assert.deepEqual(
      {
        PR_TITLE: scan.env.PR_TITLE,
        PR_BODY: scan.env.PR_BODY,
        PR_BRANCH: scan.env.PR_BRANCH,
        BASE_SHA: scan.env.BASE_SHA,
        HEAD_SHA: scan.env.HEAD_SHA,
      },
      {
        PR_TITLE: '${{ github.event.pull_request.title }}',
        PR_BODY: '${{ github.event.pull_request.body }}',
        PR_BRANCH: '${{ github.head_ref }}',
        BASE_SHA: '${{ github.event.pull_request.base.sha }}',
        HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
      },
    )
    for (const step of j.steps)
      assert.doesNotMatch(step.run ?? '', /\$\{\{/, 'an expression spliced into a run: script')
  })

  test('the private needles are required for a pull request from this repository, absent for a fork or dependabot', () => {
    assert.equal(scan.env.LEAK_SCAN_EXTRA, '${{ secrets.LEAK_SCAN_EXTRA }}')
    assert.equal(
      scan.env.REQUIRE_NEEDLES,
      "${{ github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]' }}",
    )
    const others = j.steps.filter((s) => s !== scan)
    for (const s of others)
      assert.doesNotMatch(JSON.stringify(s), /secrets\./, 'the secret is for the scan step alone')
  })
})

describe('every workflow: pins', () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.yml'))
  const uses = files.flatMap((f) =>
    readFileSync(join(DIR, f), 'utf8')
      .split('\n')
      .flatMap((line, i) => {
        const m = line.match(/^\s*(?:- )?uses:\s*(\S+)(.*)$/)
        return m ? [{ at: `${f}:${i + 1}`, ref: m[1], rest: m[2] }] : []
      }),
  )

  test('there are actions to check', () => {
    assert.ok(files.includes('pr-text.yml') && files.includes('ci.yml'))
    assert.ok(uses.length >= 10)
  })

  test('every action is pinned to a full commit id with a version comment', () => {
    for (const { at, ref, rest } of uses) {
      // `owner/repo@sha`, or an action in a folder of its repository (`owner/repo/path@sha`).
      assert.match(
        ref,
        /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40}$/,
        `${at} is not pinned to a full SHA`,
      )
      const segments = ref.split('@')[0].split('/')
      assert.ok(
        !segments.some((s) => s === '.' || s === '..'),
        `${at} has a '.' or '..' in its path`,
      )
      assert.match(rest, /^\s+# v\d+(?:\.\d+){0,2}\s*$/, `${at} has no version comment`)
    }
  })

  test('one commit id per action repository across all the workflows', () => {
    const byAction = new Map()
    for (const { at, ref } of uses) {
      const [path, sha] = ref.split('@')
      // Actions from one repository (`github/codeql-action/init` and `/analyze`) move together.
      const action = path.split('/').slice(0, 2).join('/')
      byAction.set(action, new Set([...(byAction.get(action) ?? []), sha]))
      assert.equal(
        byAction.get(action).size,
        1,
        `${at}: ${action} is pinned to two different commits`,
      )
    }
  })
})
