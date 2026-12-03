/**
 * Guards the SHAPE and STEP ORDER of the release workflow.
 *
 * The ordering is encoded as a test over the pipeline definition, because a comment saying "this must run
 * first" does not survive the next edit. This file is that test. The
 * workflow carries a long comment headed ORDER IS LOAD-BEARING; the comment explains WHY, and these
 * assertions are what actually hold the line.
 *
 * The orderings are correctness properties, not style:
 *   • in `prepare`, the registry check must precede `changesets/action` — that action's version mode
 *     REWRITES every packages/*\/package.json in the working tree, so a check after it reads bumped
 *     versions and reports a release as due on an ordinary feature merge;
 *   • in `publish`, everything still fixable must precede the irreversible publish, and anything that
 *     creates external state must follow it.
 *
 * Assertions are about job MEMBERSHIP and EFFECTIVE permissions rather than the presence of strings,
 * because the failure this most needs to catch is a step silently re-parented into the wrong job by an
 * anchor-based edit — which leaves every name and every permission looking right.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const wf = parse(readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8'))

const job = (name) => {
  const j = wf.jobs[name]
  if (!j) throw new Error(`release.yml has no "${name}" job`)
  return j
}
/** Permissions as GitHub resolves them: the job block wins, else the workflow block. */
const effectivePermissions = (name) => job(name).permissions ?? wf.permissions ?? {}
const stepLabels = (name) => job(name).steps.map((s) => s.name ?? s.uses ?? s.run ?? '')
/** Index of the first step in `name` whose label matches — -1 if the job does not contain it. */
const indexOf = (name, re) => stepLabels(name).findIndex((l) => re.test(l))
/**
 * Index of a step by its `id:`, which is the only stable handle a step has.
 *
 * Matching on label text is how the ordering assertion below was first written, and it was VACUOUS: the
 * pattern `/check/` matched `actions/checkout` at step 0, so `0 < versionStep` held no matter where the
 * real step sat. It passed on a correct tree for the wrong reason and passed on the mutated tree too.
 */
const indexOfId = (name, id) => {
  const i = job(name).steps.findIndex((s) => s.id === id)
  assert.ok(i >= 0, `${name} has no step with id: ${id}`)
  return i
}

describe('release workflow — shape', () => {
  test('has exactly the three jobs, in the dependency order that matters', () => {
    assert.deepEqual(Object.keys(wf.jobs).sort(), ['github-release', 'prepare', 'publish'])
    assert.equal(job('publish').needs, 'prepare')
    assert.equal(job('github-release').needs, 'publish')
  })

  test('no job is switched on or off by a repository variable', () => {
    // The workflow has no on/off switch: a publish waits for the Version Packages merge and the `release`
    // environment's approval instead. A variable in a job's if would be a dormant switch that a maintainer can
    // forget is set. Known limit: the condition is read as text, so only the `vars.` spelling is caught.
    for (const name of Object.keys(wf.jobs)) {
      assert.doesNotMatch(
        String(job(name).if ?? ''),
        /\bvars\./,
        `${name}: a job's if must not read a repository variable`,
      )
    }
    assert.equal(job('prepare').if, undefined, 'prepare runs on every push to main')
    // The whole expression, not a substring, so an added `|| ...` or `always()` cannot slip through.
    assert.equal(
      String(job('publish').if).trim(),
      "${{ needs.prepare.outputs.should_publish == 'true' }}",
    )
    assert.equal(
      String(job('github-release').if).trim(),
      "${{ !cancelled() && needs.publish.outputs.published == 'true' }}",
    )
  })

  test('a commit with pending changeset notes is never due for a publish', () => {
    // Without the switch, the first push of a family whose manifests carry a version npm never had would ask
    // for a release approval with nothing to release. Known limit: read as text, this checks the probe step
    // carries the rule after its registry loop, not how bash runs it.
    const probe = job('prepare').steps.find((st) => st.id === 'check')
    assert.ok(probe, 'prepare has the registry probe step (id: check)')
    const run = String(probe.run)
    const guard = run.indexOf('for note in .changeset/*.md')
    assert.ok(
      guard > run.lastIndexOf('done', guard - 1) && guard > run.indexOf('npm view'),
      'the guard follows the registry loop',
    )
    assert.match(
      run,
      /if \[ "\$should" = true \] && \[ "\$pending" -gt 0 \]; then[\s\S]*?should=false/,
    )
    assert.ok(
      guard < run.indexOf('should_publish=$should'),
      'the guard runs before the output is written',
    )
  })

  test('only the publish job is gated on the release environment', () => {
    assert.equal(job('publish').environment, 'release')
    assert.equal(job('prepare').environment, undefined)
    assert.equal(job('github-release').environment, undefined)
  })

  test('keeps contents:write OFF the job that publishes — EFFECTIVE, not just job-level', () => {
    // A `contents: write` added at the WORKFLOW level would be inherited by the publish job, and a
    // job-level-only assertion would pass while the hardening claim became false.
    assert.notEqual(effectivePermissions('publish').contents, 'write')
    assert.equal(effectivePermissions('publish')['id-token'], 'write')
    assert.equal(effectivePermissions('github-release').contents, 'write')
    // And the job holding the write scope must not be able to publish.
    assert.equal(effectivePermissions('github-release')['id-token'], undefined)
  })

  // Does this step actually PUBLISH? Two false positives had to be designed out, and both are the same
  // mistake in different clothes: matching the word rather than the command.
  //   • `prepare`'s guard script is full of `should_publish` and "a publish is due";
  //   • the pre-flight echoes "changeset publish will skip it" as an explanatory log line.
  // So: the changesets action's `publish:` input, or a run LINE that begins with a publish command —
  // prose lives inside `echo`, which never starts a line with `npm`/`pnpm`/`changeset`.
  const PUBLISH_LINE = new RegExp(
    [
      String.raw`^(npx\s+|pnpm\s+(exec\s+|dlx\s+)?)?changeset\s+publish\b`, // any route to changeset publish
      String.raw`^(npm|pnpm)\s+((-r|-w|--recursive)\s+)*(--filter\s+\S+\s+)?publish\b`,
      String.raw`^(npm|pnpm)\s+((-w|--workspace-root)\s+)?(run\s+)?release(?=\s|$)`, // the release script
    ].join('|'),
  )
  const publishesInStep = (s) =>
    Boolean(s.with?.['publish-script']) ||
    (s.run ?? '').split('\n').some((l) => PUBLISH_LINE.test(l.trim()))

  test('the publish detector catches every route to a publish, and no prose', () => {
    for (const line of [
      'changeset publish',
      'pnpm changeset publish',
      'pnpm exec changeset publish',
      'npx changeset publish',
      'pnpm publish --filter your-cli',
      'pnpm -r publish',
      'npm publish --access public',
      'pnpm release',
      'pnpm run release',
      'pnpm -w run release',
      'npm run release',
    ]) {
      assert.match(line, PUBLISH_LINE, `missed: ${line}`)
    }
    for (const line of [
      'echo "changeset publish will skip it"',
      'echo "should_publish=true" >> "$GITHUB_OUTPUT"',
      'pnpm run release-notes',
      'node scripts/release-notes.mjs "$name" "$version"',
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

  test('the publish job really is the one that publishes', () => {
    // The mirror of the test above: if a refactor moved the publish OUT, that check would still pass by
    // being vacuously empty. A guard that can only be satisfied by absence is not a guard.
    assert.equal(job('publish').steps.filter(publishesInStep).length, 1)
  })

  test('a release is never cancelled in flight', () => {
    assert.equal(job('publish').concurrency['cancel-in-progress'], false)
    // prepare also decides whether its commit is due a release, so a newer push must not cancel it — and it
    // must NOT share publish's group, or a release parked on the approval gate would hold every prepare.
    assert.equal(job('prepare').concurrency['cancel-in-progress'], false)
    assert.notEqual(job('prepare').concurrency.group, job('publish').concurrency.group)
  })

  test('every job is bounded by a timeout', () => {
    for (const [name, j] of Object.entries(wf.jobs)) {
      assert.ok(typeof j['timeout-minutes'] === 'number', `${name} has no timeout-minutes`)
    }
  })
})

describe('release workflow — ORDER IS LOAD-BEARING', () => {
  test('prepare: the registry check runs BEFORE changesets/action rewrites the tree', () => {
    const check = indexOfId('prepare', 'check')
    const versionStep = stepLabels('prepare').findIndex((l) => /changesets\/action/.test(l))
    assert.ok(versionStep >= 0, 'prepare does not run changesets/action')
    assert.ok(
      check < versionStep,
      `the registry check (step ${check}) must precede changesets/action (step ${versionStep}); ` +
        'after it, the check reads versions that `changeset version` has already bumped',
    )
  })

  test('publish: everything fixable precedes the irreversible publish', () => {
    const publishStep = stepLabels('publish').findIndex((l) => /changesets\/action/.test(l))
    assert.ok(publishStep >= 0, 'publish does not run changesets/action')
    // This repository's one list of gates is `scripts.check`; the publish job runs all of it as one step,
    // so the gates that matter most must be in that list for the step to cover them.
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
    const check = job('publish').steps.findIndex((s) => (s.run ?? '').trim() === 'pnpm run check')
    assert.ok(check >= 0, 'publish does not run `pnpm run check`')
    assert.ok(check < publishStep, `\`pnpm run check\` (step ${check}) must run before the publish`)
    for (const [what, re] of [
      ['the release-setup re-verification', /Re-verify the release setup/],
    ]) {
      const i = indexOf('publish', re)
      assert.ok(i >= 0, `publish is missing ${what}`)
      assert.ok(
        i < publishStep,
        `${what} (step ${i}) must run before the publish (step ${publishStep})`,
      )
    }
    for (const id of ['preflight', 'audit', 'tarballs']) {
      assert.ok(
        indexOfId('publish', id) < publishStep,
        `the "${id}" step must run before the publish`,
      )
    }
  })

  test('publish: registry verification runs AFTER the publish, never before', () => {
    const publishStep = stepLabels('publish').findIndex((l) => /changesets\/action/.test(l))
    const verify = indexOf('publish', /Verify the release landed/)
    assert.ok(verify > publishStep, 'the registry verification must follow the publish it verifies')
  })

  test('the checkout that feeds a tag-reading gate is not shallow', () => {
    for (const name of ['publish', 'github-release']) {
      const checkout = job(name).steps.find((s) => (s.uses ?? '').startsWith('actions/checkout'))
      assert.equal(checkout?.with?.['fetch-depth'], 0, `${name}'s checkout must not be shallow`)
    }
  })
})

describe('release workflow — changesets/action v2 contract', () => {
  const changesetsSteps = () =>
    Object.values(wf.jobs).flatMap((j) =>
      j.steps.filter((s) => (s.uses ?? '').startsWith('changesets/action@')),
    )
  const publishStep = () => job('publish').steps.find((s) => s.id === 'changesets')

  test('the action major matches the @changesets/cli major — the half-migration guard', () => {
    // action v1 parses `New tag:` lines out of stdout; CLI 3 never prints them and reports through a
    // CHANGESETS_OUTPUT file instead. Pairing action v1 with CLI 3 therefore publishes for real and then
    // reports `published: false` with an empty package list — packages on npm, no tags, no Releases.
    // Dependabot groups npm and actions updates SEPARATELY, so either half can arrive alone, and CI never
    // runs release.yml. This test is the only thing that would notice.
    const raw = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
    const actionMajors = [...raw.matchAll(/changesets\/action@[0-9a-f]{40} # v(\d+)/g)].map((m) =>
      Number(m[1]),
    )
    assert.ok(
      actionMajors.length >= 2,
      'expected both changesets/action steps to carry a # vN comment',
    )
    assert.equal(
      new Set(actionMajors).size,
      1,
      'the two changesets/action steps are on different majors',
    )
    // The INSTALLED CLI is the authority: it is what `changeset publish` runs, wherever its range is declared.
    const installed = JSON.parse(
      readFileSync(join(ROOT, 'node_modules/@changesets/cli/package.json'), 'utf8'),
    ).version
    assert.equal(
      Number(installed.split('.')[0]),
      actionMajors[0] + 1,
      `changesets/action v${actionMajors[0]} pairs with @changesets/cli ${actionMajors[0] + 1}.x, not ${installed}`,
    )
    // And a catalog range, when there is one, must agree — so the next install cannot drift.
    const ws = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8')
    const range = /^\s+'@changesets\/cli':\s*[\^~]?(\d+)\./m.exec(ws)
    if (range) assert.equal(Number(range[1]), actionMajors[0] + 1, 'the catalog range disagrees')
  })

  test('uses only inputs the pinned action declares — v2 throws on v1 names', () => {
    // The `inputs:` of changesets/action v2.1.2's action.yml. An allowlist, not a list of the renamed v1
    // inputs: v2 throws on any input it does not know, `title` and `commitMode` included.
    const V2 = new Set([
      'github-token',
      'publish-script',
      'version-script',
      'commit-message',
      'pr-title',
      'pr-draft',
      'pr-base-branch',
      'create-github-releases',
      'push-git-tags',
      'push-with-git-cli',
      'cwd',
    ])
    for (const s of changesetsSteps()) {
      for (const input of Object.keys(s.with ?? {})) {
        assert.ok(
          V2.has(input),
          `changesets/action step uses "${input}", which v2.1.2 does not declare`,
        )
      }
    }
  })

  test('the publish step turns off BOTH releases and tag pushing', () => {
    // Since v2, `create-github-releases: false` no longer stops tag pushing. Without `push-git-tags: false`
    // the action tries to push tags with a read-only token, gets a 403 per package, warns, and carries
    // on — so the guarantee would rest on a missing scope rather than on configuration.
    assert.equal(publishStep().with['create-github-releases'], false)
    assert.equal(publishStep().with['push-git-tags'], false)
  })

  test('reads the RENAMED output — a stale name evaluates to an empty string', () => {
    const raw = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
    assert.doesNotMatch(raw, /steps\.changesets\.outputs\.publishedPackages/)
    assert.match(
      job('publish').outputs.publishedPackages,
      /steps\.changesets\.outputs\.published-packages/,
    )
  })

  test('passes no GITHUB_TOKEN env to the action — v2 throws if it disagrees with the input', () => {
    for (const s of changesetsSteps()) assert.equal(s.env?.GITHUB_TOKEN, undefined)
  })
})

describe('release workflow — release-toolchain rules', () => {
  test('the publish job installs no npm of its own: pnpm 12 publishes without it', () => {
    // An `npm install -g` here would pull a registry package, younger than the 7-day cooldown, into the one
    // job holding the OIDC token, for a tool the publish never calls.
    for (const s of job('publish').steps) assert.doesNotMatch(s.run ?? '', /\bnpm (install|i) -g\b/)
  })

  test('provenance is required: the shim goes on PATH before the publish step', () => {
    const steps = job('publish').steps
    const shim = steps.findIndex((s) => s.name === 'Require provenance on every publish')
    assert.ok(shim >= 0, 'the provenance step is missing')
    assert.ok(
      shim < indexOfId('publish', 'changesets'),
      'the provenance step must run before publishing',
    )
    assert.match(steps[shim].run, /scripts\/provenance.*GITHUB_PATH/)
  })

  test('nothing relies on NPM_CONFIG_PROVENANCE: pnpm 12 ignores it', () => {
    const raw = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
    assert.doesNotMatch(raw, /^\s*NPM_CONFIG_PROVENANCE:/m)
  })

  test('every action in EVERY workflow is pinned to a full commit SHA', () => {
    // Every workflow, not just this one. The first version of this test parsed only release.yml, and
    // ci.yml sat on mutable `@v4` tags the whole time without it noticing — a tag can be moved to point at
    // new code, and the job that runs on every pull request is exactly where that matters.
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

  test('PUBLISHED_PACKAGES is declared at the workflow level', () => {
    assert.ok(
      typeof wf.env?.PUBLISHED_PACKAGES === 'string' && wf.env.PUBLISHED_PACKAGES.trim() !== '',
    )
  })
})
