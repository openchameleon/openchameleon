# Releasing OpenChameleon

How a new version of the three packages, `openchameleon`, `@openchameleon/s3` and `@openchameleon/cli`, reaches npm: a
maintainer pushes a version tag, and an automated, tokenless, human-gated workflow publishes it. You never run `npm
publish` by hand, except to create a new package name or as break-glass.

**Status:** implemented; living. What a run does is derived from the workflow, its tests and actionlint. The `publish` job
can be exercised only by a version tag, because the `release` environment admits no branch, so a change to it is first
proven by the next release's own run. **Scope:** the release
procedure, the pipeline's guards and the one-time setup. The workflow is
[`.github/workflows/release.yml`](.github/workflows/release.yml); the script-level detail is in
[`scripts/README.md`](scripts/README.md#release-scripts) and the workflow-level detail in
[`.github/workflows/README.md`](.github/workflows/README.md#releaseyml).

The three packages release **in lockstep**: one version number, one tag, everything published together (a `fixed` group in
[`.changeset/config.json`](.changeset/config.json)). `@openchameleon/s3` has `openchameleon` as a peer dependency and
`@openchameleon/cli` depends on both, so the publish job works the publish order out from the packed manifests:
`openchameleon`, then `@openchameleon/s3`, then `@openchameleon/cli`. The workflow names its packages in one place,
`PUBLISHED_PACKAGES`, and `pnpm check:release` fails when that list and the workspace disagree.

## Table of contents

- [TL;DR: cutting a release](#tldr-cutting-a-release)
- [Security checklist before the tag](#security-checklist-before-the-tag)
- [The version bump](#the-version-bump)
- [What the automation does](#what-the-automation-does)
- [A manual run](#a-manual-run)
- [Why tokenless](#why-tokenless)
- [One-time setup](#one-time-setup)
- [Bootstrapping a name](#bootstrapping-a-name)
- [Manual or break-glass release](#manual-or-break-glass-release)
- [Troubleshooting](#troubleshooting)

## TL;DR: cutting a release

`main` is protected and squash-merged, so the version bump reaches it through a pull request like any other change, and
the tag goes on the commit that pull request makes on `main`.

1. **Land every change on `main`** with the gate green, a [changeset](#the-version-bump) when it changes what a package
   ships, and its entry under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md).
2. **On a `chore/release-<version>` branch, bump every version with one command:** `pnpm version:packages`. It runs
   `changeset version`, which moves the three `packages/*/package.json` together and deletes the changesets it consumed,
   then refreshes the lockfile. Run `pnpm install` before running `pnpm check` on that branch: the new versions change the workspace, and
   pnpm refuses to run a script until the install matches.
3. **Cut the changelog section.** Rename `## [Unreleased]` to `## [<version>] — <YYYY-MM-DD>`, the version the manifests
   now carry, and open a new, empty `## [Unreleased]` above it. The release notes are that section:
   `scripts/changelog-section.mjs` quotes it, and the workflow refuses a tag whose version has no section or an empty one,
   before anything is published. Update every place the documents state the version, and the roadmap rows that say "in the
   next release". That includes the status lines of [`README.md`](README.md) and [`guide/README.md`](guide/README.md):
   the release number, and the link to the pages at its tag (`tree/v<version>`), which works once step 5 has pushed the
   tag. Empty `api-surface/allowed.json` to `[]` in the same change: a row the release base already has excuses
   nothing, so the next change adds its own rows.
4. **Open the pull request, wait for green, and squash-merge it.**
5. **Tag the merge commit by SHA and push the tag**, once its CI run on `main` is green. A SHA, so that a pull request
   which lands after it cannot take the tag instead: `gh pr view <number> --json mergeCommit -q .mergeCommit.oid` prints
   it, then `git fetch origin && git tag v<version> <sha> && git push origin v<version>`. Pull `main` and run `pnpm install` first in the
   checkout you push from: the pre-push hook runs the whole gate there, and pnpm refuses to run on an install from before the version bump.
6. **Wait for `verify`, then approve `release`.** The first job checks the tag against the tree, re-runs the gate and the
   audit, packs the three tarballs and leak-scans them. It needs no approval. The `publish` job then waits on the `release`
   environment: open the run, choose _Review deployments_, and approve `release`. What you approve is a build that has
   already passed.
7. `publish` checks the tarballs against their checksums, probes the registry, and publishes the three packages from those
   tarballs, tokenlessly, with a signed provenance attestation. A third job then reads the registry, and creates the GitHub
   Release with that changelog section as its notes.

```text
Figure — a release (expected; the order and the permissions are those of release.yml)

 maintainer                         GitHub Actions
 ──────────                         ──────────────────────────────────────────────────────────────────
 pnpm version:packages
 cut CHANGELOG [Unreleased] ─► PR ─► CI green ─► squash-merge to main
 git tag v<version> <sha> ─► git push origin v<version>
                                     │
                                     ▼
                                    verify          contents: read, actions: read; no id-token, no write, no environment
                                     │   tag vs tree, commit on main, environment check, whole gate, audit,
                                     │   pack ×3, leak scan of the tarballs, SHA256SUMS, upload
 approve `release` ◄─────────────────┤
                                     ▼
                                    publish         id-token: write, contents: read; environment: release
                                     │   download, sums, exact npm, tarball set, registry probes,
                                     │   npm publish <tarball> --provenance  (×3, dependency order)
                                     ▼
                                    github-release  contents: write; only after a real publish from a tag push
                                         registry check (set, version, provenance), notes from CHANGELOG,
                                         gh release create v<version>
```

Nothing reaches npm before the approval. Everything in `verify` has passed before you are asked; after it, `publish`
checks the tarballs' sums and set and probes the registry, and any of those can still refuse the run. The publish step is
the one that cannot be taken back.

## Security checklist before the tag

Walk this list on the commit the tag will go on, before step 5 above. Each line is a thing to look at, not a gate that
runs for you.

- [ ] **Dependency audit clean.** `node scripts/audit-release.mjs --level=high` (the release job runs it again and refuses
      what it refuses).
- [ ] **Code scanning clean on `main`.** Read the default branch's code-scanning alerts: a pull request's check shows only
      the lines it changed.
- [ ] **`main` is green** for the commit being tagged, on all three Node versions CI runs; `verify` builds on the one in
      `.nvmrc` only.
- [ ] **The leak scans are clean:** the tracked files (`pnpm test:release`) and the packed files (`pnpm check:leaks`; the
      release job also scans them with the private needles from the `LEAK_SCAN_EXTRA` secret).
- [ ] **No new `api-surface/allowed.json` row is unexplained.** Every row the release adds names the change and why it
      was agreed.
- [ ] **The workflows' permissions are unchanged,** or each change was reviewed: compare the `permissions:` blocks of
      `.github/workflows/release.yml` and the others with the previous tag.
- [ ] **The `release` environment still requires a reviewer and admits only the version tag** (repository settings,
      Environments). `node scripts/check-release.mjs --environment` reads both.
- [ ] **Each package's Trusted Publisher is bound with "Allow npm publish" ticked:** `npm trust list <name>` must show
      `publish, stage publish`. Nothing in CI can read it.
- [ ] **No package name is new.** A name that was never published must be [bootstrapped](#bootstrapping-a-name) first.
- [ ] **Version tags can be created only by the maintainer.** Add a tag ruleset (Settings, Rules, Rulesets, target
      tags, pattern `v*`) that restricts creation of `v*` tags, and blocks their deletion and update, to the maintainer.
      The workflow's "tagged commit is on `main`" check runs from the tagged commit's own copy of `release.yml`, so a tag on
      a branch whose workflow file was edited could skip it. The required reviewer on `release` is the gate that remains
      then, so read the commit the `verify` summary shows before approving.
- [ ] **`LEAK_SCAN_EXTRA` is readable by write access.** As a repository secret it is available to a workflow that someone
      with write access dispatches on any branch, so the private names it holds are as private as the list of people who
      can push branches. Keep that list short, and do not put a credential in it: it holds names, never secrets.

## The version bump

`pnpm version:packages` is the whole bump:

```text
changeset version             # the three manifests move together
pnpm install --lockfile-only  # the lockfile follows the manifests
```

**Changesets is used here as a version bumper and nothing else**, and two of its defaults are deliberately off. The
reasoning is in [`.changeset/README.md`](.changeset/README.md); the short version:

- **It generates no changelogs** (`"changelog": false`). The project keeps one curated root `CHANGELOG.md`, and
  `scripts/changelog-section.mjs` quotes one version's section into the GitHub Release, so the two cannot drift. **So write
  the user-facing entry under `[Unreleased]` yourself, in the same change as the code.** A changeset carries the bump
  _type_, not the prose.
- **`changeset publish` is not used.** Publishing is in `release.yml`, which is tokenless, provenance-signed, human-gated
  and carries probes that refuse an unbootstrapped name or a version already on the registry.

Adding a changeset:

```text
pnpm changeset
```

Below 1.0, a breaking change is a **minor** bump. Choose the bump for the family: the three packages move together, so any
package you pick bumps all three; the bump type of the notes waiting in `.changeset/` decides the new version.

`pnpm check:release` fails a pull request in which the three manifests are not at one version, and the release refuses a
tag that any manifest disagrees with.

## What the automation does

A pushed `v*.*.*` tag starts a workflow of three jobs, in this order:

```text
  verify ───────────────────▶ publish ───────────────────▶ github-release
  contents: read              environment: release         contents: write
  no id-token, no approval    id-token: write              (a tag push, after a real publish)
  runs every dependency's     waits for the reviewer;      checks the registry, then creates
  code: install, gate,        runs NO repository or        the Release from the changelog
  pack, leak scan,            dependency code: downloads,
  uploads the tarballs        checks, publishes the
  and SHA256SUMS              tarballs
```

`verify` does the following, in order (a run started by hand skips the steps that key on a tag; see
[A manual run](#a-manual-run)). It holds no publish identity, so a dependency that runs in it cannot publish; it can change
the tarballs it uploads, which is why the leak scan reads those very files and why the reviewer approves after `verify`.

- **Refuses a real publish that does not start from a version tag**, first, before the checkout.
- **Refuses a tagged commit that is not on `main`.** A tag on a feature branch, or on a commit a squash merge dropped, would
  publish a tree no review saw. The run's summary page then shows the tag, the commit and that it is on `main`, so the
  reviewer sees them before approving.
- **Checks the tag against the tree** (`scripts/check-release.mjs --tag`): the tag is `v` plus the version of every
  package, the three are at one version, no changeset note is pending (the version bump consumed them), and the changelog
  has a non-empty section for the version.
- **Verifies the `release` environment** (`scripts/check-release.mjs --environment`): it exists, has a required reviewer and
  a custom deployment policy that admits the `v*.*.*` tag and no pattern that matches every ref. It is checked in `verify`
  because `publish` runs no repository script, and because a missing environment is auto-created without protection, so the
  check has to stop the run before `publish` starts.
- **Re-runs the whole gate** (`pnpm run check`: lint, architecture and document checks, type check, tests, release-script
  tests, build, smoke, tarball and leak checks, the examples) against the exact commit being published. It does not repeat
  CI's Node 22, 24 and 26 matrix: it builds on `.nvmrc`. The private needles are not passed to it.
- **Audits what ships** (`scripts/audit-release.mjs --level=high`): an advisory at or above `high` that reaches a published
  package blocks. It is repeated here because it is the one gate whose verdict changes with no commit at all.
- **Builds, then packs the three tarballs** with `pnpm pack` (which writes the exact versions of the family into the packed
  `package.json`; the build is its own step, so the tarballs never depend on the gate's leftovers), **leak-scans those files** (`scripts/verify-tarballs.mjs --require-extra --from <dir>`, which
  fails on a missing or extra tarball and on the missing `LEAK_SCAN_EXTRA` secret), writes a `SHA256SUMS` over them and
  uploads them as one artifact with a short retention (7 days: it only has to outlive the approval; if it has expired,
  re-run the workflow, which re-verifies). It lists each tarball's name and sum on the run's summary page, so the reviewer
  can read what `publish` will upload.

`publish` then runs, after the approval. It checks out nothing and installs no dependency, so no code from the repository's
dependency tree runs in the one job that can mint the publish token:

- **Checks the tarballs against `SHA256SUMS`**, first: the sums file must match the digest `verify` handed over as a job output (the
  file travels inside the artifact it protects, so a replaced artifact cannot carry a matching one), every tarball must match
  its sum, and the directory may hold nothing the sums do not list.
- **Installs one exact npm** (`npm@11.21.1`; Trusted Publishing needs 11.5.1 or newer). It is exact, not a floor, because
  this job holds the publish identity and the npm that runs in it is code with that identity; see [Bumping npm](#bumping-npm).
- **Checks the tarball set**: exactly the packages `PUBLISHED_PACKAGES` names, one each, none private, all at one version
  (the tag's, on a tag ref), and works out the publish order from the packed manifests.
- **Refuses a name the registry does not have, and a version it already does.** Both produce a _partial_ release of a family
  that ships in lockstep. A brand-new name has no Trusted Publisher, and this pipeline is tokenless, so publishing would put
  the packages before it on the registry, immutably, and then fail on it. A version already on the registry is rejected on
  the publish, after the packages before it have gone out. Two read-only `npm view` probes catch both before anything
  irreversible happens, and they fail closed: only a clean 404 reads as "not there".
- **Publishes tokenlessly with provenance**: `npm publish <tarball> --provenance --access public` for each tarball, in
  dependency order. `--provenance` is on the command line, so a failed attestation fails the publish instead of publishing
  the tarball unsigned.

`github-release` then runs, only after a real publish from a tag push. It holds the file's one `contents: write`:

- **Reads the registry** (`scripts/verify-published.mjs`): the set published equals `PUBLISHED_PACKAGES`, every version
  resolves, and every one carries a provenance attestation.
- **Creates one GitHub Release** for the `v<version>` tag, with the changelog section as its notes
  (`scripts/changelog-section.mjs`, which fails on a missing, empty or oversize section). A hyphenated version is marked a
  pre-release on GitHub and is published under the `next` dist-tag, so `latest` never moves to it (npm refuses to
  publish a prerelease without `--tag`). There is one tag and one Release for the family, not one per package.

**The ordering is the design, not an accident.** Everything before the publish is recoverable; the publish is not, because
an npm tarball is immutable outside a 72-hour unpublish window. So every check that can still be _fixed_ runs before the one
step that cannot be undone, and the Release, which announces a version, runs only after the registry shows it.
[`tests/scripts/release-workflow.test.mjs`](tests/scripts/release-workflow.test.mjs) asserts the job graph, the permissions
of each job, that only `publish` holds the environment, and this order.

The workflow's `concurrency` group includes the ref and never cancels: cancelling a build is free, but cancelling a release
part-way leaves npm holding part of the family. Every `uses:` is pinned to a full commit SHA; Dependabot bumps the SHA and
the version comment together, monthly.

### Bumping npm

Dependabot does not see the npm version (it is in a shell command, not a manifest), so a bump is a deliberate pull request:
read the npm the last release published with (`npm view openchameleon@<version> _npmVersion`), pick the newer one from
`npm view npm versions`, read its changelog, and edit the one line `npm install -g npm@<version>` in the `publish` job of
`release.yml`. Keep it at or above 11.5.1. The release-workflow test fails on a range, a tag, or a version below that.

## A manual run

_Actions, Release, Run workflow_ starts the same jobs by hand, on the ref you pick, with one input, `dryRun`, which defaults
to `true`. `verify` runs without approval; `publish` waits for the same approval as a tag push.

- **A dry run** (the default) runs `verify` (the gate, the pack and the tarball leak scan), then `publish` checks the
  tarballs and ends with `npm publish <tarball> --provenance --access public --dry-run` for each, which uploads nothing and
  mints no attestation. npm refuses a dry run of a version already on the registry, so the step skips each such package and
  says so. It skips the registry probes and creates no GitHub Release. The `release` environment admits only version tags,
  so a dry run reaches `publish` on a tag; on a branch `verify` runs in full and the environment then refuses `publish`.
- **A dry run cannot come before the workflow is merged:** a dispatch runs the workflow file at its ref, and a tag carries
  the file it was made with. Nor can a dry run on a release's tag come before that release's own run, because pushing the
  tag starts the real run. So a change to `publish` is first exercised by the next release's real run.
- **`dryRun: false` publishes for real, and only from a version tag.** Dispatched on a branch, or on any ref that is not a
  version tag, it fails in the first step of `verify`, before the checkout, so nothing is installed, packed or published and
  no approval is asked for. No run started by hand creates a GitHub Release: after a real manual publish, create it
  yourself, as the [break-glass](#manual-or-break-glass-release) steps do.

## Why tokenless

There is **no `NPM_TOKEN`** anywhere: not in the repository, not in Actions secrets, not on a laptop. npm authenticates the
publish directly from this workflow's GitHub **OIDC identity** ("Trusted Publishing").

- **There is no secret to leak.** A long-lived publish token is the single highest-value credential a library repository
  holds. The safest version of it is one that does not exist.
- **It survives a compromised dependency.** A malicious install script in CI can read environment secrets. It cannot mint an
  OIDC token bound to this workflow and environment, and the job that can runs no dependency code.
- **It is what makes the npm hardening usable.** Each package is set to _require two-factor authentication and disallow
  tokens_, which rejects a token publish outright. Trusted Publishing is not a token, so it passes.

## One-time setup

Configured once, outside the repository; documented here so the pipeline can be rebuilt or audited.

**npm**, per package (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`):

- Account-level two-factor authentication, ideally a passkey or hardware key. Once tokens are gone, the account is the root
  of trust.
- Publishing access set to **"Require two-factor authentication and disallow tokens"**.
- A **Trusted Publisher** bound to repository `openchameleon/openchameleon`, workflow `release.yml`, environment `release`,
  with **"Allow npm publish"** ticked: npm's form always allows `npm stage publish`, and publishing directly is a separate
  checkbox, because this pipeline publishes directly. With it unticked the run publishes the packages it reaches first and
  then fails at that name. Leave "Allow npm dist-tag" off. For each name:
  `npm trust github <package> --file release.yml --repo openchameleon/openchameleon --env release --allow-publish`, then
  `npm trust list <package>`, which needs a fresh two-factor approval and must show `publish, stage publish`.

**GitHub:**

- A **`release` environment** with the maintainer as a **required reviewer**, whose deployments are limited to the
  **`v*.*.*` tag pattern** by a custom deployment policy ("Selected branches and tags"), so a tag push can deploy and nothing
  else can. Create or update it with two API calls. `PUT` replaces the environment's settings, so it lists the reviewer;
  look the reviewer's numeric id up with `gh api users/<login> --jq .id`:

  ```text
  gh api -X PUT repos/openchameleon/openchameleon/environments/release --input - <<'EOF'
  {
    "prevent_self_review": false,
    "reviewers": [{ "type": "User", "id": <reviewer-user-id> }],
    "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
  }
  EOF
  gh api -X POST repos/openchameleon/openchameleon/environments/release/deployment-branch-policies -f name='v*.*.*' -f type=tag
  ```

  `custom_branch_policies` must be `true` (and `protected_branches` `false`; GitHub refuses two equal values) before a
  policy can be created, and a policy of `type=tag` matches tag names. Until this is done a version tag's `publish` is
  refused by GitHub (the environment admits only protected branches, or nothing a tag can match), and
  `node scripts/check-release.mjs --environment` reports it, which fails `verify` before `publish` is reached. If you leave
  "Prevent self-review" off, the maintainer who pushes the tag can approve it; turn it on when someone else reviews.
  Read the result back with `gh api repos/openchameleon/openchameleon/environments/release/deployment-branch-policies`, which
  must list one entry, `"name": "v*.*.*"`, `"type": "tag"`. A manual run on a branch is refused by the environment: do not
  add a branch to the policy, and dry-run from a tag instead.

- `main` **branch-protected**: pull requests required, the CI checks required, force-pushes and deletions blocked,
  and administrators included.
- A **tag ruleset** on `v*`: creating, updating and deleting a release tag is limited to the maintainer, whose bypass
  is recorded. The maintainer's identity pushes the tag (by hand, or an agent with the maintainer's credentials), so
  no bypass is needed for a workflow.
- A **repository secret `LEAK_SCAN_EXTRA`** (required for a release): extra patterns the release must never ship (private
  names), one regular expression per line, the same content as a gitignored `.leak-needles` file in the main checkout. The
  tarball scan always runs with `--require-extra` and stops when no pattern is supplied.
- Account two-factor authentication.

## Bootstrapping a name

**Every package name has to be created by hand once, because a Trusted Publisher cannot be bound to a package that does not
exist yet.** The names `openchameleon`, `@openchameleon/s3` and `@openchameleon/cli` already exist on npm; this section applies to **every package ever added to the family**.

> **Do this before tagging, not after.** The release pipeline authenticates by OIDC against a per-package Trusted Publisher,
> which a brand-new name does not have. The publish job walks the packages in dependency order and stops at the first
> failure, so tagging with an unbootstrapped name in the tree publishes the packages before it, immutably, and then dies
> there. `release.yml`'s registry probe refuses such a run before its publish step, once the run is approved and the gate has
> passed, but the refusal is a backstop for this procedure, not a replacement for it.

A manual publish carries **no provenance attestation**: provenance attests to a workflow identity, and a laptop has none. So
create the name at a throwaway prerelease and let the real version ship through the gated, attested pipeline. Publishing the
real version by hand would burn it: the registry probe then refuses the real tag, because that version is already there.

**The sequence** (each step gates the next):

1. **Land the new package on `main`**, at the version of the rest of the family, with `"private"` absent, and add its name to
   `PUBLISHED_PACKAGES` in `release.yml` only after steps 2 and 3 (`pnpm check:release` refuses a publishable package that is
   not listed, so the order is: bootstrap, bind, then add the name).
2. **Create the name,** from an authenticated account that owns the `openchameleon` npm organization. Use pnpm, because npm
   would ship `workspace:` ranges unrewritten: from the package folder, `pnpm publish --access public --tag rc` at a
   prerelease such as `0.1.0-rc.0`, restoring the manifest afterwards. A package's first version takes `latest` whatever
   `--tag` says, so the prerelease may briefly be what a plain `npm i <name>` serves; ship the real version promptly.
3. **Bind a Trusted Publisher** and set its publishing access, as in [One-time setup](#one-time-setup). Until this is done the
   tokenless pipeline cannot publish that name. Check it with `npm trust list <name>` before tagging.
4. **Ship the real release** by tag, the normal [TL;DR](#tldr-cutting-a-release).

## Manual or break-glass release

Only if the pipeline is down and a release genuinely cannot wait. It needs npm 11.5.1 or newer and your **interactive npm
two-factor authentication**: automation tokens are disallowed by design, so there is no unattended fallback.

Run it on the `main` commit the version bump made; the [TL;DR](#tldr-cutting-a-release)'s steps 1 to 4 still apply. This
path runs only what you type, so it types the checks the workflow runs around the publish.

```text
pnpm install --frozen-lockfile
pnpm run check
node scripts/audit-release.mjs --level=high
node scripts/check-release.mjs --tag v<version>
mkdir -p release-tarballs
for d in packages/*/; do (cd "$d" && pnpm pack --pack-destination ../../release-tarballs); done
node scripts/verify-tarballs.mjs --require-extra --from release-tarballs
npm view openchameleon@<version> version
npm view @openchameleon/s3@<version> version
npm view @openchameleon/cli@<version> version
npm publish release-tarballs/openchameleon-<version>.tgz --access public
npm publish release-tarballs/openchameleon-s3-<version>.tgz --access public
npm publish release-tarballs/openchameleon-cli-<version>.tgz --access public
git tag v<version> <sha> && git push origin v<version>
node scripts/changelog-section.mjs v<version> > notes.md
gh release create v<version> --title v<version> --notes-file notes.md --verify-tag
```

Set `LEAK_SCAN_EXTRA` to the needle list for the scan. Each `npm view` line must fail with a 404 at that
version: it is the probe the workflow makes, and publish in this order, `openchameleon` first. Pushing the tag starts
`release.yml`, which waits for approval: reject that deployment, since every package is on the registry by then and the run's
probe would refuse it anyway.

This path publishes **without provenance** (there is no workflow identity to attest to), so prefer the automated flow.

## Troubleshooting

| Symptom                                                                                                      | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify` fails: `tag vX.Y.Z does not match <pkg> version …`                                                  | A manifest and the tag disagree. Fix the manifests through a pull request, delete the tag (`git push origin --delete vX.Y.Z && git tag -d vX.Y.Z`), and tag the merge commit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `verify` fails: `changeset note(s) are still pending`                                                        | The tagged commit still carries a note, so it is not the commit the version bump made. Tag the release pull request's merge commit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `verify` fails: `CHANGELOG.md cannot supply the release notes`                                               | No `## [<version>]` section, or an empty one, or one over the size cap. Cut `[Unreleased]` into the version in a pull request, delete the tag, and tag again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `verify` fails: `the tagged commit … is not on main`                                                         | The tag points at a commit that is not in `main`'s history. Tag the squash-merge commit on `main`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `verify` fails at the environment check                                                                      | The `release` environment is missing, has no reviewer, or does not admit the `v*.*.*` tag: run the commands in [One-time setup](#one-time-setup). Nothing was published.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `verify` fails: `no private needles supplied … --require-extra`                                              | The `LEAK_SCAN_EXTRA` repository secret is missing or empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `verify` fails: `<package> tarball contains <kind>`                                                          | A packed file holds a credential, a home path, a private pointer or a private needle. Fix the source, delete the tag, merge the fix and tag again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `publish` is refused by GitHub before it starts                                                              | The environment's deployment policy does not admit the tag (the one-time environment setting in [One-time setup](#one-time-setup) was not made), or the reviewer is missing. See [One-time setup](#one-time-setup).                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The run never pauses for approval                                                                            | The `release` environment has no required reviewer: the gate is the reviewer, not the environment. `verify` refuses this before `publish` starts; if it ran anyway, the environment was changed after `verify`.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `publish` fails at the download, or at the checksum or tarball-set check                                     | The artifact expired before the approval (it is kept 7 days), or it does not hold exactly the declared packages and their `SHA256SUMS`. Nothing was published: use "Re-run all jobs", which re-verifies, packs again and replaces the artifact.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `<pkg> does not exist on the registry` during a release                                                      | A package was added without bootstrapping its name. See [Bootstrapping a name](#bootstrapping-a-name). The guard fired before anything was published.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `<pkg>@<version> is already on the registry` during a release                                                | That version was published before, most likely by hand. Bump the version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Publish rejected: token not permitted                                                                        | Something re-introduced token auth. The packages disallow tokens; the workflow must authenticate by OIDC.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `npm error unable to authenticate`, or a package fails to publish after others did                           | The Trusted Publisher binding is missing, its repository, workflow or environment do not match exactly, or "Allow npm publish" is unticked. Check `npm trust list <name>`, then follow the partial-publish row below.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `npm error code E404` on `PUT https://registry.npmjs.org/<pkg>` for the first package, and nothing published | The upload went without a publish token. One way this happens: when npm cannot exchange the workflow's identity for a publish token, it logs the reason only at its verbose level and goes on with the upload, which the registry then refuses with a 404 (npm's `lib/utils/oidc.js`). Check each binding with `npm trust list <name>`: repository, `release.yml`, environment `release`, and publish allowed. Nothing was published, so "Re-run failed jobs" is safe and asks for the approval again. For 0.1.0 the bindings already matched; after they were created again, the re-run published all three. Why the first attempt was refused was not found. |
| Provenance missing on a published package                                                                    | `id-token: write` was dropped from the `publish` job, or the job ran on a self-hosted runner. `github-release` fails on it, so no Release is created for such a version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A publish failed PART-WAY through the family                                                                 | Some packages are on the registry at this version, immutably, and the rest are not. **Do not re-run the workflow**: the registry probe refuses, correctly, and a re-run publishes nothing more. Recovery is a **patch release of the whole family**: fix what failed (the log names the package), then a patch changeset and the TL;DR at the next version.                                                                                                                                                                                                                                                                                                    |
| `github-release` fails at `verify-published`                                                                 | The registry has not caught up (the script polls every package at once, for about five minutes), or a package is missing or unattested. Use "Re-run failed jobs", which skips the green `verify` and `publish`. A full re-run stops at the already-on-the-registry guard, by design.                                                                                                                                                                                                                                                                                                                                                                           |
| `gh release create` failed after a successful publish                                                        | Use "Re-run failed jobs". If the Release must be made by hand: `node scripts/changelog-section.mjs v<version> > notes.md`, then `gh release create v<version> --title v<version> --notes-file notes.md --verify-tag`.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A publish logs `PUT 200` but `npm view` returns 404 for minutes                                              | npm acknowledges on the write path and serves reads from a replica that lags. The publish succeeded; confirm with `npm access get status <pkg>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `npm i @openchameleon/s3` cannot resolve `openchameleon@X.Y.Z`                                               | The family is mid-publish or a package was published alone. The three versions are published together and pin each other; wait for the run to finish.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
