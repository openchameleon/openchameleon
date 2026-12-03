# Changesets

Changesets is the version bumper for the three packages and nothing else. Each pull request that changes what a package
ships adds a small note here that carries the **bump type**; `pnpm version:packages` later consumes every note, bumps the
three manifests together and deletes the notes. This folder holds the configuration (`config.json`) and the notes waiting
for the next release.

Status: implemented; living. No release has gone through the workflow yet.

```text
Figure — how a note travels (expected; no release has gone through the workflow yet)

  your pull request ─► .changeset/<name>.md   (the bump type)
                     + an entry under [Unreleased] in CHANGELOG.md   (the words users read)
        │
        ▼ merged to main
  release branch: pnpm version:packages ─► the three versions move together, the notes are deleted
                  CHANGELOG [Unreleased] is cut into ## [<version>] ─► pull request ─► merged
        │
        ▼ a maintainer tags the merge commit v<version>; the release workflow publishes (RELEASING.md)
```

## Table of contents

- [Adding a changeset](#adding-a-changeset)
- [The changelog entry](#the-changelog-entry)
- [Configuration](#configuration)

## Adding a changeset

A pull request needs a note when it changes what a package ships: `packages/<pkg>/src/`, its `README.md`,
`LICENSE`, `NOTICE`, `tsup.config.*`, or the dependencies, `exports`, `files`, `bin`, `engines` or any
other published field of its `package.json`. It needs none for tests, docs, the root configuration, CI,
scripts, or a `package.json` edit that only touches `version`, `scripts` or `devDependencies`.

1. Run `pnpm changeset`.
2. Choose the bump: `patch` for a fix, `minor` for a feature, `major` for a breaking change (below 1.0, a breaking
   change takes `minor`: a `major` would release 1.0.0, which waits for a production app). The three
   packages are one fixed group (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`), so any
   package you pick bumps all three to the same version.
3. Write one sentence in the note, for the reviewer. The note's text goes into no document (see below).
4. Commit the new `.changeset/<random-name>.md` file with your change, and add the changelog entry.

A note looks like this:

```md
---
'openchameleon': patch
---

Fix the overlay merge when a document has no splits.
```

`pnpm check:changeset` checks this on a pull request (`CHANGESET_BASE=origin/main pnpm check:changeset`
runs it locally, on committed work). Its rule and messages are in
[`scripts/checks/README.md`](../scripts/checks/README.md#changesetspy). `pnpm changeset status` shows what
the notes would release.

## The changelog entry

**A note's text goes into no document.** The project keeps one curated root [`CHANGELOG.md`](../CHANGELOG.md) in Keep a Changelog
form, and the GitHub Release for a version quotes that version's section (`scripts/changelog-section.mjs`), so the notes and
the changelog cannot drift. Write the user-facing entry under `## [Unreleased]` in the same change, in the words a user of
the library would use. Changesets generates no changelog and no per-package `CHANGELOG.md`: leaving `"changelog": false`
in place is what keeps one source of truth.

The three notes that are waiting for the first release carry the `minor` bump, which takes the packages from the `0.0.1`
placeholders on npm to `0.1.0`; their prose is the first-release section under `[Unreleased]`.

## Configuration

`config.json` sets, and why:

| Setting           | Value                                | Why                                                     |
| ----------------- | ------------------------------------ | ------------------------------------------------------- |
| `fixed`           | the three packages as one group      | one version number for every package                    |
| `baseBranch`      | `main`                               | what `changeset status` compares against by default     |
| `access`          | `public`                             | the packages are published publicly                     |
| `privatePackages` | `{ "version": false, "tag": false }` | the private workspace root is never versioned or tagged |
| `changelog`       | `false`                              | one curated root `CHANGELOG.md`; no generated changelog |
| `commit`          | `false`                              | Changesets never commits for you                        |

Nothing in this folder publishes, tags or opens a pull request. `changeset publish` is not used: a pushed version tag starts the release workflow, which publishes the packed tarballs (see [`RELEASING.md`](../RELEASING.md)).
