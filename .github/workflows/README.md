# CI workflows

What runs on every pull request and every push to `main`, where it runs, and how to change it.

**Status:** `ci.yml` and `pr-text.yml` implemented; `codeql.yml` and `release.yml` written and linted with actionlint;
Living. **Scope:** `.github/workflows/`, the runners it uses, the gates it runs, the pull request text check, the
code-scanning workflow and the release workflow.

## Table of contents

- [What runs](#what-runs)
- [The gates](#the-gates)
- [Where it runs](#where-it-runs)
- [Test parallelism](#test-parallelism)
- [Changing it](#changing-it)
- [The other jobs of ci.yml](#the-other-jobs-of-ciyml)
  - [dependency audit](#dependency-audit)
  - [consumer install](#consumer-install)
  - [platforms](#platforms)
  - [s3 conformance](#s3-conformance)
- [pr-text.yml](#pr-textyml)
- [Required checks](#required-checks)
- [codeql.yml](#codeqlyml)
- [release.yml](#releaseyml)
  - [The pipeline](#the-pipeline)
  - [Jobs, permissions and why](#jobs-permissions-and-why)
  - [The guards](#the-guards)
  - [Cutting a release](#cutting-a-release)
  - [What a maintainer configures](#what-a-maintainer-configures)
  - [Known limits](#known-limits)

## What runs

`ci.yml` has five jobs. `build & test` runs once per Node.js line the library supports (today 22, 24 and
26); `dependency audit (prod, high)`, `consumer install`, `platforms` and `s3 conformance (MinIO)` are described below, and [`pr-text.yml`](#pr-textyml) is a workflow of its own. Each `build & test` run installs pnpm at the exact version `packageManager` pins in `package.json`, into the
job's own temporary folder, then installs dependencies from the lockfile and runs the gates.

```text
Figure — one CI run (expected; the order is the order in ci.yml)

 checkout ─► Node <matrix> ─► pnpm (pinned, per job) ─► pnpm install --frozen-lockfile
   ─► lint ─► lint:arch ─► format:check ─► check:docs ─► check:vectors ─► check:changeset ─► check:release ─► typecheck ─► test ─► test:release ─► build ─► api:surface:check ─► smoke
   ─► check:tarballs ─► check:leaks ─► check:examples
```

## The gates

**`pnpm check` runs the same gates in the same order**, so a green `pnpm check` on your machine means a
green CI run. The list lives in one place, `scripts.check` in `package.json`.

| Gate                | What it does                                                                                                                                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`              | ESLint (every rule is an error); in the core it also bans clocks, randomness, timers, `fetch`, `crypto` and `process` (and `globalThis`, which reaches them)                                                                                                                                                                     |
| `lint:arch`         | dependency-cruiser over every package's `src`: the core imports only files inside the core (no builtin, no npm package, no other folder); no circular dependencies, no orphan modules                                                                                                                                            |
| `format:check`      | Prettier, read-only                                                                                                                                                                                                                                                                                                              |
| `check:docs`        | the doc checks in `scripts/checks/`: every path, link and anchor resolves; every module and scripts folder has a README; `onExposure` is described the agreed way; every list of the gates matches `scripts.check`                                                                                                               |
| `check:vectors`     | an independent Python implementation, written from the algorithm text, recomputes every digest, bucket and arm in the conformance vectors file and checks the invalid ids                                                                                                                                                        |
| `check:changeset`   | on a pull request, a change to what a package ships comes with a changeset note (`.changeset/*.md`); a docs-only change needs none; on a push it skips                                                                                                                                                                           |
| `check:release`     | offline release-setup check (`scripts/check-release.mjs`): the release workflow's package list equals the publishable manifests, no manifest holds a `\uXXXX` escape, the three packages are at one version, no pending changeset names a private or unknown package. The environment and tag checks run in the release workflow |
| `typecheck`         | TypeScript, strict                                                                                                                                                                                                                                                                                                               |
| `test`              | Vitest                                                                                                                                                                                                                                                                                                                           |
| `test:release`      | `node --test tests/scripts/*.test.mjs`: the release scripts, the shape and step order of `release.yml`, release claims that are false, and private pointers in tracked files (the private needles come from the `LEAK_SCAN_EXTRA` secret in CI)                                                                                  |
| `build`             | tsup, both module formats and their type declarations                                                                                                                                                                                                                                                                            |
| `api:surface:check` | the built type declarations equal the committed snapshot of every public signature (`api-surface/surface.json`); an intended change is regenerated with `pnpm api:surface` and committed                                                                                                                                         |
| `smoke`             | loads every built package by its name, under both `import` and `require`                                                                                                                                                                                                                                                         |
| `check:tarballs`    | each package's tarball (`npm pack --dry-run`) holds only `package.json`, `README.md`, `LICENSE`, `NOTICE` and `dist/`, and no src, test, build-info, env or config file                                                                                                                                                          |
| `check:leaks`       | packs every package with `pnpm pack` and reads every packed file: no private key block, AWS access key id, npm, GitHub or Slack token, token written into an `.npmrc` line, or `.env` file (`scripts/checks/leaks.py`)                                                                                                           |
| `check:examples`    | every `ts` example in the public READMEs type-checks as a consumer, under `node16` and `nodenext`, as ESM and as CommonJS, against the built packages                                                                                                                                                                            |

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
- **A new job** runs on `ubuntu-latest` (only `platforms` runs elsewhere), has a `timeout-minutes` and a `permissions` block of its own (`contents: read`
  unless it must write); never a self-hosted runner. `tests/scripts/ci-workflow.test.mjs` reads `ci.yml` and `pr-text.yml`
  and fails on a job without them or with a write scope, and, in every workflow, on an action that is not pinned.
- **Release jobs** run on GitHub-hosted runners only, each with a comment saying why (see [release.yml](#releaseyml)).
- **Every `uses:` is pinned** to a full 40-character commit SHA with a `# vX.Y.Z` comment, in every
  workflow (`tests/scripts/ci-workflow.test.mjs` checks it, and that one action has one commit everywhere). To bump one: resolve the tag read-only (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`,
  following an annotated tag to its commit with `git/tags/<sha>`), pick a release at least two weeks
  old, change SHA and comment together.
- **Lint a workflow change** with [actionlint](https://github.com/rhysd/actionlint) before pushing:
  `actionlint .github/workflows/*.yml` (macOS: `brew install actionlint`). It is a local step, not a
  CI gate: it cannot be installed from npm, and a CI step that downloads a binary would add an
  unpinned-by-us download to the job that guards the supply chain, for files that change a few times
  a year. Revisit if a workflow change ever ships a lint error.

## The other jobs of ci.yml

All run on every pull request and every push, beside `build & test`, each with `contents: read` and nothing else, no
secret, no cache and no stored checkout credential. None is part of `pnpm check`: `dependency audit` needs the network
and its verdict changes with no commit, `consumer install` needs the npm registry, `platforms` needs the other operating
systems and `s3 conformance` needs Docker.

```text
Figure — the jobs of one ci.yml run (expected)

 pull request or push to main
   ├─ build & test (node 22 | 24 | 26)   the gates of `pnpm check`
   ├─ dependency audit (prod, high)      checkout ─► Node (.nvmrc) ─► pnpm ─► install ─► audit-release.mjs --level=high
   ├─ consumer install (node 22 | 24 | 22.0.0)
   │                                     checkout ─► Node ─► pnpm ─► install ─► build ─► [22.0.0] ─► install-check.mjs .
   ├─ platforms (macos | windows)        checkout ─► Node 24 ─► pnpm ─► install ─► build ─► smoke.mjs
   │                                     ─► install-check.mjs . ─► the file adapter's tests
   └─ s3 conformance (MinIO)             checkout ─► Node (.nvmrc) ─► pnpm ─► install ─► build ─► minio-conformance.mjs
```

### dependency audit

Runs `node scripts/audit-release.mjs --level=high`, the audit the release runs, so an advisory published after `main` went
green shows on the next pull request and not for the first time at release time. The script audits production
dependencies with `pnpm audit` and blocks only on a high or critical advisory that reaches one of the three published
packages; an advisory that reaches only an unpublished workspace project is printed as a note. It fails closed: a report
it cannot read, totals that the listed advisories do not account for and an advisory with no path are all failures. It
needs the network (the registry's advisory service) and an install (the script imports `yaml`), and it retries the audit
call three times before it refuses. A red run means a new advisory that reaches a published package: update the dependency
(the release runs the same audit, see [`RELEASING.md`](../../RELEASING.md)); re-running it until it passes proves nothing.

### consumer install

Runs `pnpm -r run build`, then `node scripts/scan/install-check.mjs .` on Node 22, 24 and 22.0.0. The last is the
oldest version the packages' `engines` (`>=22`) admits, where the other legs run the newest of a line. The build tools do
not run on 22.0.0 (`tsup` stops with `ERR_REQUIRE_ESM`), so that leg installs and builds on a current 22, switches Node,
and only then packs, installs and loads. It shows the tarballs install, load and print their help there; it does not run
the test suite on 22.0.0. The script packs each package
with `pnpm pack` (the way `release.yml` packs them, so each `workspace:` range becomes the exact version), installs the
tarballs with npm into a clean temporary folder outside the checkout, loads every `exports` entry under `import` and
`require`, and runs each `bin` with `--help` (it must exit 0 and print something). A range left unrewritten in a packed
manifest makes npm refuse the install. `pnpm smoke` cannot see those faults, because it loads the built packages from inside the workspace where pnpm links
them. The tarball install resolves the AWS SDK fresh from the registry with no lockfile, which is third-party code, so
the install runs with `--ignore-scripts` (no dependency's install script runs), the job holds no secret, and no cache is
read or written. A failure names the package and the entry; the messages are in
[`scripts/scan/README.md`](../../scripts/scan/README.md#errors-and-what-a-user-sees).

### platforms

The built packages on macOS and Windows, on Node 24: `pnpm -r run build`, `scripts/smoke.mjs`,
`scripts/scan/install-check.mjs` and the two test files of the file adapter, which is the part of the library that touches
the file system. The other tests run on Linux only. The steps use `bash` on both systems, and `.gitattributes` checks
every text file out with LF, so a Windows checkout holds the same bytes.

The file adapter's tests then run again on Node 22.12.0, the oldest the test runner supports, because what Windows reports
about a file has changed between Node versions. On Windows the tests that take away a POSIX permission or use `/dev/null` are
skipped by a condition stated in the test file, and so is the one about a flag Windows does not have (`O_NOFOLLOW`). Tests that
make a symbolic link are skipped only where the process may not make one. The test runner prints the count. The file adapter is documented to work on Windows
([its contract](../../packages/openchameleon/src/storage/README.md#the-file-adapter)), so a failure of its other tests there
is a fault in the library, not a reason to skip the test quietly.

| A failure in                | Meaning                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| build, smoke, install check | a published package does not build, load or install on that system                       |
| the file adapter's tests    | the adapter behaves differently there; read the failing test before changing the adapter |

### s3 conformance

Runs `node packages/s3/scripts/minio-conformance.mjs` after the build: the adapter conformance suite and the stale-write
probe against a MinIO in Docker, pinned by digest, then a control with the adapter's write condition removed, which must
fail. The image is pulled with three tries and kept in no cache. What each line means is in
[`packages/s3/scripts/README.md`](../../packages/s3/scripts/README.md).

## pr-text.yml

Scans a pull request's public text: its title, body, head branch name, and the message, author and committer of every
commit in `git log BASE..HEAD`. A squash merge copies the title and description into `main`'s history for good, so a
credential, a local path, a private reference, an email address or a private needle in them is a leak. It runs the same
rules as the by-hand scans (`scripts/scan/pr-text-scan.mjs --env`; the rules, the modes and the errors are in
[`scripts/scan/README.md`](../../scripts/scan/README.md#pr-text-scanmjs)).

```text
Figure — one pr-text run (expected)

 pull request opened | edited | synchronize | reopened
   ▼
 pr-text            contents: read          no write scope, no cache, nothing installed
   checkout (full history, no stored token) ─► Node from .nvmrc
   ─► node scripts/scan/pr-text-scan.mjs --env
        title, body, branch name, BASE_SHA, HEAD_SHA, LEAK_SCAN_EXTRA, REQUIRE_NEEDLES   (all through env:)
        ├─ exit 0  clean
        ├─ exit 1  a hit: the rule and the place are in the log, never the text
        └─ exit 2  a missing input, a git or needle error, or the needles required and absent
```

- **A workflow of its own, with `edited` among the types**: editing a title or a body triggers none of the types `ci.yml`
  runs on, so a leak added by an edit would otherwise pass unseen.
- **No install, no cache**: the script uses Node's built-ins only, so the job has nothing to restore or save.
- **The text reaches the script through `env:`**, never spliced into a `run:` script, so a title cannot inject a command.
- **The private needles** come from the `LEAK_SCAN_EXTRA` repository secret. For a pull request from this repository
  the job sets `REQUIRE_NEEDLES=true`, so a missing secret is exit 2 and not a quiet pass. A fork's pull request and
  dependabot's get no secret, so `REQUIRE_NEEDLES` is false for them and the script runs with the public rules and
  prints that the private names were not checked.
- **A pull request's comments and reviews are not read**: they can be written after the check runs. Run
  `scripts/scan/pr-text-scan.mjs <owner/repo> <number>` by hand to read them.
- **A hit is fixed in the text**: edit the title or body (the check re-runs on `edited`); a commit message or a branch
  name cannot be edited on a pull request, so push the work to a new branch or rewrite the commits before the merge.

## Required checks

The jobs above are checks, but whether one blocks a merge is a repository setting, not something a workflow can say.
[`CONTRIBUTING.md`](../../CONTRIBUTING.md#merging) lists the ones a merge needs today. These report and do not gate until a
maintainer adds them to `main`'s branch protection, by exactly these names:

- `consumer install (node 22.0.0)`
- `platforms (windows-latest)`
- `s3 conformance (MinIO)`
- `platforms (macos-latest)`: think twice before requiring this one. GitHub has few macOS machines, and a job that gets none
  in 15 minutes is cancelled, which would hold up a merge for no fault of the change.

## codeql.yml

Static analysis of the repository's TypeScript and JavaScript with CodeQL, reported as code-scanning alerts on the
repository's **Security** tab. It is separate from `ci.yml` because it needs no Node.js, no pnpm and no install, and because its
one write permission belongs to its own job.

```text
Figure — one CodeQL run (expected)

 push to main ─┐
 pull request ─┼─► analyze (javascript-typescript) ─► init (build-mode: none) ─► analyze ─► alerts on the Security tab
 Monday 04:23 ─┘     contents: read · security-events: write · actions: read
```

- **When it runs:** on every push to `main`, on every pull request, and weekly (Monday, 04:23 UTC), so a query update that
  follows a new advisory is run against an unchanged `main` too.
- **Permissions:** the workflow grants `contents: read` only. The one job, `analyze`, names its own three, because a job's
  permissions replace the workflow's: `contents: read` to read the code, `security-events: write` to upload the findings, and
  `actions: read` to read the workflow runs the results are reported against. No other job exists to hold the write permission.
- **What it analyses:** `javascript-typescript`, from source, with `build-mode: none` (there is no build to run), under the
  default query suite, over everything except the test suites (`tests/` and `packages/*/tests/`, listed under `paths-ignore` in
  the `config` input of the `init` step): they ship nowhere, and their stubs and fixtures are written to look like the inputs the
  queries warn about. The scripts under `scripts/` run in CI and are analysed.
- **Concurrency:** one run per workflow, event and ref; a newer run cancels an older one on a pull request branch and never on
  `main`.
- **Pins:** `actions/checkout` and `github/codeql-action` (`init` and `analyze` at one commit), each pinned to a full commit
  SHA with its version in a comment. Both `codeql-action` steps must move together.
- **Tested:** `tests/scripts/codeql-dependabot.test.mjs` asserts the triggers, that only the `analyze` job holds
  `security-events: write`, the pins, and that `.github/dependabot.yml` never groups a major update with minor and patch ones.
- **First results:** the alerts a run uploads for `main` appear after this workflow is on `main`; a pull request's own run
  reports only on the changed lines.

## api-surface-base.yml

Holds the public type signatures against the pull request's base branch. It runs `node scripts/api-surface.cjs --against
origin/<base>`, which compares two committed files (`api-surface/surface.json` on the branch and on the base), so it needs
no install and no build. It fails when the branch removes, changes or adds an entry that a row of
`api-surface/allowed.json` added in the same change does not excuse. The rules, the file formats and the known limits are in
[`api-surface/README.md`](../../api-surface/README.md).

```text
Figure — one run (expected)

 pull request (opened, synchronize, reopened, edited) ─► checkout (full history) ─► fetch origin/<base>
   ─► node scripts/api-surface.cjs --against origin/<base> ─► pass, or one block per removed/changed/added entry
```

- **Permissions and limits:** `contents: read` only, a 5-minute timeout, GitHub-hosted runner, `persist-credentials: false`.
- **The base name** reaches the script through `env` (`BASE_REF`), never spliced into the shell text.
- **Why its own workflow:** `edited` is among its triggers, so retargeting a pull request at another branch re-runs it;
  `ci.yml` does not run on that event.
- **A base with no snapshot yet** (the branch that first adds `api-surface/`): the script says so and passes, because there
  is nothing to compare with. Once the snapshot is on the base branch, every pull request is compared.
- **The other half** is `pnpm api:surface:check` in `ci.yml`, after the build: the built declarations against the snapshot on
  the branch itself.

## release.yml

Publishes the three packages (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`, one version between them) to
npm, from a pushed `v*.*.*` tag. A manual run is a dry run unless it is told otherwise and is on a tag. **Status:** written,
linted with actionlint and covered by the tests in `tests/scripts/`; the `publish` job can be exercised only by a version tag. The procedure a
maintainer follows, the one-time setup and the troubleshooting table are in [`RELEASING.md`](../../RELEASING.md); the
script-level detail and the error table are in [`scripts/README.md`](../../scripts/README.md#release-scripts).

The packages depend on each other: `@openchameleon/s3` has `openchameleon` as a peer dependency and `@openchameleon/cli`
depends on both. `publish` works the order out from the packed manifests, so `openchameleon` goes first, then
`@openchameleon/s3`, then `@openchameleon/cli`; the order of `PUBLISHED_PACKAGES` in `release.yml` is not the publish order,
and `scripts/check-release.mjs` compares the list as a set.

### The pipeline

```text
Figure — one release (expected; the order and the permissions are those of release.yml)

 a `v*.*.*` tag pushed to the repository  (or a manual run: dryRun defaults to true)
   ▼
 verify             contents: read, actions: read           no id-token, no write scope, no environment
   1  tag is v + every package's version; commit is on main; no changeset pending; CHANGELOG has the section
   2  check-release.mjs --environment ── is `release` protected and does it admit the v*.*.* tag?
   3  pnpm run check              every gate, on the commit being released (no private needles)
   4  audit-release.mjs           advisories that reach a published package block
   5  pnpm run build ─► pnpm pack ×3 ─► verify-tarballs.mjs --require-extra --from   packed bytes and the private needles
   6  SHA256SUMS (its own digest also leaves as a job output) ─► one uploaded artifact
   │ needs verify
   ▼
 publish            contents: read, id-token: write         environment: release (waits for the reviewer)
   │                                                        no checkout, no install, no repository script
   ├─ download the artifact ─► check the sums ─► install npm 11.21.1 (exact)
   ├─ tarball set: exactly PUBLISHED_PACKAGES, one version, none private ─► publish order
   ├─ registry probes: refuse an unbootstrapped name or a version already on npm
   └─ npm publish <tarball> --provenance --access public     (a dry run on a manual run)
   │ a real publish from a tag push
   ▼
 github-release     contents: write                         no environment
   ├─ verify-published.mjs     the registry shows the declared set, each version, each with provenance
   └─ changelog-section.mjs ─► gh release create v<version>   notes from the root CHANGELOG.md
```

### Jobs, permissions and why

`permissions: contents: read` at the top gives every job read access to the repository and nothing else. Every job runs
on `ubuntu-latest` (a comment says why where the reason is not obvious). No job has an npm token and no `.npmrc` is written.

| Job              | Runs when                                                  | Permissions                         | Why those, and no more                                                                                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `verify`         | every run                                                  | `contents: read`, `actions: read`   | it runs every dependency's install scripts and test code, so it holds nothing that could publish or write, and no environment. `actions: read` is read-only: it lets the environment check read the `release` environment's rules with the workflow token even if the repository is made private |
| `publish`        | after `verify`                                             | `contents: read`, `id-token: write` | the OIDC identity for trusted publishing and provenance. It runs no repository or dependency code: no checkout, no install                                                                                                                                                                       |
| `github-release` | after `publish`, on a tag push (a dry run is a manual run) | `contents: write`                   | the Release. It cannot publish: it has no `id-token`. It runs only when `publish` succeeded, so a partly failed publish creates no Release                                                                                                                                                       |

No job reads a repository variable: there is no switch to forget. `tests/scripts/release-workflow.test.mjs` asserts the
triggers, the job graph, each job's permissions, that only `publish` holds the environment, and that no `if:` or step reads
a variable.

One `concurrency` group per ref, never cancelling: a release is never killed in flight, and a second tag or a dry run
dispatched while a release waits for approval cannot evict it (GitHub keeps one pending run per group).

### The guards

Before the irreversible publish, the run refuses when:

| Condition                                                                                                                   | Where            | Why                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| a real run is not on a version tag                                                                                          | `verify`         | a manual run on a branch with `dryRun=false` must publish nothing, and fails before the checkout                               |
| the tagged commit is not on `main`                                                                                          | `verify`         | a tag on a feature branch would publish a tree no review saw                                                                   |
| the tag is not `v` plus every package's version, or the three are not at one version                                        | `verify`         | a mistagged release; the family ships in lockstep                                                                              |
| a changeset note is still pending                                                                                           | `verify`         | the version bump consumes them, so a note left behind means the commit is not the one the bump made                            |
| the CHANGELOG has no non-empty section for the version, or one over the size cap                                            | `verify`         | notes can be fixed now; a published tarball cannot                                                                             |
| the `release` environment is missing, has no reviewer, or does not admit the tag only                                       | `verify`         | a missing environment is created unprotected on first use, and `publish` would run unapproved; checked before `publish` starts |
| any gate in `pnpm check` fails on this commit                                                                               | `verify`         | a green `main` is necessary but not sufficient                                                                                 |
| the publishable manifests are not exactly `PUBLISHED_PACKAGES`                                                              | `verify`         | a short list makes every per-package loop pass having checked nothing; names also catch a rename                               |
| the audit finds an advisory at or above `high` that reaches a published package                                             | `verify`         | an advisory disclosed after the merge makes the unchanged tree vulnerable                                                      |
| a tarball holds a credential, an absolute path, a private pointer or a private needle                                       | `verify`         | a published tarball is immutable outside 72 hours; the scan reads the very files that are uploaded                             |
| the artifact is not exactly the tarballs in `SHA256SUMS`, or not exactly the declared packages at one version, none private | `publish`        | a file changed or went missing between the jobs; the sums file must also match the digest `verify` output                      |
| a publishable name is not on npm                                                                                            | `publish`        | no trusted publisher can be bound to it; bootstrap it first (see [RELEASING.md](../../RELEASING.md#bootstrapping-a-name))      |
| a version is already on npm                                                                                                 | `publish`        | npm would reject it after the packages before it had gone out: a partial release                                               |
| the registry does not show the declared set, each version, each with provenance                                             | `github-release` | a Release must never describe a version a consumer cannot install                                                              |

On every pull request, `check:release` also refuses a manifest that lags the family's version and a pending changeset that
names a private or unknown package. Every registry and API probe fails closed: a timeout or a 5xx stops the run.

### Cutting a release

See [`RELEASING.md`](../../RELEASING.md): bump on a `chore/release-<version>` branch with `pnpm version:packages`, cut the
changelog section, merge, tag the merge commit by SHA, wait for `verify`, approve `release`.

### What a maintainer configures

None of this is in the repository, and until it is done the workflow cannot publish. The exact commands for the `release`
environment, the npm trusted publishers and the repository secret are in
[`RELEASING.md`](../../RELEASING.md#one-time-setup). In short:

1. **Use GitHub-hosted runners.** The workflows already run on them and read no runner variable. npm provenance needs a public
   repository and a GitHub-hosted runner.
2. **Create the `release` environment** with a **required reviewer** and a custom deployment policy that admits the `v*.*.*`
   tag pattern. The "protected branches" option would refuse the tag run.
3. **Branch-protect `main`**: a pull request required, the CI checks required, force-pushes and deletions blocked.
4. **Keep each package name published,** and bind a trusted publisher to it with "Allow npm publish" ticked. A name that was
   never published must be bootstrapped by hand first.
5. **Add the repository secret `LEAK_SCAN_EXTRA`** (required for a release): extra patterns the release must never ship, one
   regular expression per line, the same content as a gitignored `.leak-needles` in the main checkout.

### Known limits

- **A copy without the setup stops at `verify`.** The workflow has no on/off switch, so a fork, or a new repository made
  from this one, fails `verify` on a tag push until the environment exists. Nothing can publish meanwhile. Ordinary pull
  requests and pushes are unaffected: the workflow runs only on a tag or by hand.
- **What a run does is derived, not observed.** It is derived from the workflow, its tests, actionlint and the design it
  follows. The `publish` job, in particular, can be exercised only by a real tag: the environment admits no branch, so a
  change to it is first proven by the next release's own run.
- **The environment check is not run on pull requests.** The environment is part of the setup above, so CI would fail on every
  pull request until it exists. CI runs the offline half (`check:release`); the environment check runs in `verify`.
  `node scripts/check-release.mjs --environment` runs it by hand. The tag check is `node scripts/check-release.mjs --tag
v<version>`.
- **The approval is on a run, not on the tarball.** The reviewer approves a run; the sums on the run's summary page and the
  checks in `publish` tie the approved build to what is published.
- **The trusted-publisher binding cannot be checked from CI.** Only an authenticated maintainer can read it: `npm trust list
<package>` must show `publish, stage publish` before a name's first pipeline release.
- **`pnpm run check` runs on `.nvmrc` (Node 22) only**; the Node 22, 24 and 26 matrix runs on the push to `main`, so check
  `main` is green before you tag.
- **A partly failed publish cannot be re-run.** Packages that landed are immutable and the registry probe refuses the
  version on a re-run; recovery is a patch release of the whole family ([`RELEASING.md`](../../RELEASING.md#troubleshooting)).
- **No Release for a manual publish.** `github-release` runs only after a tag push; after a real manual publish, create the
  Release by hand.
- **The release jobs use `pnpm/action-setup`** in `verify`, while `ci.yml` installs pnpm itself. Kept on purpose: `ci.yml`
  installs pnpm itself to have one step less to pin and trust, and the release job keeps the standard step. The `publish`
  job installs no pnpm at all.
- **`minimumReleaseAge` is 10080 (7 days)**, with `minimumReleaseAgeStrict`, so an install that would need a younger version
  fails. A dependency update must wait until the new versions are a week old, or `pnpm install --frozen-lockfile` fails
  naming them. `verifyDepsBeforeRun: error` is set.
- **The exact npm in `publish` is a reviewed edit,** not a Dependabot bump (RELEASING.md, "Bumping npm"). The artifact
  actions are pinned to the commits of their upstream tags.
- **CI's `test:release` step receives `LEAK_SCAN_EXTRA`**, so code on a same-repository pull-request branch runs with the
  private needles in its environment (fork pull requests do not get the secret). Accepted: the needles are names, not
  credentials, and are printed only as "private needle #N". The release job's own gate run does not receive them.
- **A prerelease version** (`1.0.0-rc.1`) is published under the `next` dist-tag, because npm refuses a prerelease without an
  explicit tag, and its GitHub Release is marked a pre-release; `latest` never moves to it.
- **A first release can be long.** `changelog-section.mjs` fails a section over its size cap before the publish; write the
  notes shorter if it happens.
