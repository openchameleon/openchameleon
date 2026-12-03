/**
 * Guards the SHAPE and STEP ORDER of the release workflow.
 *
 * The workflow is three jobs on purpose: `verify` runs every dependency's code and holds no publish identity,
 * `publish` holds `id-token: write` and the `release` environment and runs nothing from the repository, and
 * `github-release` holds the one `contents: write`. Most of what is asserted below is one half of that split.
 *
 * The ordering is encoded as a test over the pipeline definition, because a comment saying "this must run
 * first" does not survive the next edit. Everything that can still be FIXED runs before the publish, and
 * everything that creates external state (the Release) runs after a real one.
 *
 * Assertions are about job MEMBERSHIP and EFFECTIVE permissions rather than the presence of strings, because
 * the failure this most needs to catch is a step silently re-parented into the wrong job by an anchor-based
 * edit, which leaves every name and every permission looking right.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const RAW = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
const wf = parse(RAW)

const job = (name) => {
  const j = wf.jobs[name]
  if (!j) throw new Error(`release.yml has no "${name}" job`)
  return j
}
/** Permissions as GitHub resolves them: the job block wins, else the workflow block. */
const effectivePermissions = (name) => job(name).permissions ?? wf.permissions ?? {}
/** The index of the step with this exact name in a job, failing loudly when it is missing. */
const at = (jobName, stepName) => {
  const i = job(jobName).steps.findIndex((s) => s.name === stepName)
  assert.ok(i >= 0, `${jobName} has no step named "${stepName}"`)
  return i
}
/** The index of the first step of a job whose `run` matches. */
const atRun = (jobName, re) => {
  const i = job(jobName).steps.findIndex((s) => re.test(s.run ?? ''))
  assert.ok(i >= 0, `${jobName} has no step that runs ${re}`)
  return i
}
const TAG_REF = "startsWith(github.ref, 'refs/tags/v')"
const REAL = `${TAG_REF} && (github.event_name == 'push' || !inputs.dryRun)`

describe('release workflow — triggers', () => {
  test('a pushed version tag publishes, and a manual run defaults to a dry run', () => {
    assert.deepEqual(wf.on.push, { tags: ['v*.*.*'] }, 'only a pushed version tag starts a run')
    assert.equal(wf.on.push.branches, undefined, 'a push to a branch must not start a release')
    const input = wf.on.workflow_dispatch.inputs.dryRun
    assert.equal(input.type, 'boolean')
    assert.equal(input.default, true, 'a manual run must be a dry run unless the operator says not')
    assert.deepEqual(Object.keys(wf.on).sort(), ['push', 'workflow_dispatch'])
  })

  test('no job or step is switched on or off by a repository variable', () => {
    // A variable in an `if` would be a dormant switch that a maintainer can forget is set.
    assert.doesNotMatch(RAW, /\bvars\./, 'release.yml must not read a repository variable')
  })

  test('a real publish needs a version tag: a manual run on a branch fails first', () => {
    const first = job('verify').steps[0]
    assert.match(first.name, /Refuse a real publish that does not start from a version tag/)
    assert.equal(
      String(first.if).trim(),
      `github.event_name == 'workflow_dispatch' && !inputs.dryRun && !${TAG_REF}`,
    )
    assert.match(first.run, /exit 1/)
  })
})

describe('release workflow — shape', () => {
  test('has exactly the three jobs, in the dependency order that matters', () => {
    assert.deepEqual(Object.keys(wf.jobs).sort(), ['github-release', 'publish', 'verify'])
    assert.equal(job('publish').needs, 'verify')
    assert.equal(job('github-release').needs, 'publish')
    assert.equal(job('verify').needs, undefined)
  })

  test('only the publish job is gated on the release environment', () => {
    assert.equal(job('publish').environment, 'release')
    assert.equal(job('verify').environment, undefined, 'verify must hold no environment')
    assert.equal(job('github-release').environment, undefined)
  })

  test('permissions: read at the top, id-token on publish alone, contents:write on github-release alone', () => {
    // Read EFFECTIVE permissions: a `contents: write` or `id-token: write` at the WORKFLOW level is inherited
    // by every job without a block of its own, and a job-level assertion would pass while the claim was false.
    assert.deepEqual(wf.permissions, { contents: 'read' })
    // `actions: read` is read-only; it lets the environment check read the environment's rules with the token.
    assert.deepEqual(job('verify').permissions, { contents: 'read', actions: 'read' })
    assert.deepEqual(job('publish').permissions, { 'id-token': 'write', contents: 'read' })
    assert.deepEqual(job('github-release').permissions, { contents: 'write' })
    for (const name of Object.keys(wf.jobs)) {
      const p = effectivePermissions(name)
      if (name === 'publish') assert.equal(p['id-token'], 'write')
      else assert.equal(p['id-token'], undefined, `${name} must not hold id-token`)
      if (name === 'github-release') assert.equal(p.contents, 'write')
      else assert.notEqual(p.contents, 'write', `${name} must not hold contents: write`)
    }
  })

  test('github-release runs only after a real publish from a tag push', () => {
    // The whole expression, not a substring, so an added `|| ...` or `always()` cannot slip through. `needs:
    // publish` (without `always()` or `!cancelled()`) means it is skipped when the publish failed or part-way.
    assert.equal(job('github-release').needs, 'publish')
    assert.equal(
      String(job('github-release').if).trim(),
      `github.event_name == 'push' && ${TAG_REF}`,
    )
    // The dry run can never reach it: a dry run is a dispatch.
    assert.doesNotMatch(String(job('github-release').if), /always\(\)|cancelled\(\)|dryRun/)
  })

  test('every job runs on a GitHub-hosted runner and is bounded by a timeout', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      assert.equal(j['runs-on'], 'ubuntu-latest', `${name} must run on a GitHub-hosted runner`)
      assert.ok(typeof j['timeout-minutes'] === 'number', `${name} has no timeout-minutes`)
    }
    assert.equal(job('publish')['timeout-minutes'], 360, 'publish waits on the reviewer')
  })

  test('a release is never cancelled in flight, and each ref has its own slot', () => {
    assert.equal(wf.concurrency['cancel-in-progress'], false)
    assert.match(String(wf.concurrency.group), /github\.ref/)
    for (const [name, j] of Object.entries(wf.jobs)) {
      assert.equal(j.concurrency, undefined, `${name} must use the workflow's concurrency group`)
    }
  })

  test('PUBLISHED_PACKAGES is declared at the workflow level', () => {
    assert.ok(
      typeof wf.env?.PUBLISHED_PACKAGES === 'string' && wf.env.PUBLISHED_PACKAGES.trim() !== '',
    )
  })

  test('the Version Packages flow is gone', () => {
    assert.doesNotMatch(RAW, /changesets\/action|changeset publish|Version Packages|pull-requests:/)
    assert.equal(wf.on.push.branches, undefined)
  })
})

describe('release workflow — who publishes', () => {
  // Does this step actually PUBLISH? A run LINE that begins with a publish command: prose lives inside `echo`,
  // which never starts a line with `npm`/`pnpm`.
  const PUBLISH_LINE =
    /(^|[\s;&|(])(npm|pnpm|yarn)\s+((-r|-w|--recursive)\s+)*(--filter\s+\S+\s+)?publish\b|\bchangeset\s+publish\b/
  const publishesInStep = (s) => (s.run ?? '').split('\n').some((l) => PUBLISH_LINE.test(l.trim()))

  test('the publish detector catches every route to a publish, and no prose', () => {
    for (const line of [
      'npm publish "$f" --provenance --access public',
      '  npm publish x.tgz --dry-run',
      'pnpm publish --filter your-cli',
      'pnpm -r publish',
      'pnpm changeset publish',
      'changeset publish',
    ]) {
      assert.match(line, PUBLISH_LINE, `missed: ${line}`)
    }
    for (const line of [
      'echo "the publish job runs next"',
      'echo "published=$published" >> "$GITHUB_OUTPUT"',
      'node scripts/changelog-section.mjs "$GITHUB_REF_NAME"',
      'gh release create "$GITHUB_REF_NAME"',
    ]) {
      assert.doesNotMatch(line, PUBLISH_LINE, `false positive: ${line}`)
    }
  })

  test('nothing outside the publish job runs a publish', () => {
    const elsewhere = Object.entries(wf.jobs)
      .filter(([n]) => n !== 'publish')
      .flatMap(([n, j]) => j.steps.filter(publishesInStep).map((s) => `${n}: ${s.name ?? s.uses}`))
    assert.deepEqual(elsewhere, [])
  })

  test('the publish job really is the one that publishes, a dry run and a real one', () => {
    // The mirror of the test above: a refactor that moved the publish OUT would leave that check vacuously
    // green. A guard that can only be satisfied by absence is not a guard.
    const names = job('publish')
      .steps.filter(publishesInStep)
      .map((s) => s.name)
    assert.deepEqual(names, ['Publish (dry-run)', 'Publish (real)'])
    assert.equal(
      String(job('publish').steps[at('publish', 'Publish (dry-run)')].if).trim(),
      "github.event_name == 'workflow_dispatch' && inputs.dryRun",
    )
    assert.equal(String(job('publish').steps[at('publish', 'Publish (real)')].if).trim(), REAL)
  })

  test('the publish job runs no code from the repository', () => {
    // It holds the OIDC token. No checkout, no install, no repository script: only the runner's tools, pinned
    // actions, one exact npm and inline shell.
    for (const s of job('publish').steps) {
      assert.doesNotMatch(
        s.uses ?? '',
        /^actions\/checkout/,
        'publish must not check out the repository',
      )
      assert.doesNotMatch(s.uses ?? '', /^pnpm\/action-setup/)
      assert.doesNotMatch(s.run ?? '', /\bpnpm\b|\bscripts\/|\.\/scripts|\bnpx\b/)
      assert.doesNotMatch(s.run ?? '', /\bnpm (ci|install|i)\b(?!\s+-g\s+npm@)/)
    }
  })

  test('publishing is tokenless and provenance is a flag on the command, not a hope', () => {
    // Read the parsed workflow, not the text: the header comment says there is no NPM_TOKEN.
    assert.doesNotMatch(
      JSON.stringify(wf),
      /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|NPM_CONFIG_PROVENANCE/,
    )
    for (const name of ['Publish (dry-run)', 'Publish (real)']) {
      const run = job('publish').steps[at('publish', name)].run
      assert.match(
        run,
        /npm publish .*--provenance --access public/,
        `${name} must pass --provenance`,
      )
    }
    assert.match(job('publish').steps[at('publish', 'Publish (dry-run)')].run, /--dry-run/)
    assert.doesNotMatch(job('publish').steps[at('publish', 'Publish (real)')].run, /--dry-run/)
  })

  test('a prerelease is published under the next dist-tag, in the dry run and the real publish', () => {
    // npm refuses to publish a prerelease without an explicit --tag, and `latest` must not move to one.
    for (const name of ['Publish (dry-run)', 'Publish (real)']) {
      const run = job('publish').steps[at('publish', name)].run
      assert.match(run, /tag=\(\)\n\s*case "\$VER" in \*-\*\) tag=\(--tag next\) ;; esac/, name)
      assert.match(run, /--access public (--dry-run )?"\$\{tag\[@\]\}"/, `${name} passes the tag`)
      assert.match(run, /read -r (NAME|_) VER FILE/, `${name} reads the version`)
    }
    // A release version must NOT carry the flag: the rule is on the hyphen alone.
    const run = job('publish').steps[at('publish', 'Publish (real)')].run
    assert.doesNotMatch(run, /--tag latest|--tag next --provenance/)
  })

  test('npm is installed at ONE exact version, 11.5.1 or newer, in the publish job', () => {
    const step = job('publish').steps[at('publish', 'Install the exact npm for Trusted Publishing')]
    const m = /^npm install -g npm@(\d+)\.(\d+)\.(\d+)$/.exec(step.run.trim())
    assert.ok(m, `not an exact version (a range or a tag moves under us): ${step.run}`)
    const [major, minor, patch] = m.slice(1).map(Number)
    assert.ok(
      major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))),
      'Trusted Publishing needs npm 11.5.1 or newer',
    )
  })

  test("the publish job's Node is the one .nvmrc names", () => {
    const setup = job('publish').steps.find((s) => (s.uses ?? '').startsWith('actions/setup-node'))
    const nvmrc = readFileSync(join(ROOT, '.nvmrc'), 'utf8').trim()
    assert.equal(String(setup.with['node-version']), nvmrc)
  })
})

describe('release workflow — ORDER IS LOAD-BEARING', () => {
  test('verify: every fixable check runs before the tarballs are packed, scanned and uploaded', () => {
    const order = [
      at('verify', 'Refuse a tagged commit that is not on main'),
      at('verify', 'Check the tag against the tree'),
      at('verify', 'Verify the release environment is really configured'),
      atRun('verify', /^pnpm run check$/),
      at('verify', 'Audit what actually ships'),
      at('verify', 'Build every package'),
      at('verify', 'Pack every package to a tarball'),
      at('verify', 'Leak-scan the packed tarballs'),
      at('verify', 'Record the tarball checksums'),
      job('verify').steps.findIndex((s) => (s.uses ?? '').startsWith('actions/upload-artifact')),
    ]
    assert.ok(!order.includes(-1), 'a step of the verify chain is missing')
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      `verify's steps are out of order: ${order.join(', ')}`,
    )
    const install = atRun('verify', /pnpm install --frozen-lockfile/)
    assert.ok(install < order[0], 'the install precedes the checks that run repository scripts')
  })

  test('verify: the tag check reads the tag, and runs only on a tag', () => {
    const tag = job('verify').steps[at('verify', 'Check the tag against the tree')]
    assert.equal(String(tag.if).trim(), TAG_REF)
    assert.match(tag.run, /node scripts\/check-release\.mjs --tag "\$\{GITHUB_REF_NAME\}"/)
    const onMain = job('verify').steps[at('verify', 'Refuse a tagged commit that is not on main')]
    assert.equal(String(onMain.if).trim(), TAG_REF)
    assert.match(onMain.run, /git merge-base --is-ancestor HEAD FETCH_HEAD/)
    assert.match(onMain.run, /exit 1/)
  })

  test('verify: the whole gate runs on the tagged commit, without the private needles', () => {
    const gate = job('verify').steps[atRun('verify', /^pnpm run check$/)]
    assert.equal(gate.env, undefined, 'the gate runs every dependency and test: it gets no secrets')
    const gates = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
      .scripts.check.split('&&')
      .map((part) => part.trim().replace(/^pnpm run /, ''))
    for (const script of [
      'lint',
      'format:check',
      'typecheck',
      'test',
      'test:release',
      'build',
      'smoke',
    ]) {
      assert.ok(gates.includes(script), `scripts.check does not run \`${script}\``)
    }
  })

  test('verify: the environment is checked before publish can start, and fails closed', () => {
    // `publish` runs no repository script, so this is the only place the check can run; a missing environment
    // is auto-created unprotected, so the check has to stop the run BEFORE the `publish` job starts.
    const step =
      job('verify').steps[at('verify', 'Verify the release environment is really configured')]
    assert.equal(step.run.trim(), 'node scripts/check-release.mjs --environment')
    assert.equal(step.if, undefined, 'the environment check runs on every run, dry runs included')
  })

  test('verify: the leak scan reads the packed tarballs and requires the private needles', () => {
    const scan = job('verify').steps[at('verify', 'Leak-scan the packed tarballs')]
    assert.match(
      scan.run,
      /verify-tarballs\.mjs --require-extra --from "\$RUNNER_TEMP\/release-tarballs"/,
    )
    assert.equal(scan.env.LEAK_SCAN_EXTRA, '${{ secrets.LEAK_SCAN_EXTRA }}')
    assert.equal(scan.if, undefined, 'the scan runs on a dry run too')
  })

  test('verify: the tarballs and their sums are uploaded, and publish downloads exactly them', () => {
    const up = job('verify').steps.find((s) => (s.uses ?? '').startsWith('actions/upload-artifact'))
    const down = job('publish').steps.find((s) =>
      (s.uses ?? '').startsWith('actions/download-artifact'),
    )
    assert.ok(up && down, 'the artifact is uploaded by verify and downloaded by publish')
    assert.equal(up.with.name, down.with.name)
    assert.equal(up.with['if-no-files-found'], 'error')
    assert.equal(job('publish').steps[0], down, 'the download is the first thing publish does')
  })

  test('publish: sums, then the tarball set, then the registry probes, then the publish', () => {
    const order = [
      at('publish', 'Check the tarball checksums'),
      at('publish', 'Install the exact npm for Trusted Publishing'),
      at('publish', 'Check the tarball set and work out the publish order'),
      at(
        'publish',
        'Refuse to publish an unbootstrapped name or a version already on the registry',
      ),
      at('publish', 'Publish (dry-run)'),
      at('publish', 'Publish (real)'),
      at('publish', 'Report what was published'),
    ]
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      `publish's steps are out of order`,
    )
    const probe = job('publish').steps[order[3]]
    assert.equal(String(probe.if).trim(), REAL, 'the probes run before a real publish')
    assert.match(probe.run, /npm view "\$NAME" version/)
    assert.match(probe.run, /npm view "\$NAME@\$VER" version/)
    const report = job('publish').steps[order[6]]
    assert.equal(String(report.if).trim(), REAL, 'the output exists only after a real publish')
    assert.equal(job('publish').outputs.published, '${{ steps.report.outputs.published }}')
    assert.equal(report.id, 'report')
  })

  test('github-release: the registry is read before the Release is created, and the notes before too', () => {
    const order = [
      at('github-release', 'Verify the release landed on the registry'),
      at('github-release', 'Extract the release notes'),
      at('github-release', 'Create the release'),
    ]
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    )
    const verify = job('github-release').steps[order[0]]
    assert.match(verify.run, /verify-published\.mjs "\$PUBLISHED" "\$PUBLISHED_PACKAGES"/)
    assert.equal(verify.env.PUBLISHED, '${{ needs.publish.outputs.published }}')
    assert.match(
      job('github-release').steps[order[1]].run,
      /changelog-section\.mjs "\$\{GITHUB_REF_NAME\}"/,
    )
    const create = job('github-release').steps[order[2]]
    assert.match(create.run, /gh release create "\$GITHUB_REF_NAME"/)
    assert.match(create.run, /--verify-tag/)
    assert.match(create.run, /--notes-file/)
  })

  test('github-release installs nothing and holds no publish command', () => {
    for (const s of job('github-release').steps) {
      assert.doesNotMatch(s.run ?? '', /\b(pnpm|npm|yarn)\b/)
    }
  })

  test("the sums file's own digest reaches publish outside the artifact, and is compared first", () => {
    // SHA256SUMS travels inside the artifact it protects, so a replaced artifact could carry a matching file.
    // The digest is a job output, which the artifact cannot carry.
    assert.equal(job('verify').outputs.sums, '${{ steps.sums.outputs.sha256 }}')
    const record = job('verify').steps[at('verify', 'Record the tarball checksums')]
    assert.equal(record.id, 'sums')
    assert.match(
      record.run,
      /echo "sha256=\$\(sha256sum SHA256SUMS \| cut -d' ' -f1\)" >> "\$GITHUB_OUTPUT"/,
    )
    const check = job('publish').steps[at('publish', 'Check the tarball checksums')]
    assert.equal(check.env.EXPECTED_SUMS_SHA256, '${{ needs.verify.outputs.sums }}')
    const compare = check.run.indexOf('"$actual" != "$EXPECTED_SUMS_SHA256"')
    assert.ok(compare > 0, 'publish compares the downloaded SHA256SUMS with the recorded digest')
    assert.match(check.run, /-z "\$EXPECTED_SUMS_SHA256"/, 'an empty expected digest fails closed')
    assert.ok(
      compare < check.run.indexOf('sha256sum --check --strict SHA256SUMS'),
      'the comparison comes before the sums are used',
    )
  })

  test('the checkouts leave no token in git config, and verify builds before it packs', () => {
    for (const name of ['verify', 'github-release']) {
      const co = job(name).steps.find((s) => (s.uses ?? '').startsWith('actions/checkout'))
      assert.equal(
        co.with['persist-credentials'],
        false,
        `${name}'s checkout must not persist the token`,
      )
    }
    assert.equal(
      job('verify').steps[at('verify', 'Build every package')].run.trim(),
      'pnpm run build',
    )
  })

  test('verify shows the approver the tagged commit and that it is on main', () => {
    const run = job('verify').steps[at('verify', 'Refuse a tagged commit that is not on main')].run
    assert.match(run, /git rev-parse HEAD\)[^\n]*\n[^\n]*on main: yes/)
    assert.match(run, />> "\$GITHUB_STEP_SUMMARY"/)
    assert.ok(
      run.indexOf('exit 1') < run.indexOf('GITHUB_STEP_SUMMARY'),
      'only a commit on main is shown as such',
    )
  })

  test('the checkout that feeds the on-main check is not shallow', () => {
    const checkout = job('verify').steps.find((s) => (s.uses ?? '').startsWith('actions/checkout'))
    assert.equal(checkout?.with?.['fetch-depth'], 0)
  })

  test('the registry probes of publish are built from the tarballs, not from the repository', () => {
    const run =
      job('publish').steps[at('publish', 'Check the tarball set and work out the publish order')]
        .run
    assert.match(run, /PUBLISHED_PACKAGES/)
    assert.match(run, /package\/package\.json/)
    assert.match(run, /peerDependencies/, 'a peer dependency counts for the publish order')
    assert.match(
      run,
      /does not match the tarballs' version/,
      'the tag is compared with the tarballs',
    )
  })
})

describe('release workflow — supply chain', () => {
  test('every action in EVERY workflow is pinned to a full commit SHA', () => {
    // Every workflow, not just this one: a tag can be moved to point at new code, and the job that runs on
    // every pull request is exactly where that matters.
    const dir = join(ROOT, '.github/workflows')
    const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))
    assert.ok(files.length > 1, 'sanity: more than one workflow exists')
    const unpinned = []
    for (const f of files) {
      const w = parse(readFileSync(join(dir, f), 'utf8'))
      for (const [name, j] of Object.entries(w.jobs ?? {})) {
        for (const s of j.steps ?? []) {
          if (s.uses && !s.uses.startsWith('./') && !/@[0-9a-f]{40}$/.test(s.uses)) {
            unpinned.push(`${f} › ${name}: ${s.uses}`)
          }
        }
      }
    }
    assert.deepEqual(unpinned, [])
  })

  test('every pinned action in release.yml names its version in a trailing comment', () => {
    const lines = RAW.split('\n').filter((l) => /^\s*- uses: /.test(l))
    assert.ok(lines.length >= 6)
    for (const l of lines) assert.match(l, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, l)
  })
})
