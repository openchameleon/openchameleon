# scripts

Status: implemented; living.

The scripts someone runs from the repository root. Three things live here: `smoke.mjs`, the release
scripts (`check-release.mjs`, `audit-release.mjs`, `verify-tarballs.mjs`, `verify-published.mjs`,
`release-notes.mjs` and the `provenance/` shim), both described below, and the doc and package checks in
[checks/](checks/README.md), which have their own README. Two of them
(`tarballs.mjs`, `examples.mjs`) read the built packages, as `smoke.mjs` does, and run after it.

## Table of contents

- [smoke.mjs](#smokemjs)
- [Release scripts](#release-scripts)

## smoke.mjs

The package smoke test. After `pnpm build`, it loads every built package by name, the way a consumer
would, under both `import` and `require`, and calls a few exported functions in each module system.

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

It stores nothing and reads only the built output.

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
| `Cannot find package`                                  | the package was not built or linked                   | run `pnpm install` and `pnpm build` first                   |

Any of these is an assertion failure with a non-zero exit, so the commit hook, `pnpm check` and CI stop.

## Release scripts

The scripts the release workflow (`.github/workflows/release.yml`) runs, adapted from a standard release
template to this repository (the package list, the workflow's location, the
check list). Their tests are in `tests/scripts/` at the repository root, run by `pnpm test:release`.

```text
Figure — where each script runs (expected; the order is the order in release.yml)

 every pull request and `pnpm check`      release.yml, push to main
 ───────────────────────────────────      ─────────────────────────────────────────────────────────────
 check-release.mjs   (offline)            prepare:  registry probe ─► Version Packages PR
 tests/scripts/*.test.mjs                           check-release.mjs --environment   (reads GitHub)
                                          publish:  pnpm run check (all gates, test:release included)
                                                    check-release.mjs --environment   (again, past the gate)
                                                    pre-flight (inline) ── calls release-notes.mjs per package
                                                    audit-release.mjs ─► verify-tarballs.mjs --require-extra
                                                    provenance/pnpm put first on PATH ─► changesets/action publish
                                                    verify-published.mjs   (reads the npm registry)
                                          github-release: release-notes.mjs ─► git tag + GitHub Release
```

| Script                 | Runs                                                   | What it does                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check-release.mjs`    | `pnpm check:release`; `--environment` in `release.yml` | the names in the workflow's `PUBLISHED_PACKAGES` equal the publishable manifests under `packages/`; no manifest holds a `\uXXXX` escape; no pending changeset names a private or unknown package; with `--environment`, the `release` environment exists with a required reviewer and a protected-branch policy |
| `audit-release.mjs`    | publish job                                            | `pnpm audit --prod --json`, blocking only on an advisory at or above `--level` (default `high`) that reaches a published package; an unreadable report blocks                                                                                                                                                   |
| `verify-tarballs.mjs`  | publish job, `--require-extra`                         | packs each publishable package with `pnpm pack` and reads every byte: private keys, AWS, npm and GitHub tokens, absolute home paths, links into the private tree, bare internal citations, and the private needles                                                                                              |
| `verify-published.mjs` | publish job, after the publish                         | reads `registry.npmjs.org`: the set published equals the set pre-flight predicted, each version resolves, each carries a provenance attestation                                                                                                                                                                 |
| `release-notes.mjs`    | publish job (pre-flight) and `github-release`          | prints the `## <version>` section of a package's `CHANGELOG.md`; a missing file, a missing or empty section, or a body over GitHub's 125,000-character cap fails                                                                                                                                                |
| `provenance/pnpm`      | publish job                                            | see [`provenance/README.md`](provenance/README.md)                                                                                                                                                                                                                                                              |
| `cut/`                 | `pnpm check:cut <dir>`, by hand before the public cut  | the leak scan of the cut's folder and history, the pull request text scan and the clean-room install; see [`cut/README.md`](cut/README.md). Not in `pnpm check` or CI on this private repository                                                                                                                |

`verify-tarballs.mjs` also takes `--root <dir>` (pack another folder's packages) and `--cut` (add the email, old repository URL and private document name rules). The inventory of everything that already guarded the cut, and what `cut/` added, is in [`cut/README.md`](cut/README.md).

### How they relate to the checks in `checks/`

Two overlap the repository's earlier checks; each overlap is deliberate, not duplicated by accident.

| Earlier check          | Template script                                                                     | Decision                       | Why                                                                                                                                                                                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `checks/tarballs.mjs`  | `verify-tarballs.mjs`                                                               | keep both                      | different questions: the first holds the packed file list to an allow-list (only `dist/`, README, LICENSE, NOTICE, `package.json`); the second reads the packed bytes, sourcemaps included, for private names and pointers. Neither implies the other.                         |
| `checks/leaks.py`      | the credential needles of `verify-tarballs.mjs`                                     | keep ours, plus the template's | `leaks.py` covers more credential kinds (Slack tokens, `.npmrc` token lines, `.env` files) and runs in `pnpm check` and CI; the template's four credential needles are a subset and stay only because they travel with its other needles. Nothing was removed from `leaks.py`. |
| `checks/changesets.py` | the changeset test in `check-release.mjs`                                           | keep both                      | `changesets.py` asks whether a pull request that changes shipped files carries a note; `check-release.mjs` asks whether a pending note names only packages that can publish (Changesets 3 never versions a private package). Different questions.                              |
| none                   | `audit-release.mjs`, `verify-published.mjs`, `release-notes.mjs`, `provenance/pnpm` | take the template's            | nothing in this repository did these jobs.                                                                                                                                                                                                                                     |

### The private needles

Strings that must never ship or be committed (an employer's name, private repository names) cannot be
written into the repository. They live in a gitignored `.leak-needles` file in the main checkout, or in
the repository secret `LEAK_SCAN_EXTRA`: one case-insensitive regular expression per line, `#` for
comments. A hit is reported by its number, never by the text. `verify-tarballs.mjs --require-extra`
refuses to pass with none, so the release stops if the secret is missing; without the flag it prints that
the private names are not checked. `.leak-needles` and the secret hold the same content. `LEAK_NEEDLES_FILE`
replaces the file's path (the tests set it to `/dev/null`).

### What a failure looks like

| Message                                                                                      | Script               | Meaning                                                                                                        | What to do                                                                           |
| -------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `<name> is publishable but is not in release.yml's PUBLISHED_PACKAGES`                       | check-release.mjs    | a package was added; its npm name may not exist, and no trusted publisher can be bound to a new name           | publish the name once by hand, bind its trusted publisher, then add it to the list   |
| `release.yml lists <name> in PUBLISHED_PACKAGES, but no publishable manifest ...`            | check-release.mjs    | a listed package was renamed, removed or made private                                                          | fix the list or the manifest                                                         |
| `... names <pkg>, which is private` / `which no manifest under packages/ declares`           | check-release.mjs    | a pending changeset names a package that can never publish                                                     | edit the note                                                                        |
| `has no release environment` / `has NO required reviewers` / `does not restrict deployments` | check-release.mjs    | the approval gate is missing, empty or open to any branch                                                      | the owner's setup list in the workflows README                                       |
| `GitHub API returned <status>` / `could not reach the GitHub API`                            | check-release.mjs    | the environment could not be read; read as "not proven", never as "fine"                                       | re-run; check the token's `actions: read`                                            |
| `<severity> advisory in <module> reaches published ...`                                      | audit-release.mjs    | a dependency of a published package has an advisory at or above the level                                      | upgrade or replace the dependency                                                    |
| `the report does not add up` / `no usable audit report after 3 attempts`                     | audit-release.mjs    | pnpm's totals disagree with its list, or it printed nothing; read as "not audited"                             | re-run; if it persists, the pnpm output format changed: re-capture the test fixtures |
| `<package> tarball contains <kind>` / `no private needles supplied ... --require-extra`      | verify-tarballs.mjs  | a packed file holds a credential, a home path, a private pointer or a private needle, or the secret is missing | fix the source and rebuild; set `LEAK_SCAN_EXTRA`                                    |
| `pre-flight expected to publish [...] but the run reports publishing [...]`                  | verify-published.mjs | the publish did less or more than predicted                                                                    | read the publish step's log; nothing is retried automatically                        |
| `published WITHOUT a provenance attestation` / `is NOT resolvable on the registry`           | verify-published.mjs | the job lost `id-token: write`, ran on a self-hosted runner, or the registry has not caught up                 | see the workflows README, "Known limits"                                             |
| `no "## <version>" section` / `has no CHANGELOG.md` / `past GitHub's ... cap`                | release-notes.mjs    | the version was not made by the Version Packages pull request, or its notes are too long                       | fix the changelog before the publish; after it, cut the Release by hand              |

### Examples

```text
$ pnpm check:release
  ok   PUBLISHED_PACKAGES matches the 3 publishable manifests in packages/
  ok   2 pending changeset(s) name only publishable packages

check-release: release setup looks sound

$ node scripts/audit-release.mjs --level=high
audit-release: no high+ advisories reach the 3 published package(s)

$ node scripts/release-notes.mjs openchameleon 0.1.0 | head -3
```

(Output of the first two measured on 2026-11-26. The third prints the changelog section; this repository has
no `CHANGELOG.md` until the first Version Packages pull request is merged, so today it fails closed.)

### Tests

`tests/scripts/` at the repository root holds the tests, as a release template usually does, because the scripts
here had none: `node --test` files run by `pnpm test:release` (a gate in `pnpm check` and CI), not Vitest.
They cover every script's decision logic with real `pnpm audit` output as fixtures in
`tests/scripts/fixtures/`, the provenance shim against a stub `pnpm`, the shape and step order of
`release.yml`, a detector for release claims that are false about this pipeline across the release docs, and
a scan of tracked files for private pointers. That scan reads each file as the public cut will publish it, and
asks the cut tool (`make-public-tree.mjs`) rather than re-implementing it: a path the cut's overlay folder (see `scripts/cut/README.md`) replaces is scanned as the overlay's version (the overlay's `README.public.md` as the root
`README.md`, and a file the overlay only adds at its own path), `package.json` has the commands that name a removed
path dropped, and a symbolic link is scanned by its link text, never by the file it points to. The scan can skip the pointer needles in the paths of `PRE_CUT` (in `tests/scripts/pointer-scan.mjs`); the list is
empty, because the agent-rules file, its last entry, is scanned as the overlay's public `AGENTS.md`. An entry must still
match a pointer, so a left-over one is reported as a stale exemption. A path the cut removes (the paths in
its manifest, the manifest, and the overlay folder itself) is scanned for credentials alone, because its subject is
the private tree. Credentials are scanned in every path, and in the paths the cut keeps the home-path and
private-name needles run too. `tests/scripts/public-pointers-published.test.mjs` proves the reading on a made-up
repository: an overlay file with a pointer fails though the file it replaces is clean, a tracked pointer the overlay
replaces with a clean version passes, and a link whose target holds a pointer passes while a link whose text is a
pointer fails.
The text the rules flag is
built at run time in `tests/scripts/planted.mjs`, so no test file holds it whole.

The audit fixtures were captured with pnpm 12.4.2 in the release template's own workspaces (another project's,
not this repository's) and copied here; this repository pins pnpm 12.23.0 and they have not been re-captured
(a capture needs a workspace with a known advisory, which this one does not have). The audit gate fails closed
on a report it cannot read, so a pnpm that changes the output shape stops a release rather than passing it.
Re-capture them when pnpm's major version changes.
