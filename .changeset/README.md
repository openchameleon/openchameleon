# Changesets

Changesets writes the version bumps and the changelog for the three packages. Each pull request that
changes what a package ships adds a small note here; a version pull request later collects the notes.
This folder holds the configuration (`config.json`) and the notes waiting for the next release.

Status: implemented; living. The release workflow that consumes these notes has not run yet.

```text
Figure — how a note travels (expected; no release has gone through the workflow yet)

  your pull request ─► .changeset/<name>.md ─► merged to main ─► the release workflow's `prepare` job opens or
                                                          updates one "Version Packages" pull request that collects
                                                          every note: bumps the version, writes CHANGELOG.md, deletes
                                                          the notes. Merging it, then a maintainer's approval, publishes.
```

## Table of contents

- [Adding a changeset](#adding-a-changeset)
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
3. Write one sentence for the changelog, in the words a user of the library would use.
4. Commit the new `.changeset/<random-name>.md` file with your change.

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

## Configuration

`config.json` sets, and why:

| Setting           | Value                                | Why                                                     |
| ----------------- | ------------------------------------ | ------------------------------------------------------- |
| `fixed`           | the three packages as one group      | one version number for every package                    |
| `baseBranch`      | `main`                               | what `changeset status` compares against by default     |
| `access`          | `public`                             | the packages are published publicly                     |
| `privatePackages` | `{ "version": false, "tag": false }` | the private workspace root is never versioned or tagged |
| `changelog`       | `@changesets/cli/changelog`          | the built-in generator; it needs no GitHub token        |
| `commit`          | `false`                              | Changesets never commits for you                        |

Nothing in this folder publishes, tags or opens a pull request; the release workflow does (see [the workflows README](../.github/workflows/README.md#releaseyml)).
