# Changelog

All notable, user-facing changes to OpenChameleon are recorded here, for the three packages together: `openchameleon`,
`@openchameleon/s3` and `@openchameleon/cli`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/). Changes land under **[Unreleased]** and are cut into a version on
release ([`RELEASING.md`](RELEASING.md)); the section for a version is also the text of its GitHub Release. For what the first
release holds and what comes next see [`ROADMAP.md`](ROADMAP.md).

> **Pre-1.0 means the public surfaces can still change.** A breaking change takes a minor bump until 1.0.

## [Unreleased]

### Changed

- **Breaking: `openchameleon import` keeps every user in their arm, proves it on every run, and lets nothing go missing quietly.** See [Importing](https://github.com/openchameleon/openchameleon/blob/main/packages/cli/README.md#importing-an-aws-chameleon-bucket).
  - A live experiment arrives **live** (it used to arrive stopped), with the old `hashSeed` (1 when none was stored; any finite number is carried) and the exact bucket counts of the old bounds (50/50 becomes 50.01/49.99). Percentages outside 0 to 100 that sum to 100 are carried instead of being replaced by an equal split, and a table that does not sum to 100 is no longer imported. Translations are taken from what users were served.
  - Every live experiment is compared, from the old store's own JSON, with the finished document: the same arm for every text id of 1 to 256 bytes, and the same payload for the base and every old locale. A longer id now gets the default, and ids your code passed to `aws-chameleon` as numbers all got one arm, which cannot be carried.
  - While any live experiment cannot be carried exactly, nothing is written. The old bucket needs its root `index.json`; an instance it lists and the copy lacks, or an unreadable `archive.json`, stops the run.
  - Running it again is safe: what is already there is `alreadyImported`, and nothing in the new store is changed, stopped or overwritten. A live experiment there that the old store does not serve blocks the run.
  - The dry run and `--apply` share one exit rule: 0 only when everything asked for is carried or already there.
  - New flags: `--check-ids <file>` compares the old arm and payloads with the new ones for your own ids (a UTF-16 file is refused, and it never says `passed` while a live experiment was not compared); `--skip <old instance>[/<old name-id>]` leaves an instance or one experiment out on purpose (of a name-id filed twice, the archived copy alone; a value that names nothing is a usage error, as for `--custom-validate`); `--custom-validate <old instance>` is for code that passes its own `validate`.
  - The report ends with a summary of what to do, with the flag to paste, how many live experiments are proven, blocked and left out, and the name of each live one left out. Its exit code is the process's, also when the `--map` files cannot be written. An instance deleted from the old store after an import is not noticed, and stays live in the new store.
- A locale tag with an underscore (`en_US`), in a request or a stored overlay, is now read as `en-US`.
- **Breaking: every experiment assigns users differently.** An experiment now has a `seed`, a random whole number from 0 to 4,294,967,295, in place of its salt, and the seed goes into the hash itself: the bucket is `floor(MurmurHash3(id, seed) * 10000 / 2^32)`. This is assignment algorithm version 2 (`algorithmVersion` 2 in exposure events), with new conformance vectors (`specVersion` 2); version 1 is removed. See [How an id becomes a variation](https://github.com/openchameleon/openchameleon/blob/main/guide/assignment.md).
- **Breaking: documents written by 0.2.0 are refused.** The document format is now 2, so `create()` rejects with `UNKNOWN_FORMAT_VERSION`, also with `startup: 'serve-defaults'`, until each 0.2.0 document is moved out of the store's folder.
- **Breaking: `continueFrom` takes no splits.** It copies the earlier experiment's seed and stored split, including one that whole percentages cannot express (such as 50.01 and 49.99). Pass `undefined` for `splits` (leave it out of the CLI's experiment file); giving splits as well is refused with `CONTINUE_FROM_MISMATCH`.
- `updateExperiment` accepts a result's `splits` handed back exactly, as unchanged.

### Upgrading from 0.2.0

1. Finish your running experiments.
2. Save each instance's document with the 0.2.0 CLI (`openchameleon show <instance> --json`, which includes the payloads) or a copy of the file, and keep it.
3. Move each 0.2.0 document out of the store's folder. Servers still on 0.2.0 then serve their defaults; the new version would not start while one is there.
4. Upgrade everything that reads or writes the store together: a 0.2.0 reader refuses a new document as newer than it reads.
5. Create the experiments again under new names: the same instance, experiment, arm and id give the same `exposureKey` as before, so your analytics would drop the new exposures as repeats. `openchameleon import` helps only for experiments that came from `aws-chameleon`; it keeps their names, so if one ran on 0.2.0, create a new name with `continueFrom` the imported one and activate that. `continueFrom` cannot reach an experiment in a 0.2.0 document.

## [0.2.0] — 2026-12-08

### Added

- **Apply a change only if the document has not moved.** Every management write now takes an optional `expectedVersion` in its options: the version of the document you worked from. If the stored document is no longer that version, the call is refused as `CONFLICT` and writes nothing. A new `readExperiments()` on every management handle returns every experiment in every state together with that `version` from one read, so a caller can show a person a version and apply the change only if it is still that version. A call without the option behaves exactly as before. See [Manage experiments from code](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md#7-create-and-activate-an-experiment).

### Changed

- **The command line states the version it showed.** Every write command, `create` included, now names the document version it read as `expectedVersion`, instead of relying on how the library reads and writes. What a person sees is unchanged: with `--yes`, `--json` or no terminal a rival change between read and write is refused with `CONFLICT` (exit 2, nothing applied), and in a terminal the new diff is shown and asked again.
- **`@openchameleon/s3`** depends on `@aws-sdk/client-s3` `^3.1179.0` (was `^3.1178.0`); an app that passes its own
  `S3Client` installs a version in that range.

### Fixed

- **The package READMEs** state the most `refreshIntervalMs` accepts (715,827,882 ms, about 8 days, above which `create`
  rejects with a `RangeError`), list the import report's `LIFECYCLE_REFUSED` and `NOT_ATTEMPTED` codes, and name the
  exported type `Target` of `@openchameleon/cli`.

## [0.1.0] — 2026-12-04

### Added

First release of OpenChameleon, for Node.js 22 or later: an open-source, server-side A/B/n experimentation library, an Amazon S3
storage adapter and a command line tool. The three packages are released together at one version.

**`openchameleon`, the library.** Experiment configuration lives in storage you own, every server keeps it in memory, and
`getVariation(id)` answers synchronously on the request path with no network call.

- **Deterministic assignment.** A user's id, a salt per experiment and a split table decide the variation, the same on every server. The method is specified, with test vectors, in the [assignment guide](https://github.com/openchameleon/openchameleon/blob/main/guide/assignment.md).
- **Name the part under test, not the experiment.** `OpenChameleon.create` loads the experiment files and re-reads them on a timer. Your code calls `getInstance('paywall', { default })` and gets a typed, frozen payload, so experiments change without a deploy. Locale overlays and a QA `force` are supported.
- **Exposures with a key to drop repeats.** `onExposure` is called when a user is put in a variation and shown it, and every repeat of the same exposure carries the same key, so your pipeline can drop duplicates.
- **Manage experiments from code.** Create, update, activate, deactivate, swap, archive and delete experiments with compare-and-set writes, so two people changing one instance cannot overwrite each other. `OpenChameleon.manage` serves scripts and CI.
- **Pluggable storage.** `file()` keeps documents in a folder, `openchameleon/adapter-kit` is for writing a storage adapter, and `openchameleon/testing` is the conformance suite every adapter must pass. For Amazon S3 use `@openchameleon/s3`.
- **Startup choices and hooks.** Fail fast or serve defaults when the store is down at startup, and hook into start, refresh and error events.

It is not a drop-in upgrade from `aws-chameleon`: the API, storage layout and hashing are new. See the [README](https://github.com/openchameleon/openchameleon/blob/main/README.md), the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md) and the [migration guide](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md). The public surface may still change in a minor release before 1.0.

**`@openchameleon/s3`, the Amazon S3 storage adapter.** `s3({ bucket, prefix })` reads and writes your experiment configuration in a bucket you own, and sends a condition with every write so two people changing the same instance cannot silently overwrite each other. It works with S3-compatible stores such as R2 and MinIO through `endpoint`, takes your own `S3Client`, and can require a bucket owner with `expectedBucketOwner`. It depends on `@aws-sdk/client-s3` `^3.1178.0`; an app that passes its own `S3Client` installs a version in that range. Nothing is sent to AWS until a method is called. See the [package README](https://github.com/openchameleon/openchameleon/blob/main/packages/s3/README.md) and the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md).

**`@openchameleon/cli`, the command line.** The `openchameleon` command works on the experiments in your S3 or S3-compatible store from a terminal, a script or a CI job:

- `init` checks that the store is reachable and honours conditional writes. It writes one small probe object, `.openchameleon-init`, and touches no experiment.
- `list`, `show` and `validate` read, and write nothing. `show <instance>` prints every experiment; `--state <live|draft|stopped|archived>` and `--search <text>` (name or label, any case) filter them, and `show <instance> <experiment>` prints one. With `--json`, a name or a filter prints the stored document with its `experiments` list narrowed to the matches.
- `create`, `update`, `activate`, `deactivate`, `archive`, `unarchive`, `delete` and `swap` change experiments, each as one safe write.
- `import` moves an `aws-chameleon` bucket over: it reads the old bucket without ever changing it, converts and validates the experiments, and reports what it would create. It writes to your new store only with `--apply`; `--map` saves a local map of old names to new.

Configuration comes from `openchameleon.config.json` or flags, and never holds credentials. See the [package README](https://github.com/openchameleon/openchameleon/blob/main/packages/cli/README.md), the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md) and the [migration guide](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md).
