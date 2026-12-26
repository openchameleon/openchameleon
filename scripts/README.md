# scripts

Status: implemented; living.

The scripts someone runs from the repository root. Four things live here: `smoke.mjs`, the release
scripts (`check-release.mjs`, `audit-release.mjs`, `verify-tarballs.mjs`, `verify-published.mjs` and
`changelog-section.mjs`), both described below, the doc and package checks in
[checks/](checks/README.md), and the by-hand scans in [scan/](scan/README.md), which each have their own README. Two of the
checks (`tarballs.mjs`, `examples.mjs`) read the built packages, as `smoke.mjs` does, and run after it.

## Table of contents

- [smoke.mjs](#smokemjs)
- [bench.mjs](#benchmjs)
- [api-surface.cjs](#api-surfacecjs)
- [Release scripts](#release-scripts)

## smoke.mjs

The package smoke test. After `pnpm build`, it loads every built package by name, the way a consumer
would, under both `import` and `require`, and calls a few exported functions in each module system. Then it runs the first
example of the [package README](../packages/openchameleon/README.md), as written there, and compares what it prints with
the output shown under it.

```text
Figure — what smoke.mjs touches

  pnpm build ──► packages/*/dist ──► node_modules links (workspace) ──► smoke.mjs
                                       │
                                       ├─ import('openchameleon')         ESM
                                       ├─ require('openchameleon')        CJS
                                       ├─ the same for openchameleon/adapter-kit, openchameleon/testing,
                                       │  @openchameleon/s3 and @openchameleon/cli
                                       └─ calls resolveVariation(), instanceKey(), conformanceChecks() …
```

It reads the built output and that README. The example writes to a new temporary folder and removes it.

Run it:

```text
pnpm build
pnpm smoke        # node scripts/smoke.mjs
```

`pnpm check` runs it after the build, and CI runs it right after the build.

### What a failure looks like

| Message                                                | Meaning                                               | What to do                                                  |
| ------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------- |
| `import('<name>') failed` / `require('<name>') failed` | the package does not load under that module system    | check its `exports` map and that `pnpm build` ran           |
| `… should give a module`                               | the entry loaded but is not an object                 | check the entry file's exports                              |
| `… should expose <function>`                           | a documented export is missing from one module system | fix the export, or the CJS/ESM interop in the package build |
| `the first example … prints something else`            | the README's example or the library changed           | run the example, then fix the code or the shown output      |
| `… needs its output after it`                          | the fence after the first `ts` block is not `text`    | put the output block back under the example                 |
| `Cannot find package`                                  | the package was not built or linked                   | run `pnpm install` and `pnpm build` first                   |

Any of these is an assertion failure with a non-zero exit, so the commit hook, `pnpm check` and CI stop.

## bench.mjs

Measures the built library and keeps the published tables equal to what was measured. Nothing about
speed is a gate: the check times nothing, so a slow CI machine cannot fail it.

```text
Figure — where the numbers go

  pnpm bench ─► build ─► create 250 instances in a temporary folder ─► time each case
                                        │
                                        ▼
                         scripts/bench-results.json   (date, Node, CPU, calls per second,
                                        │              start and refresh time, heap per instance)
                                        ▼
                  the tables between the bench markers in
                  packages/openchameleon/README.md and guide/limits-and-scale.md

  pnpm check:docs ─► node scripts/bench.mjs --check ─► tables rebuilt from the JSON, compared
```

Run `pnpm bench` on a quiet machine, on a committed tree, and commit the JSON with the tables. It
writes only those three files and a temporary folder that it removes.

Each case is the best of five rounds of 300,000 calls after a warm-up, on one instance and in turn
over 250. The ids are made before timing. Start is the median of five `create()` calls, a refresh the
median time from the listing to `onRefresh`, and heap per instance what the runtime holds after one
call to each instance, its frozen copies of the defaults included.

| Message                                             | Meaning                                | What to do                       |
| --------------------------------------------------- | -------------------------------------- | -------------------------------- |
| `<file>: the table differs from bench-results.json` | a table or the JSON was edited by hand | run `pnpm bench` and commit both |
| `<file>: the bench markers are missing`             | a marker comment was removed           | put the two comments back        |
| `bench: cannot read scripts/bench-results.json`     | the file is missing or is not JSON     | restore it, or run `pnpm bench`  |
| `run it with node --expose-gc`                      | measuring needs to force a collection  | use `pnpm bench`                 |

## api-surface.cjs

The public-signature gate. It holds every public type signature in a committed snapshot, so a change to the public API
shows up in a diff and has to be agreed. The files it reads and writes, the rules for the reason rows and the known limits are
in [`api-surface/README.md`](../api-surface/README.md); this section is how the script works.

```text
Figure — what api-surface.cjs reads and writes

  packages/*/package.json (exports map, subpaths included)
        │  each "types" target
        ▼
  packages/*/dist/*.d.ts ──► TypeScript compiler (declarations only) ──► one line per exported symbol and member
        │                                                                     │
        │  --write                                                            ▼
        └──────────────────────────────────────────────────► api-surface/surface.json   (committed)
  --check    built declarations  vs  api-surface/surface.json                 (needs the build)
  --against  surface.json on this branch  vs  surface.json at <ref>, less the rows of api-surface/allowed.json
             that this branch adds                                            (committed files only: no build, no TypeScript)
```

```text
pnpm api:surface                 builds, then rewrites api-surface/surface.json
pnpm api:surface:check           node scripts/api-surface.cjs --check   (a gate of pnpm check, after build)
node scripts/api-surface.cjs --against origin/main     (what api-surface-base.yml runs on a pull request)
```

Messages, and what to do:

| message                                                                         | meaning and action                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api-surface: the built surface differs from api-surface/surface.json`          | The declarations changed. If intended, run `pnpm api:surface` and commit the snapshot; the lines `added:`, `removed:`, `changed:` name the keys. |
| `<package>: <file> does not exist; run pnpm build first`                        | A declaration file is not built. Run `pnpm build`.                                                                                               |
| `api-surface: <package> exports "<key>" with no resolvable types file`          | An `exports` entry names no declaration file, so the gate cannot read it. Add a `types` target; the gate never skips an entry.                   |
| `api-surface: the public surface changed against <ref>` and one block per entry | `--against` found an entry removed, changed or added without a reason row. Add a row to `api-surface/allowed.json` in the same change.           |
| `added: <key> a required member added to an existing interface`                 | A required member breaks every implementer of that interface; it needs a row that says why.                                                      |
| `api-surface: <ref> has no api-surface/surface.json yet ...`                    | The base has no snapshot (this change introduces it). Nothing to compare; it passes.                                                             |
| `api-surface: <ref> is not a commit here; fetch it first`                       | The ref is missing from the checkout. `git fetch origin <branch>`.                                                                               |
| `api-surface: two entries for <key>` / `<key>.prototype has no declaration`     | A class merged with an interface or a namespace of one name; give them different names.                                                          |

Tested by `tests/scripts/api-surface.test.mjs`, on a throwaway git repository with fixture packages.

## Release scripts

The scripts the release workflow (`.github/workflows/release.yml`) runs, and the procedure around them in
[`RELEASING.md`](../RELEASING.md). Their tests are in `tests/scripts/` at the repository root, run by `pnpm test:release`.

```text
Figure — where each script runs (expected; the order is the order in release.yml)

 every pull request and `pnpm check`      release.yml, a pushed v*.*.* tag
 ───────────────────────────────────      ─────────────────────────────────────────────────────────────
 check-release.mjs   (offline)            verify:   check-release.mjs --tag v<version>   (tag vs tree, changelog)
 tests/scripts/*.test.mjs                           check-release.mjs --environment      (reads GitHub)
                                                    pnpm run check (all gates, test:release included)
                                                    audit-release.mjs
                                                    pnpm pack ─► verify-tarballs.mjs --require-extra --from
                                          publish:  runs no repository script: npm publish <tarball> --provenance
                                          github-release: verify-published.mjs (reads the npm registry)
                                                    changelog-section.mjs ─► GitHub Release
```

| Script                  | Runs                                                          | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `check-release.mjs`     | `pnpm check:release`; `--tag` and `--environment` in `verify` | the names in the workflow's `PUBLISHED_PACKAGES` equal the publishable manifests; the manifests are at one version; no manifest holds a `\uXXXX` escape; no pending changeset names a private or unknown package. With `--tag v<version>`: every manifest is at that version, no changeset is pending, the changelog has its section. With `--environment`: the `release` environment has a required reviewer and a custom policy admitting the `v*.*.*` tag |
| `audit-release.mjs`     | `verify` job                                                  | `pnpm audit --prod --json`, blocking only on an advisory at or above `--level` (default `high`) that reaches a published package; an unreadable report blocks                                                                                                                                                                                                                                                                                                |
| `verify-tarballs.mjs`   | `verify` job, `--require-extra --from <dir>`                  | reads every byte of the packed tarballs: private keys, AWS, npm and GitHub tokens, absolute home paths, links into the private tree, bare internal citations, and the private needles. `--from` scans the tarballs in a folder and fails on a missing or an extra one; without it, the script packs each package itself                                                                                                                                      |
| `verify-published.mjs`  | `github-release` job, after the publish                       | reads `registry.npmjs.org`: the set published equals the declared set, each version resolves, each carries a provenance attestation                                                                                                                                                                                                                                                                                                                          |
| `changelog-section.mjs` | `verify` (before the publish) and `github-release`            | prints the `## [<version>]` section of the root `CHANGELOG.md`; a missing or empty section, or one over the size cap, fails                                                                                                                                                                                                                                                                                                                                  |
| `scan/`                 | by hand: `node scripts/scan/<tool>.mjs`                       | a leak scan of a folder or a repository's history, a scan of pull request text and a clean-room install of the packed tarballs; see [`scan/README.md`](scan/README.md). Not in `pnpm check`; `pr-text-scan.mjs --env` runs in `pr-text.yml` and `install-check.mjs` in the `consumer install` job of `ci.yml`                                                                                                                                                |

`verify-tarballs.mjs` also takes `--root <dir>` to pack another folder's packages.

### How they relate to the checks in `checks/`

Two overlap the repository's earlier checks; each overlap is deliberate, not duplicated by accident.

| Earlier check          | Template script                                                      | Decision                       | Why                                                                                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `checks/tarballs.mjs`  | `verify-tarballs.mjs`                                                | keep both                      | different questions: the first holds the packed file list to an allow-list (only `dist/`, README, LICENSE, NOTICE, `package.json`); the second reads the packed bytes, sourcemaps included, for private names and pointers. Neither implies the other.                         |
| `checks/leaks.py`      | the credential needles of `verify-tarballs.mjs`                      | keep ours, plus the template's | `leaks.py` covers more credential kinds (Slack tokens, `.npmrc` token lines, `.env` files) and runs in `pnpm check` and CI; the template's four credential needles are a subset and stay only because they travel with its other needles. Nothing was removed from `leaks.py`. |
| `checks/changesets.py` | the changeset test in `check-release.mjs`                            | keep both                      | `changesets.py` asks whether a pull request that changes shipped files carries a note; `check-release.mjs` asks whether a pending note names only packages that can publish (Changesets 3 never versions a private package). Different questions.                              |
| none                   | `audit-release.mjs`, `verify-published.mjs`, `changelog-section.mjs` | take the template's            | nothing in this repository did these jobs.                                                                                                                                                                                                                                     |

### The private needles

Strings that must never ship or be committed (an employer's name, private repository names) cannot be
written into the repository. They live in a gitignored `.leak-needles` file in the main checkout, or in
the repository secret `LEAK_SCAN_EXTRA`: one case-insensitive regular expression per line, `#` for
comments. A hit is reported by its number, never by the text. `verify-tarballs.mjs --require-extra`
refuses to pass with none, so the release stops if the secret is missing; without the flag it prints that
the private names are not checked. `.leak-needles` and the secret hold the same content. `LEAK_NEEDLES_FILE`
replaces the file's path (the tests set it to `/dev/null`).

### What a failure looks like

| Message                                                                                                                                                     | Script                | Meaning                                                                                                           | What to do                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `<name> is publishable but is not in release.yml's PUBLISHED_PACKAGES`                                                                                      | check-release.mjs     | a package was added; its npm name may not exist, and no trusted publisher can be bound to a new name              | publish the name once by hand, bind its trusted publisher, then add it to the list   |
| `release.yml lists <name> in PUBLISHED_PACKAGES, but no publishable manifest ...`                                                                           | check-release.mjs     | a listed package was renamed, removed or made private                                                             | fix the list or the manifest                                                         |
| `... names <pkg>, which is private` / `which no manifest under packages/ declares`                                                                          | check-release.mjs     | a pending changeset names a package that can never publish                                                        | edit the note                                                                        |
| `has no release environment` / `has NO required reviewers` / `does not use a custom deployment policy` / `no tag entry named v*.*.*` / `matches every ref`  | check-release.mjs     | the approval gate is missing, empty, or not limited to the version tag                                            | the commands in RELEASING.md, "One-time setup"                                       |
| `GitHub API returned <status>` / `could not reach the GitHub API`                                                                                           | check-release.mjs     | the environment could not be read; read as "not proven", never as "fine"                                          | re-run; check the token's `actions: read`                                            |
| `<severity> advisory in <module> reaches published ...`                                                                                                     | audit-release.mjs     | a dependency of a published package has an advisory at or above the level                                         | upgrade or replace the dependency                                                    |
| `the report does not add up` / `no usable audit report after 3 attempts`                                                                                    | audit-release.mjs     | pnpm's totals disagree with its list, or it printed nothing; read as "not audited"                                | re-run; if it persists, the pnpm output format changed: re-capture the test fixtures |
| `<package> tarball contains <kind>` / `no private needles supplied ... --require-extra`                                                                     | verify-tarballs.mjs   | a packed file holds a credential, a home path, a private pointer or a private needle, or the secret is missing    | fix the source and rebuild; set `LEAK_SCAN_EXTRA`                                    |
| `the workflow declares [...] but the run reports publishing [...]`                                                                                          | verify-published.mjs  | the publish did less or more than declared                                                                        | read the publish job's log; nothing is retried automatically                         |
| `published WITHOUT a provenance attestation` / `is NOT resolvable on the registry`                                                                          | verify-published.mjs  | the job lost `id-token: write`, ran on a self-hosted runner, or the registry has not caught up                    | see the workflows README, "Known limits"                                             |
| `no "## [<version>]" section` / `is empty` / `over the 120000`                                                                                              | changelog-section.mjs | the changelog was not cut for the version, or its section is too long                                             | fix the changelog before the tag; after a publish, cut the Release by hand           |
| `tag v<x> does not match <pkg> version <y>` / `changeset note(s) are still pending` / `CHANGELOG.md cannot supply the release notes` / `not at one version` | check-release.mjs     | the tag disagrees with the tree, the commit is not the one the version bump made, or the manifests lag each other | RELEASING.md, "Troubleshooting"                                                      |
| `no tarball for <name>` / `<file> is for <name>, which is not a publishable package` / `more than one tarball for <name>`                                   | verify-tarballs.mjs   | the folder given to `--from` is not exactly one tarball per publishable package                                   | pack again                                                                           |

### Examples

```text
$ pnpm check:release
  ok   PUBLISHED_PACKAGES matches the 3 publishable manifests in packages/
  ok   2 pending changeset(s) name only publishable packages

check-release: release setup looks sound

$ node scripts/audit-release.mjs --level=high
audit-release: no high+ advisories reach the 3 published package(s)

$ node scripts/changelog-section.mjs Unreleased | head -3
```

(The first two are shown as expected output. The third prints the changelog's `[Unreleased]` section; for a version, the
release branch has cut it into `## [<version>] — <date>` first, and a version with no such section fails closed.)

### Tests

`tests/scripts/` at the repository root holds the tests, as a release template usually does, because the scripts
here had none: `node --test` files run by `pnpm test:release` (a gate in `pnpm check` and CI), not Vitest.
They cover every script's decision logic with real `pnpm audit` output as fixtures in
`tests/scripts/fixtures/`, the changelog-section extractor, the tag, lockstep and environment checks, the tarball scan on made-up tarballs, the shape and step order of
`release.yml`, a detector for release claims that are false about this pipeline across the release docs, and
a scan of tracked files for private pointers. That scan reads every tracked file line by line, a symbolic link by its
link text and never by the file it points to, and skips the lockfile and any file holding a NUL byte. Credentials, home
paths, pointers into a private tree and private names are all hits in every file. `tests/scripts/pointer-scan.test.mjs`
proves the reading on a made-up repository. `tests/scripts/fixtures/known-pointers.json` may list a line to be fixed, matched
exactly; it is empty, and an entry that no longer matches a line fails the test.
The text the rules flag is
built at run time in `tests/scripts/planted.mjs`, so no test file holds it whole.

The audit fixtures were captured with pnpm 12.4.2 in the release template's own workspaces (another project's,
not this repository's) and copied here; this repository pins pnpm 12.23.0 and they have not been re-captured
(a capture needs a workspace with a known advisory, which this one does not have). The audit gate fails closed
on a report it cannot read, so a pnpm that changes the output shape stops a release rather than passing it.
Re-capture them when pnpm's major version changes.
