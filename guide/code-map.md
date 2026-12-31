# Code map

What every folder of this repository is for and what is in it, file by file, so that somebody who has never opened it can
find the code for a task.

> **Scope:** the source of the three packages, and in one table everything around it. How each part behaves is in the
> README of its folder, linked from each section. **Status:** living; it describes the code it sits beside.
> `pnpm check:docs` fails when a source file is missing from this page or a listed one is gone, except under
> `packages/cli/src/import`, which that folder's README lists.

## Table of contents

- [The packages and their folders](#the-packages-and-their-folders)
- [A request](#a-request)
- [A change](#a-change)
- [openchameleon: the entry](#packagesopenchameleonsrc)
- [openchameleon: api](#packagesopenchameleonsrcapi)
- [openchameleon: runtime](#packagesopenchameleonsrcruntime)
- [openchameleon: core](#packagesopenchameleonsrccore)
- [openchameleon: storage](#packagesopenchameleonsrcstorage)
- [openchameleon: testing](#packagesopenchameleonsrctesting)
- [The S3 adapter](#packagess3src)
- [The CLI: top level](#packagesclisrc)
- [The CLI: commands](#packagesclisrccommands)
- [The CLI: config](#packagesclisrcconfig)
- [The CLI: import](#packagesclisrcimport)
- [Outside the source folders](#outside-the-source-folders)
- [I want to change X](#i-want-to-change-x)

## The packages and their folders

```text
Figure — which folder imports which (measured from the import statements under packages/*/src)

 @openchameleon/cli   packages/cli/src
 ┌──────────────────────────────────────────────┐
 │ (top level) ◄──► commands/  config/  import/ │───────────────┐
 └───────────────────────┬──────────────────────┘               │ storage.ts, import/s3-source.ts
                         │                                      ▼
                         │                        @openchameleon/s3   packages/s3/src
                         │                        ┌──────────────────────────────┐
                         │                        │ adapter, reader, failures    │──► @aws-sdk/client-s3
                         │                        └──────────────┬───────────────┘
                         │ "openchameleon",                      │ "openchameleon/adapter-kit"
                         │ ".../adapter-kit", ".../testing"      │
                         ▼                                       ▼
 openchameleon   packages/openchameleon/src
 ┌───────────────────────────────────────────────────────────────────────────┐
 │ index.ts ──► api/ ──► runtime/ ──► core/      core imports only core      │
 │    │                     │          ▲                                     │
 │    │                     ▼          │                                     │
 │    └───────────────►  storage/ ─────┘                                     │
 │                          ▲                                                │
 │                       testing/                                            │
 └───────────────────────────────────────────────────────────────────────────┘
```

`index.ts` also re-exports a few things straight from `core/`, and the public types from `runtime/types.ts`. The three published entries of `openchameleon` are
`index.ts`, `storage/adapter-kit.ts` and `testing/index.ts`; another package can import nothing else from it.

The words used below: an **instance** is one named part of a product, stored as one JSON **document** (`<name>.json`) that
holds its experiments; an **arm** is one variant of an experiment, the control included, and an **overlay** is what one
language changes in an arm's payload; an **adapter** reads, writes and lists the documents in a store; a **snapshot** is the copy of all
of them that a running server holds in memory; an **exposure** is the event sent when a user is put in an arm. A user's
**bucket** is a slot from 0 to 9,999, and has nothing to do with an S3 bucket.

## A request

```text
Figure — getVariation, from the call to the exposure (expected: read from the code). No I/O anywhere.

 your code: instance.getVariation(id, { locale, force })
   │
   ▼
 runtime/runtime.ts    RuntimeInstance.getVariation: take this instance's current view of the snapshot
   ▼
 runtime/serve.ts      serve
   │   force given?          ─► serveForced: that arm, never an exposure
   │   no live experiment, or one with a payload that failed the check? ─► the default
   ▼
 core/bucket.ts        placeId: check the id and turn it into a bucket from 0 to 9,999
   │   └─ core/hash.ts       MurmurHash3, seeded with the experiment's seed
   │   refused id ─► the default, and a line through runtime/reporter.ts
   ▼
 runtime/serve.ts      the first arm whose range ends above the bucket
   │                   (ranges made at load time: runtime/snapshot.ts with core/splits.ts)
   │   localized: the arm's result for the locale (core/names.ts canonicalizes the tag)
   ▼
 runtime/exposure.ts   build the event, key from core/exposure-key.ts, call your onExposure once
   │                   (peekVariation: hold the event instead, and hand back the record() that calls it)
   ▼
 the result, built and frozen at load time, is returned
```

## A change

```text
Figure — `openchameleon activate <instance> <experiment>`, from the command to every server
         (expected: read from the code)

 cli/bin.ts ─► run.ts            args.ts reads the line, commands/index.ts finds "activate"
 commands/lifecycle.ts           what activate changes, and that it needs a yes
 commands/change.ts  applyChange
   ├─ config/load.ts, storage.ts     which bucket and prefix ─► s3()                     (@openchameleon/s3)
   ├─ pinned-store.ts                read the document once; the plan is made from that copy
   ├─ scratch-store.ts               rehearse the change in memory          (when it will ask, or has --default)
   ├─ prompt.ts, handed in by bin.ts  show the difference and ask                        (skipped with --yes)
   └─ handle.activateExperiment, naming the version that was shown
        │                             the document changed since the plan? ─► plan and ask again
        │                                                             (with --yes: CONFLICT, exit 2)
        ▼
 runtime/management.ts  #change
   ├─ runtime/documents.ts   read the document        ── GetObject ──►  the bucket
   │     └─ core/document.ts    parse and check it
   ├─ core/lifecycle.ts      make the new document (core/history.ts says if the state allows it)
   ├─ core/document.ts       write it out as bytes
   └─ adapter.write          only if the stored version is still that one ── PutObject ──►  the bucket
                             otherwise ConflictError, and nothing is written
        ▼
 every server, at its next refresh (every 30 s by default, spread by 10 % either way)
   runtime/runtime.ts     #refresh
   runtime/pass.ts          one listing ── ListObjectsV2 ──►  read only the documents that changed
                            (with the instances option: no listing, one conditional read of each held one)
   runtime/documents.ts   loadDocument ─► core/document.ts
   runtime/runtime.ts     #swap: the new snapshot replaces the old one in one assignment
     └─ runtime/snapshot.ts   compileInstance: check payloads, merge locales, build the ranges
   the next getVariation reads the new view
```

A change made by the app itself (`instance.activateExperiment`, `chameleon.manage`) starts at `runtime/management.ts`,
and that process serves the new copy at once, without waiting for its refresh (`#remember` in `runtime/runtime.ts`).
`refreshInstance` reads one document between two refreshes (`runtime/runtime.ts`, shared by waiting callers through
`runtime/shared-reads.ts`). When a read and a write or another read overlap, the runtime cannot tell which answer is
newer and asks again or keeps what it holds ([the rule](../packages/openchameleon/src/runtime/README.md#management)).

## `packages/openchameleon/src`

**Job:** the package's main entry. **Never:** hold code; it only re-exports. **Enforced by:** `pnpm api:surface:check`
fails when what it exports differs from the recorded public surface; code that is not exported is left to review. **Imported by:** applications and the CLI, as
`openchameleon`. **Tests:** `tests/runtime/*.types.test.ts` (the public types), and `pnpm smoke` on the built package.
Rules: the [package README](../packages/openchameleon/README.md).

| File       | What it does                                             | Imported by              |
| ---------- | -------------------------------------------------------- | ------------------------ |
| `index.ts` | Exports `OpenChameleon`, `file()`, the errors and types. | the CLI and applications |

## `packages/openchameleon/src/api`

**Job:** the public door, `OpenChameleon.create` and `OpenChameleon.manage`. **Never:** hold logic, so that the runtime
stays testable with a fake clock. **Enforced by:** review; no check reads this. **Tests:**
`tests/runtime/manage-static.test.ts`, `management-seed.test.ts`, `management-concurrency.test.ts`. Rules:
[api README](../packages/openchameleon/src/api/README.md).

| File                | What it does                                                                                  | Imported by |
| ------------------- | --------------------------------------------------------------------------------------------- | ----------- |
| `open-chameleon.ts` | `create` starts the runtime with the real clock; the static `manage` opens one instance only. | `index.ts`  |

## `packages/openchameleon/src/runtime`

**Job:** everything that happens while a program runs: load, refresh, serve, record exposures, manage. **Never:** let
`getVariation` do I/O, throw (except for a `force` that does not resolve) or log an id or a payload. **Enforced by:** the
tests, mainly `get-variation.test.ts`, `exposure.test.ts`, `alert-payload.test.ts` and `hardening.test.ts`, and for the
first also `pnpm lint:arch`: this folder, `api/` and `storage/` (the file adapter aside) may import no file, network or
process module, no npm package and not the file adapter. It does not see a global that needs no import, such as `fetch`; review holds that. **Tests:** `tests/runtime/`, with the helpers in `tests/helpers/`. Rules:
[runtime README](../packages/openchameleon/src/runtime/README.md).

| File               | What it does                                                                                       | Imported by                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `runtime.ts`       | Loads every document, refreshes on a timer, swaps the snapshot, makes instances, answers `status`. | `api/open-chameleon.ts`                                                                                                  |
| `serve.ts`         | The whole of one `getVariation` or `peekVariation`: force, bucket, arm, locale, then the exposure. | `runtime.ts`                                                                                                             |
| `snapshot.ts`      | Turns a document into what a request reads: payloads checked, locales merged, ranges built.        | `runtime.ts`, `serve.ts`, `documents.ts`, `pass.ts`, `payload-check.ts`, `exposure.ts`, `experiment.ts`, `management.ts` |
| `documents.ts`     | Reads and parses one stored document, maps every adapter answer, and limits reads in flight.       | `runtime.ts`, `pass.ts`, `management.ts`                                                                                 |
| `pass.ts`          | One refresh pass: list the store or read the instances asked for, and what that found.             | `runtime.ts`                                                                                                             |
| `management.ts`    | The management calls: read, apply a `core` change, write if unchanged. Also the static `manage`.   | `runtime.ts`, `api/open-chameleon.ts`                                                                                    |
| `payload-check.ts` | How a payload is judged, by `validate` or the default's shape, and which defaults are refused.     | `runtime.ts`, `management.ts`                                                                                            |
| `experiment.ts`    | Turns a stored experiment into what a management call returns (state and times from its history).  | `management.ts`                                                                                                          |
| `exposure.ts`      | Builds the exposure event, calls `onExposure` or holds it, and contains every way it can fail.     | `runtime.ts`, `serve.ts`                                                                                                 |
| `events.ts`        | The listeners behind `chameleon.on`: order, a late `ready`, held errors, a failing listener.       | `runtime.ts`                                                                                                             |
| `reporter.ts`      | The one place a log line leaves, rate limited, to the logger and the `error` event.                | `runtime.ts`, `serve.ts`, `exposure.ts`                                                                                  |
| `staleness.ts`     | Counts refreshes that did not fully succeed and says which staleness line each earns.              | `runtime.ts`                                                                                                             |
| `shared-reads.ts`  | Reads of one instance shared by the callers that wait for them, never one that began too early.    | `runtime.ts`                                                                                                             |
| `clock.ts`         | The clock and random source as types, and the real clock; tests pass their own.                    | `runtime.ts`, `management.ts`, `exposure.ts`, `reporter.ts`                                                              |
| `types.ts`         | The public types (options, results, events) and the log codes with their levels.                   | every file here that needs them, `api/open-chameleon.ts`, `index.ts`                                                     |

## `packages/openchameleon/src/core`

**Job:** the rules, as pure functions over values: the assignment, the stored document and the life of an experiment.
**Never:** do I/O, read a clock, draw a random number, or import anything outside `core/`. **Enforced by:**
`pnpm lint:arch` (imports) and `pnpm lint` (the banned globals); what these miss is listed in
[`eslint.config.js`](../eslint.config.js) and [`.dependency-cruiser.cjs`](../.dependency-cruiser.cjs). **Tests:**
`tests/core/`, and `tests/conformance/` for the assignment. Rules:
[core README](../packages/openchameleon/src/core/README.md).

| File              | What it does                                                                               | Imported by                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `bucket.ts`       | Checks an id (or refuses it) and computes its bucket from a seed.                          | `document.ts`, `lifecycle.ts`, `runtime/serve.ts`                                                        |
| `hash.ts`         | MurmurHash3 x86 32-bit, over bytes or over an ASCII string.                                | `bucket.ts`                                                                                              |
| `splits.ts`       | The 10,000 buckets: percentages to counts, counts to ranges, and the checks on them.       | `bucket.ts`, `document.ts`, `lifecycle.ts`, `runtime/`                                                   |
| `document.ts`     | Parses, checks and writes out the stored document; holds its format version and size cap.  | `lifecycle.ts`, `runtime/`                                                                               |
| `lifecycle.ts`    | Each management change as a function from a document to a new document.                    | `runtime/runtime.ts`, `documents.ts`, `management.ts`                                                    |
| `history.ts`      | History entries, the table of allowed state changes, and replaying a history into a state. | `document.ts`, `lifecycle.ts`, `runtime/snapshot.ts`, `runtime/types.ts`                                 |
| `json.ts`         | Accepts only plain JSON, refuses dangerous keys, freezes it and writes it out.             | `document.ts`, `lifecycle.ts`, `overlay.ts`, `shape.ts`, `index.ts`, `api/`, `runtime/`                  |
| `shape.ts`        | Says whether a payload has the shape of the instance's default.                            | `runtime/payload-check.ts`                                                                               |
| `overlay.ts`      | Merges a locale overlay over an arm's payload.                                             | `document.ts`, `runtime/snapshot.ts`, `management.ts`                                                    |
| `names.ts`        | The rules for names, free text and locale tags.                                            | `document.ts`, `lifecycle.ts`, `runtime/`, `storage/adapter-kit.ts`, `instance-keys.ts`                  |
| `errors.ts`       | Every error class and every error code.                                                    | five files of `core/`, `runtime/runtime.ts`, `management.ts`, `serve.ts`, `payload-check.ts`, `index.ts` |
| `exposure-key.ts` | Builds the key that is the same for every repeat of one exposure.                          | `runtime/snapshot.ts`, `exposure.ts`                                                                     |
| `types.ts`        | The variation key and split range types.                                                   | `splits.ts`, `index.ts`, `runtime/snapshot.ts`                                                           |

## `packages/openchameleon/src/storage`

**Job:** what a store has to offer, the local-folder adapter, and the hash that names a document's content.
**Never:** throw out of an adapter (for a string key), overwrite a document that changed since it was read (how the file
adapter [locks](../packages/openchameleon/src/storage/README.md#a-write-lock-compare-write-rename)), or delete one. **Enforced by:**
the adapter interface has no delete; the conformance suite, run over the file adapter in
`tests/storage/file-adapter.test.ts`, holds the rest. **Tests:** `tests/storage/`. Rules:
[storage README](../packages/openchameleon/src/storage/README.md).

| File                | What it does                                                                     | Imported by                                                          |
| ------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `adapter.ts`        | The adapter interface: read, conditional write, list, and the failure kinds.     | `runtime/`, `adapter-kit.ts`                                         |
| `adapter-kit.ts`    | The `openchameleon/adapter-kit` entry: what an adapter author needs.             | `file-adapter.ts`, `testing/`, the S3 package, the CLI               |
| `file-adapter.ts`   | `file({ dir })`: documents as files in a folder, with lock files and safe reads. | `index.ts`                                                           |
| `instance-keys.ts`  | Instance name to storage key and back, the probe key and the prefix rule.        | `runtime/pass.ts`, `documents.ts`, `management.ts`, `adapter-kit.ts` |
| `config-version.ts` | The SHA-256 of a document's bytes, the `configVersion` in exposures and events.  | `runtime/documents.ts`, `management.ts`, `file-adapter.ts`           |

## `packages/openchameleon/src/testing`

**Job:** the `openchameleon/testing` entry: proof that an adapter meets the interface. **Never:** import a test runner,
or write an instance document from the probe. **Enforced by:** review for the first; `tests/testing/conformance.test.ts`
covers the suite and the probe. **Tests:** `tests/testing/`. Rules:
[testing README](../packages/openchameleon/src/testing/README.md).

| File             | What it does                                                                      | Imported by                              |
| ---------------- | --------------------------------------------------------------------------------- | ---------------------------------------- |
| `index.ts`       | The entry: re-exports the two files below.                                        | the CLI's `init`, adapter authors' tests |
| `conformance.ts` | The named checks every adapter must pass, each on a fresh store.                  | `index.ts`                               |
| `probe.ts`       | The stale-write probe: shows whether a store really refuses an out-of-date write. | `conformance.ts`, `index.ts`             |

## `packages/s3/src`

**Job:** the adapter for Amazon S3 and stores that speak its API. **Never:** write without a condition, delete, create a
bucket, throw from a method or pass an SDK message on. **Enforced by:** `tests/s3-adapter.test.ts` (conditions, errors) and the
conformance suite over an in-memory S3 client in `tests/conformance.test.ts`; for delete and create bucket, only review:
the source imports the get, put and list commands and no other. **Tests:** `packages/s3/tests/`. Rules:
[source README](../packages/s3/src/README.md) and [package README](../packages/s3/README.md).

| File            | What it does                                                                         | Imported by                     |
| --------------- | ------------------------------------------------------------------------------------ | ------------------------------- |
| `index.ts`      | The entry: `s3` and `s3Reader`.                                                      | the CLI and applications        |
| `s3-adapter.ts` | `s3()`: the three calls, the size cap, the client's timeouts and the option checks.  | `index.ts`, `s3-reader.ts`      |
| `s3-reader.ts`  | `s3Reader()`: list and read any key under a prefix, for the import of an old bucket. | `index.ts`                      |
| `failure.ts`    | Turns whatever the SDK throws into one failure kind.                                 | `s3-adapter.ts`, `s3-reader.ts` |

## `packages/cli/src`

**Job:** the `openchameleon` command: turn a command line into library calls and print the answer. This folder holds what
the commands share. **Never:** hold experiment rules (it asks the library), or print stored text without cleaning it.
**Enforced by:** `tests/output-safety.test.ts`, `tests/commands/list.test.ts` and `show.test.ts` for the second; review for
the first. **Tests:**
`packages/cli/tests/*.test.ts`. Rules: [CLI README](../packages/cli/README.md) and
[commands README](../packages/cli/src/commands/README.md).

| File                 | What it does                                                                        | Imported by                                                                         |
| -------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `bin.ts`             | The executable: calls `run` with the real streams and terminal.                     | nothing: it is the package's binary                                                 |
| `index.ts`           | The package entry: `run` and its types.                                             | programs that run the CLI from code                                                 |
| `run.ts`             | Reads the line, runs the command, prints the result or the error, returns the code. | `bin.ts`, `index.ts`                                                                |
| `args.ts`            | The flags, read with Node's own parser.                                             | `run.ts`, `config/load.ts`, `commands/`                                             |
| `usage.ts`           | The `--help` text.                                                                  | `run.ts`                                                                            |
| `version.ts`         | The package's version.                                                              | `run.ts`                                                                            |
| `io.ts`              | Everything `run` takes from outside: streams, folder, prompt, test doubles.         | `run.ts`, `index.ts`, `commands/command.ts`                                         |
| `prompt.ts`          | Asks one question on a terminal.                                                    | `bin.ts`                                                                            |
| `errors.ts`          | The exit codes, and any thrown value as a failure to print.                         | `run.ts`, `args.ts`, `experiment-file.ts`, `config/load.ts`, `commands/`, `import/` |
| `text.ts`            | Makes text safe to print; JSON and column output.                                   | `run.ts`, `commands/`, `import/`, `config/load.ts`                                  |
| `experiment-file.ts` | Reads and shape-checks the experiment and update files.                             | `commands/`, `default-check.ts`                                                     |
| `default-check.ts`   | `--default`: the library's own check of a payload, on a throwaway instance.         | `commands/`                                                                         |
| `shape-mismatch.ts`  | Words a refused payload: arm, locale, path and two kinds, never a value.            | `default-check.ts`, `commands/change.ts`, `explain.ts`, `import/plan.ts`            |
| `storage.ts`         | Builds the S3 adapter for the chosen bucket and prefix.                             | `run.ts`                                                                            |
| `pinned-store.ts`    | Reads a document once and replays it, so what was shown is what gets written over.  | `commands/change.ts`, `document.ts`                                                 |
| `scratch-store.ts`   | An in-memory store, thrown away, so the library itself can check a change.          | `commands/`, `import/`, `default-check.ts`                                          |

## `packages/cli/src/commands`

**Job:** one file per command or family of commands, and what they share. **Never:** change what a live
experiment serves, or delete, without a yes (a new label asks nothing), or let `explain` record anything. **Enforced by:** `tests/commands/confirmation.test.ts` and
`explain.test.ts`. **Imported by:** `run.ts` (the table) and `usage.ts` (the `Command` type). **Tests:**
`tests/commands/`. Rules: [commands README](../packages/cli/src/commands/README.md).

| File           | What it does                                                                        | Imported by                                                    |
| -------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `index.ts`     | The table of commands, in the order help lists them.                                | `run.ts`                                                       |
| `command.ts`   | What a command is given and what it returns.                                        | `run.ts`, `usage.ts`, every command                            |
| `change.ts`    | The shared write flow: read once, plan, rehearse, ask, write, ask again if changed. | `create.ts`, `update.ts`, `swap.ts`, `lifecycle.ts`, `show.ts` |
| `create.ts`    | `create`: a new draft from a file.                                                  | `index.ts`                                                     |
| `update.ts`    | `update`: payloads, overlays, a draft's split, or the label and notes.              | `index.ts`                                                     |
| `lifecycle.ts` | `activate`, `deactivate`, `archive`, `unarchive`, `delete`.                         | `index.ts`                                                     |
| `swap.ts`      | `swap`: stop one and start another in one write.                                    | `index.ts`                                                     |
| `list.ts`      | `list`: every instance and its live experiment.                                     | `index.ts`                                                     |
| `show.ts`      | `show`: an instance's experiments, filtered, or the stored document.                | `index.ts`                                                     |
| `explain.ts`   | `explain`: which arm an id gets.                                                    | `index.ts`                                                     |
| `validate.ts`  | `validate`: check a file without a store.                                           | `index.ts`                                                     |
| `init.ts`      | `init`: run the stale-write probe against the store.                                | `index.ts`                                                     |
| `import.ts`    | `import`: read an `aws-chameleon` store, convert, build, write and report.          | `index.ts`                                                     |
| `document.ts`  | One read of an instance's document, for the commands that only read it.             | `show.ts`, `explain.ts`                                        |
| `live.ts`      | How a live experiment's split, time and operator are printed.                       | `list.ts`, `show.ts`, `explain.ts`                             |

## `packages/cli/src/config`

**Job:** work out which bucket and prefix a command talks to, from the config file and the flags. **Never:** accept a
credential, in the file or in an endpoint. **Enforced by:** `tests/config/load.test.ts`. **Tests:** `tests/config/`.
Rules: [config README](../packages/cli/src/config/README.md).

| File      | What it does                                                                       | Imported by                                                                                                     |
| --------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `load.ts` | Reads `openchameleon.config.json` and the flags into a target, refusing bad input. | `run.ts`, `io.ts`, `storage.ts`, `index.ts`, `commands/command.ts`, `commands/import.ts`, `import/s3-source.ts` |

## `packages/cli/src/import`

**Job:** read an `aws-chameleon` store and translate its experiments for `commands/import.ts`, which drives it. **Never:**
write to or delete from the old store. **Enforced by:** the old store is only reachable as list and read (a local folder,
or `s3Reader`, which has no write). **Imported by:** `commands/import.ts` and `io.ts`;
`default-check.ts` and `shape-mismatch.ts` reuse a few of its helpers. **Tests:** `tests/import/` and
`tests/commands/import*.test.ts`. This folder is one entry on this page: its
[README](../packages/cli/src/import/README.md) lists its files, how they connect, the rules and the errors.

## Outside the source folders

| Folder                 | What it is for                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `packages/*/tests/`    | Each package's tests, in folders that mostly mirror `src/`.                                                                 |
| `packages/s3/scripts/` | The run of the conformance suite against a real S3-compatible store in Docker ([README](../packages/s3/scripts/README.md)). |
| `scripts/`             | Build, release, benchmark and smoke scripts ([README](../scripts/README.md)).                                               |
| `scripts/checks/`      | The checks behind `pnpm check`, this page's included ([README](../scripts/checks/README.md)).                               |
| `tests/scripts/`       | Tests of those scripts and of the release setup.                                                                            |
| `api-surface/`         | The recorded public type signatures ([README](../api-surface/README.md)).                                                   |
| `guide/`               | The guides ([index](README.md)).                                                                                            |
| `.changeset/`          | Version-bump notes waiting for the next release ([README](../.changeset/README.md)).                                        |
| `.github/`             | CI, release and repository settings files ([README](../.github/workflows/README.md)).                                       |
| `.husky/`              | The git hooks ([README](../.husky/README.md)).                                                                              |

## I want to change X

Paths are under `packages/`. Change the folder's README and tests in the same pull request
([CONTRIBUTING](../CONTRIBUTING.md)).

| I want to change                                  | Look at                                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| how an id becomes an arm                          | `openchameleon/src/core/bucket.ts`, `hash.ts`, `splits.ts`; it is a breaking change to the [specification](assignment.md) and its vectors                                                                                                                                |
| what the stored document holds                    | `openchameleon/src/core/document.ts` and `lifecycle.ts`; to reach a caller, also `runtime/types.ts`, `runtime/management.ts` and `runtime/experiment.ts`, and `cli/src/experiment-file.ts` for the CLI's files; a new format version makes older readers refuse the file |
| a management call                                 | `openchameleon/src/runtime/management.ts`, `core/lifecycle.ts` (the rule), `runtime/types.ts` (its signature); run `pnpm api:surface`                                                                                                                                    |
| which state changes are allowed                   | `openchameleon/src/core/history.ts` (the table), `lifecycle.ts`, then `cli/src/commands/lifecycle.ts`                                                                                                                                                                    |
| what `getVariation` returns, locales, force       | `openchameleon/src/runtime/serve.ts`, `snapshot.ts`, and `types.ts`                                                                                                                                                                                                      |
| a field of the exposure event                     | `openchameleon/src/runtime/types.ts` (`ExposureEvent`), `exposure.ts`; run `pnpm api:surface`                                                                                                                                                                            |
| startup, refresh, or what a failed store does     | `openchameleon/src/runtime/runtime.ts`, `pass.ts`, `events.ts`, `documents.ts`, `staleness.ts`                                                                                                                                                                           |
| `refreshInstance`, `releaseInstance`, `instances` | `openchameleon/src/runtime/runtime.ts`, `pass.ts` (`readAsked`), `shared-reads.ts`                                                                                                                                                                                       |
| what a write checks the payload against           | `openchameleon/src/runtime/payload-check.ts`, `management.ts`; `cli/src/default-check.ts` for `--default`                                                                                                                                                                |
| a log line or a log code                          | `openchameleon/src/runtime/types.ts` (`LOG_LEVELS`), the file that emits it, `reporter.ts` for delivery, and the [API reference](api-reference.md)                                                                                                                       |
| an error code or an exit code                     | `openchameleon/src/core/errors.ts`, `cli/src/errors.ts`, and the [API reference](api-reference.md)                                                                                                                                                                       |
| a CLI command or flag                             | `cli/src/commands/` (and `commands/index.ts`), `args.ts`, `run.ts`, `usage.ts`                                                                                                                                                                                           |
| what `import` converts, `--only`, the map         | `cli/src/import/` ([its README](../packages/cli/src/import/README.md)): `only.ts`, `wording.ts`, `map-model.ts`, `map.ts`; `commands/import.ts`                                                                                                                          |
| support for another store                         | a new package shaped like `s3/`, against `openchameleon/src/storage/adapter.ts`, proven with `openchameleon/src/testing/conformance.ts`                                                                                                                                  |
