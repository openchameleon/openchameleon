# OpenChameleon roadmap

What each release holds, what comes after them, and how releases work.

**Scope:** the technical direction of the three packages in this repository. It lists what is built and what is planned, and it
labels each item.
**Status:** release 0.3.1. The release lists below are what each version holds; the list after them is
expected to change. An item marked planned is intended, not promised.

## Table of contents

- [The first release](#the-first-release)
- [0.2.0](#020)
- [0.3.0](#030)
- [0.3.1](#031)
- [0.4.0 (in progress)](#040-in-progress)
- [What is next](#what-is-next)
- [How releases work](#how-releases-work)

## The first release

The first release is three packages, published together at one version:

| Package                                             | What it does                                                                                                                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`openchameleon`](packages/openchameleon/README.md) | The library: deterministic assignment from memory on the request path, the experiment lifecycle, the exposure callback (`onExposure`), management calls, the file adapter and the adapter kit |
| [`@openchameleon/s3`](packages/s3/README.md)        | The Amazon S3 storage adapter: reads and writes experiment documents in a bucket you own, with a condition on every write                                                                     |
| [`@openchameleon/cli`](packages/cli/README.md)      | The command line: look at experiments, create and change them, check an experiment file before creating it, and import an `aws-chameleon` bucket                                              |

It also holds:

- **The guides.** The [usage guide](guide/usage.md), the [migration guide from `aws-chameleon`](guide/migrating-from-aws-chameleon.md)
  and the [specification of assignment](guide/assignment.md) with its conformance vectors.
- **An import command in the CLI** (`openchameleon import`, built). It reads an `aws-chameleon` bucket
  and never changes or deletes an object it reads, converts each instance to an OpenChameleon document, validates it and prints a report; with `--map` it also writes a map of
  the old ids to the new names. A dry run is the default; applying it creates the new documents and refuses to overwrite.
  From 0.3.0, every user keeps their arm: a live experiment arrives live with the old seed and exact bucket counts, or nothing is
  written at all; `--check-ids` compares old and new for your own ids. The old creation, activation and archive times are
  carried into each history where the format allows. The library itself still reads no old data.

## 0.2.0

The second release, the three packages again at one version, adds:

- **Apply a change only if nothing moved.** Every management write takes an optional `expectedVersion`, and
  `readExperiments()` returns every experiment with the document's `version` from one read. A write whose document has
  moved since is refused as `CONFLICT` and writes nothing; a call without the option behaves as before. See
  [Manage experiments](packages/openchameleon/README.md#manage-experiments).
- **The command line states the version it showed.** Every write command names the version it read, so a rival change
  between the read and the write is refused (exit 2), or, in a terminal, shown and asked again.
- **`@openchameleon/s3` requires `@aws-sdk/client-s3` `^3.1179.0`.**
- **The package READMEs** state the most `refreshIntervalMs` accepts, two more import report codes and the exported
  `Target` type.
- **The [API reference](guide/api-reference.md):** one page that indexes the whole public surface, with a link to the
  package README that explains each item.

## 0.3.0

The third release changes how an id becomes a variation: each experiment has a random 32-bit seed that goes into the hash
itself (assignment algorithm 2, document format 2, new conformance vectors), and `continueFrom` copies the earlier
experiment's seed and stored split. It is a breaking release: see the changelog. It also adds:

- **Two ways to start, one rule for ready.** `create()` waits; `createInBackground()` returns at once. A server is ready when
  everything the store lists is loaded, so nobody gets the default by mistake. The [start and deploy guide](guide/start-and-deploy.md)
  covers health checks, releases, restarts and outages. Events (`ready`, `change`, `refresh`, `error`) replace the hooks.
- **An import that keeps every user in their arm,** proved on every run, for a one-day move from `aws-chameleon`.
- **More to look at:** `chameleon.status()`, the `explain` command, more columns in `list`, the `OPENCHAMELEON_OPERATOR`
  variable, a check of a payload against your code's default, and a log line for an emptied store.
- **A limit on translated values,** `maxLocaleValues`: a document whose locales would multiply its payload past it is refused.

## 0.3.1

A small release: nothing in it breaks, and no document changes.

- **The file adapter's lock.** When a writer had crashed and several others arrived together, two of them could both be told
  that they had written. Now only one can. The S3 adapter was never affected.
- **Examples for `onExposure`.** The library calls `onExposure` when a user is put in a variation and shown it, so
  the team can send it to its analytics, and sends nothing itself. [Send exposures](guide/send-exposures.md) holds small, tested
  examples to copy: a sender with batches and retries, an HTTP address and a table. One becomes a package when two teams ask for the same code.

## 0.4.0 (in progress)

- **Read one instance now.** `chameleon.refreshInstance(name)` brings one instance up to date at once, for something that is sent
  only once, and every management result says which version of the document it belongs to (`configVersion`). [Send something
  once](guide/usage.md#send-something-once) shows it.
- **Check a payload when managing.** `manage` takes your `default` or `validate`, so a script or admin tool is refused a payload
  the application could not show, without serving anything.
- **Notes on an experiment.** A few short texts (a goal, an owner, a link) travel with an experiment, for people and admin tools,
  never for serving. Once a note has been changed, 0.3.x refuses the document.
- **Hold only some instances.** A server can name the instances it needs, take one on while it runs and let it go again. It then reads
  only those, however many the store has. [What each choice costs](guide/limits-and-scale.md#all-instances-or-only-some) is worked out.
- **Look now, record later.** `peekVariation` answers as `getVariation` does without recording an exposure; the exposure is
  recorded by the function, or sent from the data, that comes with the answer.
- **Moving from `aws-chameleon` one instance at a time.** `openchameleon import --only` moves the instances named,
  and `--map` adds each to one map.
- **A fix for a late answer of the store.** It could put an older document over a newer one in a server's memory until the next
  refresh. The store itself was never affected.

## What is next

After 0.3.1:

- **An analysis package** (later, separate from the library). The library records who was put in which variation and never owns
  results. A separate package would read the exposures and compute them; it is not started, and the library stays free of it.

Smaller fixes and documentation changes are made as they are found and are in the changelog.

## How releases work

- **A changeset and a changelog entry.** A pull request that changes what a package ships adds a small note under `.changeset/`
  that carries the bump type ([how](.changeset/README.md)), and its entry under `[Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md).
- **A release is a tag.** A maintainer bumps the versions with `pnpm version:packages` on a release branch, cuts the changelog
  section, merges that pull request, and pushes a `v<version>` tag on the merge commit. The release workflow checks the tag
  against the tree, runs every gate, and, once the maintainer approves the `release` environment, publishes the packed
  tarballs and creates the GitHub Release from the changelog section ([`RELEASING.md`](RELEASING.md)).
- **One version for all packages.** `openchameleon`, `@openchameleon/s3` and `@openchameleon/cli` are a fixed group, so a bump to
  any bumps all three to the same version.
- **Below 1.0, a breaking change takes a minor bump.** The public surfaces can still change before 1.0; the changelog says what
  broke.
- **1.0.0 when a production application has switched.** Version 1.0.0 is released when a production application has moved to
  OpenChameleon and run on it. At 1.0.0, `aws-chameleon` is marked deprecated on npm.
- **Releases are published with provenance** through npm trusted publishing from the release workflow, not from a laptop.
