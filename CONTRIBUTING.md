# Contributing to OpenChameleon

How to set up, what the checks run, and how a change is reviewed and merged.

> **Status:** living. OpenChameleon is at 0.4.0 and is pre-1.0: the public surfaces can still change in a minor release.
> **Scope:** changes to this repository's three packages (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`), their
> documentation and their checks. To report a vulnerability, follow [`SECURITY.md`](SECURITY.md); never open a public issue for one.

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). [`ROADMAP.md`](ROADMAP.md) says what the first release
holds and what is next; for a change that adds to the public API, open an issue first, because a new export is a promise.
New to the code? [`guide/code-map.md`](guide/code-map.md) says what every folder and source file is for.

## Table of contents

- [Set up](#set-up)
- [The checks](#the-checks)
- [Tests](#tests)
- [Documentation](#documentation)
- [Changesets and the changelog](#changesets-and-the-changelog)
- [Releasing](#releasing)
- [Opening a pull request](#opening-a-pull-request)
- [Review](#review)
- [Merging](#merging)
- [Commit messages](#commit-messages)

## Set up

You need Node.js 22 or later, `python3` (`pnpm check` runs Python checks for the vectors, the documents and the leak
scan) and [pnpm](https://pnpm.io) at the version `packageManager` pins in the root `package.json`. Corepack is not
bundled with every Node the project supports (Node 25 and later drop it), so install that version the way CI does:

```sh
npm install --prefix ~/.pnpm-12 --no-save pnpm@12.23.0
export PATH="$HOME/.pnpm-12/node_modules/.bin:$PATH"
```

(use the version `packageManager` names if it has moved); where Corepack is present, `corepack enable` works too.

```sh
git clone https://github.com/openchameleon/openchameleon.git
cd openchameleon
pnpm install --frozen-lockfile
pnpm check
```

A fresh clone passes `pnpm install` and then `pnpm check` with no other setup. `pnpm install` also installs the git hooks
([Husky](https://typicode.github.io/husky/)): `pre-commit` formats the staged files and runs the documentation checks, and
`pre-push` asks for a changeset note where one is needed and runs `pnpm check`. Do not bypass a hook; if one fails, fix what it names.

For a change that is more than a line, work on a branch in its own worktree so the main checkout stays on `main`:

```sh
git worktree add --no-track .worktrees/<name> -b <branch> origin/main
cd .worktrees/<name>
pnpm install --frozen-lockfile
```

Install inside the new worktree before the first commit: the hooks run from the worktree's own `.husky/_` folder, which
`pnpm install` creates, so without it no hook runs there. `--no-track` keeps the branch from tracking `main`; the first
`git push -u origin <branch>` sets its own upstream. `.worktrees/` is ignored by git, Prettier, ESLint and the doc checks,
so a worktree's copy of the tree is never checked or committed twice. A `.scratch/` folder for local notes and probes is
ignored the same way.

## The checks

`pnpm check` runs every gate, in this order, and CI runs the same ones on Node.js 22, 24 and 26:

| Gate                     | What it checks                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`              | ESLint over the whole repository; every configured rule is an error                                                                                                                                                                                                                                                                    |
| `pnpm lint:arch`         | the import rules: the core imports no cloud SDK, no I/O, no clock and no randomness; the api, runtime and storage folders, the file adapter aside, import no file, network or process module and no npm package                                                                                                                        |
| `pnpm format:check`      | Prettier formatting (`pnpm format` fixes it)                                                                                                                                                                                                                                                                                           |
| `pnpm check:docs`        | every link and anchor resolves, every module and scripts folder has a README, every README opens with a status line and a table of contents, CI runs the same gates as `scripts.check`, the code map lists every source file (the CLI's import folder as one entry) and none that is gone, and the speed tables match the recorded run |
| `pnpm check:vectors`     | the assignment conformance vectors, reproduced by an independent Python implementation                                                                                                                                                                                                                                                 |
| `pnpm check:changeset`   | a change to what a package ships carries a changeset (on a pull request, with `CHANGESET_BASE` set)                                                                                                                                                                                                                                    |
| `pnpm check:release`     | the release setup: the workflow's package list, one version across the packages, and the pending changesets                                                                                                                                                                                                                            |
| `pnpm typecheck`         | strict TypeScript across the workspace                                                                                                                                                                                                                                                                                                 |
| `pnpm test`              | the tests of every package                                                                                                                                                                                                                                                                                                             |
| `pnpm test:release`      | the tests of the repository's scripts                                                                                                                                                                                                                                                                                                  |
| `pnpm build`             | builds every package                                                                                                                                                                                                                                                                                                                   |
| `pnpm api:surface:check` | the built type declarations equal the committed snapshot of every public signature (`api-surface/surface.json`); regenerate with `pnpm api:surface` after an intended change, and see [`api-surface/README.md`](api-surface/README.md)                                                                                                 |
| `pnpm smoke`             | loads each built package through its `exports` map, under ESM and `require`, and runs the library README's first example                                                                                                                                                                                                               |
| `pnpm check:tarballs`    | each package's tarball holds only its own files                                                                                                                                                                                                                                                                                        |
| `pnpm check:leaks`       | no packed file holds a credential                                                                                                                                                                                                                                                                                                      |
| `pnpm check:examples`    | the TypeScript examples in the guides and READMEs compile against the code                                                                                                                                                                                                                                                             |

Run `CHANGESET_BASE=origin/main pnpm check:changeset` to run the changeset check for real on committed work.
[`scripts/checks/README.md`](scripts/checks/README.md) lists every message the checks print and what to do about it.

## Tests

Tests live under each package's `tests/` folder, mirror its `src/` folder, import through the `@/` alias, and are named after
the behaviour or invariant they prove. They are deterministic: no wall clock, no real network and no unseeded randomness
(inject the `Clock` and `Random`). There is no untested code: a fix comes with the test that fails without it, and bucketing and
concurrency get property tests. A storage adapter runs the shared conformance suite from `openchameleon/testing`.

## Documentation

- A README sits beside every module and every script or tool someone runs, written in the same change as the code: what it
  does, how its parts connect, what it stores, a worked example, every error and what a user sees for it.
- Every document opens with its purpose, scope and status, then a table of contents.
- Say what was checked or measured and what is inferred, and label every figure measured, derived or expected.
- Wherever `onExposure` is documented, say that it is called when a user is put in a variation and shown it, so the team can
  send it to its analytics.
- A public document links only to things a reader can reach.

## Changesets and the changelog

A pull request that changes what a package ships (its `src/`, its `README.md`, or a published field of its `package.json`)
adds two things:

1. **A changeset**, for the bump type: run `pnpm changeset`, pick the bump, and commit the note. The three packages share one
   version, so any package you pick bumps all three. Below 1.0, a breaking change takes a `minor` bump.
2. **An entry under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md)**, in the words a user of the library would use. The
   changeset's text goes into no document; the changelog is what users read, and a release quotes its section for that version.

Tests, documentation outside the packages, CI and scripts need neither. [`.changeset/README.md`](.changeset/README.md) has the
details.

## Releasing

A maintainer cuts a release: bump the versions with `pnpm version:packages` on a `chore/release-<version>` branch, cut the
changelog section, merge, and push a `v<version>` tag on the merge commit. The workflow does the rest once the maintainer
approves it. The steps, the checks the workflow makes and the one-time setup are in [`RELEASING.md`](RELEASING.md).

## Opening a pull request

1. Branch off `main`. One change per pull request, in one branch.
2. Make the change with its tests, its documentation and its changeset, and run `pnpm check` until it passes.
3. Push the branch and open the pull request against `main`, ready for review (not as a draft). Say what changed and why, how you
   checked it, and what a reviewer should look at first. Use `see #N` or `related to #N` for an issue you do not want closed;
   `fixes #N` closes it on merge.
4. Wait for CI to finish. A red check is fixed by finding its cause, not by running it again.

## Review

A maintainer reviews every pull request. A reviewer reads for correctness end to end, security (stored bytes are
untrusted; ids and payloads are never logged), the cost on the request path, the quality and clarity of the code, whether the
tests would fail if the code were wrong, and whether the documentation says what the code does. Every review comment gets a
reply and its thread is resolved before the merge: fixed (with the commit), deferred (with where it is tracked), intentional, or
declined with the reason.

## Merging

More jobs run on every pull request: `dependency audit (prod, high)`, `consumer install` (Node 22.0.0, the oldest version
`engines` admits, and 24), `pull request text`, `public signatures against the base branch` and the CodeQL analysis. A pull
request that changes a package, a script or a build file also gets `windows` and `s3 conformance (MinIO)`. To run
the S3 one yourself, start Docker and run `pnpm test:s3:minio`; it is not part of `pnpm check`. The `pull request text` check reads the pull request's title, description, branch name and each commit's message, author
and committer, and fails on a credential, a local path, a private reference, an email address (a GitHub noreply address is
fine) or a private name; editing the title or description re-runs it, and a hit names the rule and the place, never the text.

`main` is protected: a pull request merges only when the required checks pass. They are `build & test` on Node 22, 24 and 26,
`consumer install` on Node 22 and 24, `dependency audit (prod, high)`, `pull request text` and `public signatures against the base branch`. The protection requires no approving review, so there is no approval to wait for: when CI is green
and the review comments are answered, the maintainer merges. Pull requests are squash-merged and the branch is then deleted.
GitHub starts the text of the commit on `main` from the branch's commit messages, so write those for `main`.

## Commit messages

Write a plain sentence in the imperative that says what the change does and why. Do not add attribution lines of any kind:
no `Co-Authored-By` trailer and no note that a tool or an AI wrote the change, in a commit, a pull request or a document.
Never use `--no-verify`.
