# CI workflows

What runs on every pull request and every push to `main`, where it runs, and how to change it.

**Status:** `ci.yml` implemented; `release.yml` written and linted with actionlint, never run. Living. **Scope:**
`.github/workflows/`, the runners it uses, the gates it runs and the release workflow.

## Table of contents

- [What runs](#what-runs)
- [The gates](#the-gates)
- [Where it runs](#where-it-runs)
- [Test parallelism](#test-parallelism)
- [Changing it](#changing-it)
- [release.yml](#releaseyml)
  - [The pipeline](#the-pipeline)
  - [Jobs, permissions and why](#jobs-permissions-and-why)
  - [The guards](#the-guards)
  - [Cutting a release](#cutting-a-release)
  - [What a maintainer configures](#what-a-maintainer-configures)
  - [Known limits](#known-limits)

## What runs

`ci.yml` has one job, `build & test`, once per Node.js line the library supports (today 22, 24 and
26). Each run installs pnpm at the exact version `packageManager` pins in `package.json`, into the
job's own temporary folder, then installs dependencies from the lockfile and runs the gates.

```text
Figure — one CI run (expected; the order is the order in ci.yml)

 checkout ─► Node <matrix> ─► pnpm (pinned, per job) ─► pnpm install --frozen-lockfile
   ─► lint ─► lint:arch ─► format:check ─► check:docs ─► check:vectors ─► check:changeset ─► check:release ─► typecheck ─► test ─► test:release ─► build ─► smoke
   ─► check:tarballs ─► check:leaks ─► check:examples
```

## The gates

**`pnpm check` runs the same gates in the same order**, so a green `pnpm check` on your machine means a
green CI run. The list lives in one place, `scripts.check` in `package.json`.

| Gate              | What it does                                                                                                                                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`            | ESLint (every rule is an error); in the core it also bans clocks, randomness, timers, `fetch`, `crypto` and `process` (and `globalThis`, which reaches them)                                                                                                                      |
| `lint:arch`       | dependency-cruiser over every package's `src`: the core imports only files inside the core (no builtin, no npm package, no other folder); no circular dependencies, no orphan modules                                                                                             |
| `format:check`    | Prettier, read-only                                                                                                                                                                                                                                                               |
| `check:docs`      | the doc checks in `scripts/checks/`: every path, link and anchor resolves; every module and scripts folder has a README; `onExposure` is described the agreed way; every list of the gates matches `scripts.check`                                                                |
| `check:vectors`   | an independent Python implementation, written from the algorithm text, recomputes every digest, bucket and arm in the conformance vectors file and checks the invalid ids                                                                                                         |
| `check:changeset` | on a pull request, a change to what a package ships comes with a changeset note (`.changeset/*.md`); a docs-only change needs none; on a push it skips                                                                                                                            |
| `check:release`   | offline release-setup check (`scripts/check-release.mjs`): the release workflow's package list equals the publishable manifests, no manifest holds a `\uXXXX` escape, no pending changeset names a private or unknown package. The environment check runs in the release workflow |
| `typecheck`       | TypeScript, strict                                                                                                                                                                                                                                                                |
| `test`            | Vitest                                                                                                                                                                                                                                                                            |
| `test:release`    | `node --test tests/scripts/*.test.mjs`: the release scripts, the provenance shim, the shape and step order of `release.yml`, release claims that are false, and private pointers in tracked files (the private needles come from the `LEAK_SCAN_EXTRA` secret in CI)              |
| `build`           | tsup, both module formats and their type declarations                                                                                                                                                                                                                             |
| `smoke`           | loads every built package by its name, under both `import` and `require`                                                                                                                                                                                                          |
| `check:tarballs`  | each package's tarball (`npm pack --dry-run`) holds only `package.json`, `README.md`, `LICENSE`, `NOTICE` and `dist/`, and no src, test, build-info, env or config file                                                                                                           |
| `check:leaks`     | packs every package with `pnpm pack` and reads every packed file: no private key block, AWS access key id, npm, GitHub or Slack token, token written into an `.npmrc` line, or `.env` file (`scripts/checks/leaks.py`)                                                            |
| `check:examples`  | every `ts` example in the public READMEs type-checks as a consumer, under `node16` and `nodenext`, as ESM and as CommonJS, against the built packages                                                                                                                             |

The checkout fetches full history so `check:changeset` can compare a pull request with its base branch.

The git hooks run these gates too; see [`.husky/README.md`](../../.husky/README.md).

## Where it runs

**Every job runs on a GitHub-hosted runner, pinned, with no switch to a self-hosted one.** Actions is free on public
repositories, so a self-hosted runner would buy nothing, and it would be unsafe: a public repository runs code from any
fork's pull request on whatever runner a job selects, which on a self-hosted runner is a maintainer's machine. So no
job reads a repository variable to pick its runner:

```yaml
runs-on: ubuntu-latest
timeout-minutes: 20
```

## Test parallelism

A machine that must cap test parallelism can set `VITEST_MAX_FORKS`, the variable Vitest 2 read.
Vitest 5 reads only `VITEST_MAX_WORKERS`, so `vitest.config.ts` maps `VITEST_MAX_FORKS` onto
`maxWorkers`; `VITEST_MAX_WORKERS` still wins when set. If tests run with no limit where one is wanted, check
that mapping first.

## Changing it

- **A new gate** goes into `scripts.check` in `package.json` and into `ci.yml` in the same change, so
  `pnpm check` and CI never drift apart.
- **A new job** runs on `ubuntu-latest` and has a `timeout-minutes`; never a self-hosted runner.
- **Release jobs** run on GitHub-hosted runners only, each with a comment saying why (see [release.yml](#releaseyml)).
- **Every `uses:` is pinned** to a full 40-character commit SHA with a `# vX.Y.Z` comment, in both
  workflows. To bump one: resolve the tag read-only (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`,
  following an annotated tag to its commit with `git/tags/<sha>`), pick a release at least two weeks
  old, change SHA and comment together.
- **Lint a workflow change** with [actionlint](https://github.com/rhysd/actionlint) before pushing:
  `actionlint .github/workflows/*.yml` (macOS: `brew install actionlint`). It is a local step, not a
  CI gate: it cannot be installed from npm, and a CI step that downloads a binary would add an
  unpinned-by-us download to the job that guards the supply chain, for files that change a few times
  a year. Revisit if a workflow change ever ships a lint error.

## release.yml

Publishes the three packages (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`, one version
between them) to npm. **Switched off until the repository variable `RELEASE_ENABLED` is `true`**; a maintainer sets it
when releases are enabled. **Status:** written, linted with actionlint and covered by the tests in
`tests/scripts/`; **it has never run.** The script-level detail, how the workflow's checks overlap with the ones in
`scripts/checks/`, and the error table are in [`scripts/README.md`](../../scripts/README.md#release-scripts).

The packages depend on each other: `@openchameleon/s3` has `openchameleon` as a peer dependency and
`@openchameleon/cli` depends on both. `changeset publish` publishes in dependency levels, so
`openchameleon` goes first, then `@openchameleon/s3`, then `@openchameleon/cli`, and a failure at one
level leaves the levels before it published. The order of `PUBLISHED_PACKAGES` in `release.yml` is
not the publish order; `scripts/check-release.mjs` compares the list as a set.

### The pipeline

```text
Figure — one release (expected; the order and the permissions are those of release.yml)

 push to main (any push: a merged feature, a merged Version Packages PR)
   │  every job below runs only when the repository variable RELEASE_ENABLED is 'true', in any letter case
   │  (GitHub compares strings ignoring case); unset or any other value: all three are skipped
   ▼
 prepare            contents: write, pull-requests: write, actions: read    no environment, never cancelled
   1  registry probe on the PRISTINE tree: is any package@version missing from npm?  ──► should_publish
   2  changesets/action ── changesets pending? opens or updates the "Version Packages" PR (bump + CHANGELOG)
   3  check-release.mjs --environment ── is the `release` environment really protected?
   │ should_publish = true  (a Version Packages PR was merged: its versions are not on npm yet)
   ▼
 publish            contents: read, id-token: write, actions: read          environment: release
   │                                                                         (waits for the environment's required reviewer)
   ├─ checkout (full history) ─► pnpm ─► Node (.nvmrc) ─► pnpm install --frozen-lockfile
   ├─ pnpm run check              every gate, on the commit being published
   ├─ check-release.mjs --environment      again, from inside the gated job
   ├─ pre-flight                  no changeset left, names on npm, no private package, notes exist, work to do
   ├─ audit-release.mjs           advisories that reach a published package block
   ├─ verify-tarballs.mjs         packed bytes: credentials, home paths, private pointers, private needles
   ├─ provenance/ put first on PATH
   ├─ changesets/action           pnpm run release = build + changeset publish  (tokenless, --provenance)
   └─ verify-published.mjs        the registry shows what pre-flight predicted, each with provenance
   │ published == true (also after a partial failure)
   ▼
 github-release     contents: write                                         no environment
   └─ per published package: git tag <name>@<version>, GitHub Release with the CHANGELOG section
```

### Jobs, permissions and why

`permissions: {}` at the top gives every job nothing unless it asks. Every job runs on `ubuntu-latest`
(a comment says why where the reason is not obvious). No job has an npm token and
no `.npmrc` is written.

| Job              | Runs when                                               | Permissions                                                | Why those, and no more                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare`        | every push to `main`, while `RELEASE_ENABLED` is `true` | `contents: write`, `pull-requests: write`, `actions: read` | pushes the `changeset-release/main` branch and opens or updates the pull request; publishes nothing. `actions: read` lets the environment check read the `release` environment's rules while the repository is private                                                           |
| `publish`        | `prepare` found a version not on npm                    | `contents: read`, `id-token: write`, `actions: read`       | the OIDC identity for trusted publishing and provenance, and the checkout. **No write scope**: `changesets/action` puts the workflow token in the publish script's environment, so a write scope would reach every build tool and dependency script that runs during the publish |
| `github-release` | `publish` reported something published                  | `contents: write`                                          | tags and Releases. It cannot publish: it has no `id-token`. It runs even after a partly failed publish (`!cancelled()`), because the packages that did land need their tag and Release                                                                                           |

Every job carries `vars.RELEASE_ENABLED == 'true'` in its own `if:`, not only `prepare`: `github-release` uses
`!cancelled()`, which would otherwise let it run after a skipped predecessor. The comparison is with the string
`'true'`, and GitHub compares strings ignoring case, so `TRUE` or `True` turns it on too; an unset variable or any
other value means off. `tests/scripts/release-workflow.test.mjs` asserts the condition on every job; it cannot see
the variable's value.

The jobs use different `concurrency` groups, none cancelling: a release is never killed in flight, and a
release waiting for approval must not hold back `prepare` (GitHub keeps one pending run per group).

### The guards

The whole workflow is off until the repository variable `RELEASE_ENABLED` is `'true'` (the last item of
[what a maintainer configures](#what-a-maintainer-configures)). Before the irreversible publish, `publish` refuses when:

| Condition                                                                             | Why                                                                                                                             |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| any gate in `pnpm check` fails on this commit                                         | the Version Packages pull request is opened with the workflow token, so GitHub holds its CI: nothing else ran on it             |
| the publishable manifests are not exactly `PUBLISHED_PACKAGES`                        | a short list makes every per-package loop pass having checked nothing; names also catch a rename                                |
| a publishable name is not on npm                                                      | no trusted publisher can be bound to it; bootstrap it first (see [what a maintainer configures](#what-a-maintainer-configures)) |
| every expected version is already on npm                                              | `changeset publish` skips those and exits 0: a release that published nothing                                                   |
| a listed package is private                                                           | `changeset publish` drops private packages without a log line                                                                   |
| a package has no CHANGELOG section for its version                                    | notes can be fixed now; a published tarball cannot                                                                              |
| the commit still carries a changeset                                                  | the action would take its version path instead of publishing                                                                    |
| the `release` environment is missing, has no reviewer, or allows unprotected branches | a missing environment is created unprotected on first use, and the job would publish unapproved                                 |
| the audit finds an advisory at or above `high` that reaches a published package       | an advisory disclosed after the merge makes the unchanged tree vulnerable                                                       |
| a tarball holds a credential, an absolute path, a private pointer or a private needle | a published tarball is immutable outside 72 hours                                                                               |

On every pull request, `check:release` also refuses a pending changeset that names a private or unknown
package. Every registry and API probe fails closed: a timeout or a 5xx stops the run.

### Cutting a release

1. Merge pull requests with their changeset notes (`pnpm changeset`; see [`.changeset/README.md`](../../.changeset/README.md)).
2. `prepare` opens or updates the **Version Packages** pull request on its own. GitHub holds its CI until
   you approve the runs (a pull request opened with the workflow token); approve them, and read them.
3. Check `main` is green (the Node 22, 24 and 26 matrix runs there; `publish` builds on `.nvmrc` only).
4. Merge the Version Packages pull request. `prepare` runs on that push, finds versions not on npm, and starts `publish`.
5. Approve `publish` in the `release` environment. It publishes, verifies on the registry, and
   `github-release` cuts the tags and Releases.

### What a maintainer configures

None of this is in the repository. Until it is done the workflow cannot publish, and it does not run at all: every job is
skipped until the repository variable `RELEASE_ENABLED` is `true` (the last item), so `main` stays green meanwhile. Ordinary
pull requests are unaffected, because the workflow runs only on pushes to `main`.

1. **Use GitHub-hosted runners.** The workflows already run on them and read no runner variable, so there is nothing to
   unset. npm provenance needs a public repository and a GitHub-hosted runner.
2. **Create the `release` environment** (Settings, Environments) with a **required reviewer**, deployments limited to
   **protected branches** (in practice `main` only), and "Prevent self-review" set to match who reviews and who merges the
   Version Packages pull request: with one person doing both, leave it off.
3. **Branch-protect `main`**: a pull request required, the CI checks required, force-pushes and deletions blocked,
   administrators included. The environment's "protected branches" rule means nothing without it.
4. **Let GitHub Actions create pull requests** (Settings, Actions, General, Workflow permissions, "Allow GitHub Actions to
   create and approve pull requests"). Without it `prepare` cannot open the Version Packages pull request.
5. **Publish each new package name once by hand**, from an authenticated account that owns the `openchameleon` npm
   organization. A trusted publisher cannot be bound to a name that has never been published, and the pre-flight refuses an
   unbootstrapped name. Use pnpm, not npm, because npm would ship `workspace:^` unrewritten:
   `pnpm publish --access public --tag rc` from each package folder. A package's first version takes `latest` whatever
   `--tag` says, and it carries no provenance; ship the first real version through the pipeline soon after.
6. **Bind a trusted publisher for each of the three names**, with "Allow npm publish" ticked (it is off by default, and
   without it the tokenless publish is refused):
   `npm trust github <package> --file release.yml --repo openchameleon/openchameleon --env release --allow-publish`.
   Set each package to require two-factor authentication and disallow tokens. Only an authenticated maintainer can read a
   binding back, so check it by eye, per name: `npm trust list <package>` must show `publish, stage publish` before that
   name's first pipeline release.
7. **Add the repository secret `LEAK_SCAN_EXTRA`** (required for a release): extra patterns the release must never
   ship (private names), one regular expression per line, the same content as a gitignored `.leak-needles` in the main
   checkout. The release's tarball scan always runs with `--require-extra` and stops when no pattern is supplied, so
   without the secret every release fails at that step; CI and the tracked-file scan check only the public rules when
   it is absent.
8. **Set the repository variable `RELEASE_ENABLED` to `true`, after every step above.** Until then the release workflow is
   skipped on every push. Any value but `true` keeps it off; the letter case does not matter, because GitHub compares
   strings ignoring case.

### Known limits

- **The workflow does not run until `RELEASE_ENABLED` is set.** Without the variable every job is skipped,
  so the "red `prepare` on every push until the environment exists" state cannot occur; it would appear
  only after the variable is set before items 2 and 4 of the setup are done.
- **It has never run.** Everything here is derived from the template, its tests and actionlint, not from a
  real release. How the pipeline behaves on the first Version Packages pull request is unproven.
- **The environment check is not run on pull requests.** The template runs `--environment` in CI on every
  pull request; the environment is part of the setup above, so CI would fail on every pull request until it
  exists. CI runs the offline half (`check:release`); the environment
  check runs in `prepare` and in `publish`. `node scripts/check-release.mjs --environment` runs it by hand.
- **`actions: read` is inferred.** The environments endpoint is readable without a token on a public
  repository; for a private one GitHub's documentation asks for `actions: read` on an app token. Both jobs
  that call it grant that scope. It was not run.
- **The approval is on a run, not on the tarball.** The reviewer approves a run; staged publishing
  (`changeset pack`, then `changeset publish --from-pack-dir`) is not used yet. Owed work in the template too.
- **The trusted-publisher binding cannot be checked from CI** (item 6 of [what a maintainer configures](#what-a-maintainer-configures)).
- **The Version Packages pull request's CI is held** until a maintainer approves the runs; the `publish` job's
  `pnpm run check` is the backstop. Whether `pnpm install --frozen-lockfile` and the changeset check pass on
  that branch is derived from the scripts, not seen.
- **`pnpm run check` runs on `.nvmrc` (Node 22) only**; the Node 22, 24 and 26 matrix runs on the push to `main`.
- **Pre-release versions** (`0.2.0-beta.1`): the Release step marks a hyphenated version a pre-release on
  GitHub; which npm dist-tag Changesets publishes it under here is not checked. The earlier workflow refused
  them outright.
- **Dependabot updates the action and the CLI separately** (two groups). `changesets/action` v2 pairs with
  `@changesets/cli` 3; a test reads the installed CLI and fails if the pair breaks.
- **A first release that lands on 0.0.1 would skip the core.** `openchameleon@0.0.1` already exists on npm,
  so if the first Version Packages pull request bumps the fixed group only to 0.0.1, the pre-flight finds the
  core already published and the release publishes the other two, not the core. Bump to a version npm does
  not hold.
- **CI's `test:release` step receives `LEAK_SCAN_EXTRA`**, so code on a same-repository pull-request branch
  runs with the private needles in its environment (fork pull requests do not get the secret). Accepted: the
  needles are names, not credentials, and are printed only as "private needle #N". The release job's own gate
  run does not receive them.
- **The release jobs use `pnpm/action-setup`**, as the template does, while `ci.yml` installs pnpm itself.
  Kept on purpose: `ci.yml` installs pnpm itself to have one step less to pin and trust, and the release jobs keep
  the template's step.
- **`minimumReleaseAge` is 10080 (7 days), as the template says**, with `minimumReleaseAgeStrict`, so an install
  that would need a younger version fails. A dependency update must wait until the new versions are a week old,
  or `pnpm install --frozen-lockfile` fails naming them. `verifyDepsBeforeRun: error` is set, as the template says.
- **A first release can be long.** `release-notes.mjs` fails a section over GitHub's 125,000-character body cap
  before the publish; write that one by hand if it happens.
