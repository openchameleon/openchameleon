/**
 * Release-setup gate.
 *
 * Classes of release defect that are invisible until a release is already in flight, and that produce the
 * worst shape of failure there is: a GREEN run that published the wrong thing, or nothing, irreversibly.
 * This script is the detector for them, so that "is the release setup still sound?" is a check rather than
 * a judgement call.
 *
 *   1. THE PACKAGE SET DRIFTED (offline). `release.yml` declares `PUBLISHED_PACKAGES`, the names this
 *      pipeline is expected to publish, and every per-package guard in it refuses to run without that
 *      list. It is a constant in a YAML file, so nothing keeps it true: add a package and the guards go on
 *      checking the old set, and the new name, which has no npm Trusted Publisher because it has never been
 *      published, reaches the publish unguarded. Checking NAMES rather than a count also catches a rename,
 *      and one package removed while another is added, which leave a count unchanged. This check is what
 *      makes adding a package fail HERE, in CI, where the fix is to bootstrap the name, instead of failing
 *      mid-publish where some of the family is already on the registry, immutably.
 *
 *   2. THE FAMILY IS NOT IN LOCKSTEP (offline). The three packages release at one version, pin each other,
 *      and are published from one tag. A manifest that lags a bump makes the tag disagree with it, so the
 *      release refuses; this makes the disagreement fail on the pull request that caused it.
 *
 *   3. THE APPROVAL GATE IS NOT ACTUALLY THERE (--environment, needs network). The publish job declares
 *      `environment: release`, which reads like a gate but is only a NAME. GitHub's documented behaviour is
 *      that "running a workflow that references an environment that does not exist will create an
 *      environment with the referenced name", and "the newly created environment will not have any
 *      protection rules". So if the environment was never created, or is deleted, or loses its reviewer,
 *      the publish job does not fail and does not pause. It publishes. The YAML is unchanged, the docs
 *      still describe an approval step, and the only evidence is a release that nobody approved. The
 *      environment must also admit version tags: a tag push is the only thing that starts a publish, and an
 *      environment that admits nothing, or every branch and tag, is not the setup the docs describe.
 *
 *   4. A PENDING CHANGESET NAMES A PACKAGE THAT CAN NEVER VERSION (offline). Since @changesets/cli 3,
 *      private packages are never versioned. A changeset that names one alongside a public package makes
 *      `changeset version` fail ("Mixed changesets"); one that names only private packages is never
 *      consumed, so every release refuses because the commit "still carries changesets". A name no
 *      manifest declares fails the same way. `pnpm changeset` hides private packages from its menu, but a
 *      hand-written or generated changeset does not, so this checks every one.
 *
 *   5. THE TAG DISAGREES WITH THE TREE (--tag, offline). A `vX.Y.Z` tag may be released only when every
 *      publishable manifest is at X.Y.Z, no changeset note is left pending (the version bump consumes them),
 *      and the root CHANGELOG.md has a non-empty section for X.Y.Z (it becomes the Release's notes). The
 *      release workflow's `verify` job runs it on the tag, before anything is packed or published.
 *
 * The decision logic is exported as pure functions so `tests/scripts/check-release.test.mjs` can drive
 * every branch, including the ones that need a registry outage or a deleted environment to reach for real.
 *
 * Usage:
 *   node scripts/check-release.mjs                 # offline checks only
 *   node scripts/check-release.mjs --environment   # also verify the GitHub `release` environment
 *   node scripts/check-release.mjs --tag v0.1.0    # also check that tag against the tree
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { extractSection } from './changelog-section.mjs'

export const ENVIRONMENT = 'release'

/** The one pattern the `release` environment's deployment policy must admit: a version tag. */
export const TAG_PATTERN = 'v*.*.*'

/**
 * Read `PUBLISHED_PACKAGES` out of the workflow.
 *
 * A single top-level scalar, so a regex reads it exactly as YAML would — no parser, and no dependency that
 * could itself drift. This is an UNDECLARED FORMATTING CONTRACT on release.yml (two-space indent, single
 * quotes, one line), which is why the test suite pins it against the real file: if prettier or an edit ever
 * reshapes that line, the regex stops matching and the failure must be loud rather than a silent pass.
 */
export function parsePublishedPackages(workflowText) {
  const m = /^ {2}PUBLISHED_PACKAGES: '([^']*)'$/m.exec(workflowText)
  return m ? m[1].split(/\s+/).filter(Boolean) : null
}

/** Compare the declared names against the workspace, in BOTH directions. Returns a list of problems. */
export function comparePackages(listed, manifests) {
  const problems = []
  const publishable = manifests.filter((m) => !m.private).map((m) => m.name)
  const privateNames = manifests.filter((m) => m.private).map((m) => m.name)

  // A duplicate is invisible to a set comparison, but the workflow's pre-flight counts TOKENS against
  // MANIFESTS — so a duplicated name passes here and then fails the release job with "one was renamed,
  // moved or lost", which is false and points at the wrong file. Reject it where the fix is cheap.
  const dupes = listed.filter((n, i) => listed.indexOf(n) !== i)
  if (dupes.length > 0) {
    problems.push(
      `PUBLISHED_PACKAGES lists ${[...new Set(dupes)].join(', ')} more than once. The release job counts ` +
        'names against manifests, so a duplicate makes it refuse with a misleading "renamed, moved or ' +
        'lost" error. Remove the repeat.',
    )
  }

  for (const name of listed.filter((n) => !publishable.includes(n))) {
    problems.push(
      `release.yml lists ${name} in PUBLISHED_PACKAGES, but no publishable manifest under packages/ ` +
        `declares that name.` +
        (privateNames.includes(name)
          ? ' It carries `private: true`, so it cannot be published and the release would ship less than ' +
            'it claims.'
          : ' It was renamed, moved or removed. A short family is a PARTIAL publish, not a smaller release.'),
    )
  }
  for (const name of publishable.filter((n) => !listed.includes(n))) {
    problems.push(
      `${name} is publishable but is not in release.yml's PUBLISHED_PACKAGES.\n` +
        '       If this package is NEW: its npm name almost certainly does not exist yet, and a Trusted ' +
        'Publisher cannot be bound to a name that has never been published. Publish the name once by hand, ' +
        'bind its Trusted Publisher on npmjs.com, and only then add it to the list — otherwise the release ' +
        'publishes every dependency level below this one and then fails on it, leaving a partial, immutable ' +
        'release.\n       If it should never publish, mark it `private: true`.',
    )
  }
  return problems
}

/**
 * Classify a GitHub environments API result. FAILS CLOSED: only a 200 carrying a required-reviewers rule and a
 * custom deployment policy that admits the version-tag pattern is "fine". "Could not check" is never read as
 * "the gate is there".
 *
 * `policies` is the `branch_policies` array of the environment's deployment-branch-policies listing
 * (`{ name, type }` each, `type` being `branch` or `tag`), or `undefined` when it could not be read.
 */
export function evaluateEnvironment({ status, body, slug, repoExists, policies }) {
  if (status === 404 && repoExists === false) {
    return [
      `GitHub has no repository \`${slug}\`, so the \`${ENVIRONMENT}\` environment could not be checked — ` +
        "refusing to assume the gate exists. Fix the slug (GITHUB_REPOSITORY, or the root manifest's " +
        'repository.url) rather than the environment.',
    ]
  }
  if (status === 404) {
    return [
      `${slug} has no \`${ENVIRONMENT}\` environment, but release.yml's publish job declares ` +
        `\`environment: ${ENVIRONMENT}\`.\n       That is NOT an error at run time: GitHub auto-creates a ` +
        'referenced environment with NO protection rules, so the publish job would run straight through ' +
        'without pausing and publish to npm unapproved.\n       Create it: Settings → Environments → New ' +
        `environment → \`${ENVIRONMENT}\`, add the maintainer as a REQUIRED REVIEWER, and limit deployments ` +
        `to the \`${TAG_PATTERN}\` tag pattern (RELEASING.md, "One-time setup", has the commands).`,
    ]
  }
  if (status !== 200) {
    return [
      `GitHub API returned ${status} for the \`${ENVIRONMENT}\` environment of ${slug} — refusing to ` +
        'assume the gate exists. A non-404 error is not evidence either way.',
    ]
  }

  const problems = []
  const rules = Array.isArray(body?.protection_rules) ? body.protection_rules : []
  const reviewers = rules
    .filter((r) => r.type === 'required_reviewers')
    .flatMap((r) => r.reviewers ?? [])
  if (reviewers.length === 0) {
    problems.push(
      `${slug}'s \`${ENVIRONMENT}\` environment exists but has NO required reviewers, so it pauses for ` +
        'nobody. The environment name alone is not the gate — the required reviewer is. Add one under ' +
        'Settings → Environments → release.',
    )
  }
  // A tag push starts every publish, so the environment must be limited to version tags: a custom policy (not
  // "protected branches only", which refuses a tag run, and not "all branches", which admits anything)
  // holding the `v*.*.*` tag pattern, and no pattern that matches every ref. An unverified claim in a
  // hardening doc is the same defect class as the missing environment itself, so check it too.
  const policy = body?.deployment_branch_policy
  const customPolicy =
    rules.some((r) => r.type === 'branch_policy') &&
    policy?.custom_branch_policies === true &&
    policy?.protected_branches === false
  const advice =
    `Limit deployments to the \`${TAG_PATTERN}\` tag pattern: Settings → Environments → release → ` +
    'Deployment branches and tags → Selected branches and tags (RELEASING.md, "One-time setup", has the commands).'
  if (!customPolicy) {
    problems.push(
      `${slug}'s \`${ENVIRONMENT}\` environment does not use a custom deployment policy, so a tag push ` +
        'is either refused (protected branches only) or admitted from anywhere (no restriction). ' +
        advice,
    )
  } else if (!Array.isArray(policies)) {
    problems.push(
      `could not read the deployment policies of ${slug}'s \`${ENVIRONMENT}\` environment — refusing to ` +
        'assume they admit the version tag and nothing else.',
    )
  } else {
    if (!policies.some((p) => p.type === 'tag' && p.name === TAG_PATTERN)) {
      problems.push(
        `${slug}'s \`${ENVIRONMENT}\` environment has a custom deployment policy, but no \`tag\` entry ` +
          `named \`${TAG_PATTERN}\`, so a version tag's publish would be refused by GitHub. ${advice}`,
      )
    }
    const open = policies.filter((p) => /^\*+$/.test(p.name))
    if (open.length > 0) {
      problems.push(
        `${slug}'s \`${ENVIRONMENT}\` environment admits \`${open.map((p) => p.name).join('`, `')}\`, ` +
          'a pattern that matches every ref, so any branch or tag could be approved for a publish. ' +
          advice,
      )
    }
  }
  return problems
}

/**
 * Every publishable package must be at one version: the family is released together from one tag. Returns a
 * list of problems. Private packages are not published, so their version is not part of the family's.
 */
export function checkLockstep(manifests) {
  const published = manifests.filter((m) => !m.private)
  const versions = [...new Set(published.map((m) => m.version))]
  if (versions.length <= 1) return []
  return [
    `the publishable packages are not at one version: ` +
      published.map((m) => `${m.name}@${m.version}`).join(', ') +
      '. They release together, so every manifest must carry the same version.',
  ]
}

/**
 * Check a `vX.Y.Z` tag against the tree it would release. Returns a list of problems.
 *   - the tag is `v` plus the version, and every publishable manifest carries exactly that version;
 *   - no changeset note is pending: the version bump consumes them, so a note left behind means the commit is
 *     not the one the bump made;
 *   - the changelog has a non-empty section for the version (the Release's notes), checked here, before the
 *     publish, because a changelog is a two-line edit and a published tarball is not.
 */
export function checkTag(tag, manifests, changesets, changelogText) {
  const problems = []
  const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag)
  if (!m) {
    return [`the tag \`${tag}\` is not \`v\` followed by a version such as \`v0.1.0\``]
  }
  const version = m[1]
  const published = manifests.filter((x) => !x.private)
  if (published.length === 0)
    problems.push('no publishable manifest was found, so nothing matches the tag')
  for (const pkg of published) {
    if (pkg.version !== version) {
      problems.push(`tag ${tag} does not match ${pkg.name} version ${pkg.version}`)
    }
  }
  if (changesets.length > 0) {
    problems.push(
      `${changesets.length} changeset note(s) are still pending (${changesets.map((c) => c.file).join(', ')}): ` +
        'the version bump consumes them, so this is not the commit that bump made. Run `pnpm version:packages` ' +
        'on the release branch.',
    )
  }
  try {
    extractSection(changelogText, version)
  } catch (err) {
    problems.push(`CHANGELOG.md cannot supply the release notes for ${tag}: ${err.message}`)
  }
  return problems
}

/** owner/repo, from the Actions env when there is one, else from the manifest that names the remote. */
export function repoSlugFrom(env, rootManifestJson) {
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY
  const url = rootManifestJson.repository?.url ?? ''
  const m = /github\.com[/:]([^/]+\/[^/.]+)/.exec(url)
  if (!m)
    throw new Error(
      `cannot determine owner/repo from the root manifest's repository.url (${url || 'unset'})`,
    )
  return m[1]
}

/**
 * Refuse a manifest whose text carries `\uXXXX` escapes.
 *
 * Valid JSON, invisible to prettier, and silently produced by any tool that re-serialises a manifest with
 * ASCII-only output — `JSON.stringify` is fine, but Python's `json.dumps` escapes non-ASCII by default, and
 * that is exactly how an em-dash in this repo's own description became the six literal characters
 * `\u2014`. It matters because `description` is the text on the package's registry page: the mangling
 * ships, and nothing else in the pipeline looks at it.
 */
export function findEscapedManifests(root, paths) {
  const bad = []
  for (const rel of paths) {
    const file = join(root, rel)
    if (!existsSync(file)) continue
    const hits = [...new Set(readFileSync(file, 'utf8').match(/\\u[0-9a-fA-F]{4}/g) ?? [])]
    if (hits.length > 0) bad.push({ path: rel, hits })
  }
  return bad
}

/** Files in `.changeset/` that are not changesets — the same exclusions the release pre-flight applies. */
const NOT_CHANGESETS = new Set(['README.MD', 'AGENTS.MD', 'CLAUDE.MD', 'GEMINI.MD'])

/** The pending changesets under `root`, as `{ file, text }`. */
export function readChangesets(root) {
  const dir = join(root, '.changeset')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !NOT_CHANGESETS.has(f.toUpperCase()))
    .sort()
    .map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }))
}

/**
 * The package names a changeset bumps — read exactly the way @changesets/parse 1.0 reads them (the same
 * frontmatter pattern, the same YAML library, the same checks), so this accepts and rejects what
 * `changeset version` will. `null` when Changesets itself would refuse the file.
 */
export function changesetPackages(text) {
  if (text.trim() === '') return null
  const front = /\s*---([^]*?)\r?\n\s*---(\s*(?:\n|$)[^]*)/.exec(text)
  if (!front) return null
  let releases
  try {
    releases = parseYaml(front[1])
  } catch {
    return null
  }
  if (releases === null || releases === undefined) return []
  if (typeof releases !== 'object' || Array.isArray(releases)) return null
  const names = Object.keys(releases)
  const valid = ['major', 'minor', 'patch', 'none']
  if (names.some((n) => n.trim() === '' || !valid.includes(releases[n]))) return null
  return names
}

/** Every pending changeset may name only packages that will actually publish. */
export function checkChangesets(changesets, manifests) {
  const byName = new Map(manifests.map((m) => [m.name, m]))
  const problems = []
  for (const { file, text } of changesets) {
    const names = changesetPackages(text)
    if (names === null) {
      problems.push(`.changeset/${file} has no readable frontmatter of \`package: bump\` lines`)
      continue
    }
    for (const name of names) {
      const m = byName.get(name)
      if (m === undefined) {
        problems.push(
          `.changeset/${file} names ${name}, which no manifest under packages/ declares — ` +
            '`changeset version` cannot apply it. Fix the name or remove it from the changeset.',
        )
      } else if (m.private) {
        problems.push(
          `.changeset/${file} names ${name}, which is private. @changesets/cli 3 never versions a private ` +
            'package: alongside a public one this makes `changeset version` fail, and on its own the ' +
            'changeset is never consumed, so every later release refuses. Remove it from the changeset.',
        )
      }
    }
  }
  return problems
}

/**
 * Every workspace manifest under packages/.
 *
 * Skips a directory with no package.json and reports a malformed one by PATH rather than throwing a raw
 * parse error. This runs on every PR, so a tracked `packages/<something>/` without a manifest — a fixtures
 * dir, or the stub you scaffold while bootstrapping a new package — must produce this script's own FAIL
 * reporting, not an unreadable node stack. Every other manifest walker in this pipeline already tolerates
 * it; this one is the odd one out if it does not.
 */
export function readManifests(root, problems = []) {
  const dir = join(root, 'packages')
  if (!existsSync(dir)) {
    problems.push(`no packages/ directory under ${root} — nothing to check`)
    return []
  }
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name, 'package.json')
    if (!existsSync(path)) {
      problems.push(
        `packages/${entry.name}/ has no package.json — remove the directory or add a manifest`,
      )
      continue
    }
    try {
      const pkg = JSON.parse(readFileSync(path, 'utf8'))
      out.push({ name: pkg.name, version: pkg.version, private: pkg.private === true })
    } catch (err) {
      problems.push(`packages/${entry.name}/package.json is not valid JSON: ${err.message}`)
    }
  }
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

async function main(argv, root) {
  const tagAt = argv.indexOf('--tag')
  const tag = tagAt === -1 ? undefined : argv[tagAt + 1]
  const tagValueAt = tagAt === -1 ? -1 : tagAt + 1
  const unknown = argv.filter((a, i) => a !== '--environment' && a !== '--tag' && i !== tagValueAt)
  if (unknown.length > 0 || (tagAt !== -1 && (tag === undefined || tag.startsWith('--')))) {
    console.error(
      `check-release: unknown or incomplete argument(s): ${unknown.join(', ') || '--tag'}`,
    )
    console.error('usage: node scripts/check-release.mjs [--environment] [--tag vX.Y.Z]')
    return 2
  }

  const problems = []
  const ok = (msg) => console.log(`  ok   ${msg}`)

  const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')
  const listed = parsePublishedPackages(workflow)
  if (listed === null) {
    problems.push(
      'release.yml does not declare `PUBLISHED_PACKAGES` at the workflow level (as a single-quoted, ' +
        'two-space-indented scalar). Every per-package guard in that file refuses to run without it, so ' +
        'its absence disables all of them at once.',
    )
  } else {
    const manifests = readManifests(root, problems)
    const found = comparePackages(listed, manifests)
    problems.push(...found)
    if (found.length === 0 && problems.length === 0) {
      ok(`PUBLISHED_PACKAGES matches the ${listed.length} publishable manifests in packages/`)
    }
  }

  const manifestPaths = [
    'package.json',
    ...(existsSync(join(root, 'packages'))
      ? readdirSync(join(root, 'packages'), { withFileTypes: true })
      : []
    )
      .filter((e) => e.isDirectory())
      .map((e) => `packages/${e.name}/package.json`),
  ]
  for (const { path, hits } of findEscapedManifests(root, manifestPaths)) {
    problems.push(
      `${path} contains the literal escape(s) ${hits.join(', ')} instead of the characters they stand for. ` +
        "Valid JSON, invisible to prettier — and `description` is the text on the package's registry page, " +
        'so the mangling ships. Something re-serialised the manifest with ASCII-only output.',
    )
  }

  const lockstep = checkLockstep(readManifests(root))
  problems.push(...lockstep)
  if (lockstep.length === 0) ok('every publishable package is at one version')

  const changesets = readChangesets(root)
  const csProblems = checkChangesets(changesets, readManifests(root))
  problems.push(...csProblems)
  if (csProblems.length === 0) {
    ok(`${changesets.length} pending changeset(s) name only publishable packages`)
  }

  if (tag !== undefined) {
    const changelogFile = join(root, 'CHANGELOG.md')
    const tagProblems = checkTag(
      tag,
      readManifests(root),
      changesets,
      existsSync(changelogFile) ? readFileSync(changelogFile, 'utf8') : '',
    )
    problems.push(...tagProblems)
    if (tagProblems.length === 0) {
      ok(`${tag} matches every package, no changeset is pending, and the changelog has its notes`)
    }
  }

  if (argv.includes('--environment')) {
    const slug = repoSlugFrom(
      process.env,
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')),
    )
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'check-release' }
    // Optional on a public repository: its environments, protection rules included, are readable
    // unauthenticated, so the token then only raises the rate limit and a maintainer can run this locally
    // with none. A private repository answers 404 to a caller with no read access, which this reports as a
    // missing environment, so the workflow's jobs grant their token `actions: read`.
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`

    /**
     * Retry a throttle or a transient 5xx before giving a verdict.
     *
     * Failing closed is right, but this also runs on EVERY pull request — so without a backoff, one
     * GitHub API blip turns into a red gate on unrelated work, and a gate that goes red for reasons
     * nobody caused is one people learn to re-run without reading. A 404 and a 200 are both answers, so
     * neither is retried; 403, 429 and 5xx are not answers.
     */
    async function probe(url) {
      let last
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const res = await fetch(url, { headers })
          if (res.status === 200 || res.status === 404) return res
          last = res
        } catch (err) {
          last = err
        }
        if (attempt < 4) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)))
      }
      if (last instanceof Error) throw last
      return last
    }

    let status, body, repoExists, policies
    try {
      const res = await probe(`https://api.github.com/repos/${slug}/environments/${ENVIRONMENT}`)
      status = res.status
      if (res.ok) body = await res.json()
      if (res.ok && body?.deployment_branch_policy?.custom_branch_policies === true) {
        // Only a custom policy has a list to read. A failure to read it is left `undefined`, which the
        // evaluation reports as "could not read", never as "fine".
        try {
          const list = await probe(
            `https://api.github.com/repos/${slug}/environments/${ENVIRONMENT}/deployment-branch-policies`,
          )
          if (list.ok) policies = (await list.json()).branch_policies
        } catch {
          /* leave undefined */
        }
      }
      if (status === 404) {
        // A 404 has two causes needing different fixes — missing environment, or a wrong slug. Both fail
        // closed, but sending someone to configure a setting on a page that isn't there wastes the signal.
        try {
          // Only a definite answer counts: a 5xx here says nothing about whether the repository exists.
          const repo = await probe(`https://api.github.com/repos/${slug}`)
          repoExists = repo.status === 200 ? true : repo.status === 404 ? false : undefined
        } catch {
          /* leave unknown; the message degrades to the ambiguous form */
        }
      }
    } catch (err) {
      problems.push(
        `could not reach the GitHub API to verify the \`${ENVIRONMENT}\` environment — refusing to assume ` +
          `it exists. ${err.message}`,
      )
      status = null
    }
    if (status !== null) {
      const envProblems = evaluateEnvironment({ status, body, slug, repoExists, policies })
      problems.push(...envProblems)
      if (envProblems.length === 0) {
        const reviewers = body.protection_rules
          .filter((r) => r.type === 'required_reviewers')
          .flatMap((r) => r.reviewers ?? [])
          .map((r) => r.reviewer?.login ?? r.reviewer?.slug ?? '?')
        ok(
          `${slug} \`${ENVIRONMENT}\` environment: required reviewer(s) ${reviewers.join(', ')}, deployments limited to ${policies.map((p) => `${p.type} ${p.name}`).join(', ')}`,
        )
      }
    }
  }

  if (problems.length > 0) {
    console.error(`\ncheck-release: ${problems.length} problem(s) found\n`)
    for (const f of problems) console.error(`  FAIL ${f}\n`)
    return 1
  }
  console.log('\ncheck-release: release setup looks sound')
  return 0
}

// Run only when invoked directly, so the test suite can import the pure functions above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  process.exit(await main(process.argv.slice(2), root))
}
