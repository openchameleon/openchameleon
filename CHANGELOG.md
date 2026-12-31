# Changelog

All notable, user-facing changes to OpenChameleon are recorded here, for the three packages together: `openchameleon`,
`@openchameleon/s3` and `@openchameleon/cli`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/). Changes land under **[Unreleased]** and are cut into a version on
release ([`RELEASING.md`](RELEASING.md)); the section for a version is also the text of its GitHub Release. For what the first
release holds and what comes next see [`ROADMAP.md`](ROADMAP.md).

> **Pre-1.0 means the public surfaces can still change.** A breaking change takes a minor bump until 1.0.

## [Unreleased]

## [0.4.0] — 2026-12-31

### Added

- **Notes on an experiment. Before the first change of a note, be sure you will not go back to 0.3.x: removing the notes does not undo it. Move every server and every tool to 0.4.0 first.** A few short texts for people and admin tools (a goal, an owner, a link), never used when serving: `notes` on `createExperiment` and `updateExperiment`, and `--note key=value` and `--clear-notes` on the command line. A change of notes adds no revision and moves nobody, and is recorded in the history as a `notes` entry, which 0.3.x refuses. See [Notes on an experiment](https://github.com/openchameleon/openchameleon/blob/main/packages/openchameleon/README.md#notes-on-an-experiment).
- **Read one instance now.** `await chameleon.refreshInstance(name)` reads that instance's document from the store at once and serves it from then on, for something that cannot wait for the next refresh, such as an email that is sent once. With `{ configVersion }` it asks the store only when another version is held. See [Send something once](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md#send-something-once).
- **Check payloads without serving.** `OpenChameleon.manage(name, { storage, default, validate })` and `chameleon.manage(name, { default, validate })` refuse a payload your code could not show, with `INVALID_PAYLOAD`, when `createExperiment` or `updateExperiment` writes it; the handle is typed by the default or the validate. Either may be given alone. `activateExperiment` and `swapExperiment` check nothing, as before. See [Check payloads on a handle that does not serve](https://github.com/openchameleon/openchameleon/blob/main/packages/openchameleon/README.md#check-payloads-on-a-handle-that-does-not-serve).
- **Hold only some instances.** `create({ instances: ['checkout', 'search'] })` reads, keeps and refreshes only those, with one conditional read for each and no listing; `[]` holds none until `refreshInstance` asks for one, and `releaseInstance(name)` lets one go. For a store with many instances of which each server needs a few. An instance that a server serves but does not hold gets its default, and the log says `INSTANCE_NOT_LOADED` once. See [One instance for each campaign](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md#one-instance-for-each-campaign).
- **`configVersion` on every management result.** `readExperiments()`, every experiment and every write now say which version of the document they belong to: the same hash as in `status()` and in the exposure event, so a writer can tell the servers which one to use.
- **Look now, record later.** `instance.peekVariation(id, options)` answers as `getVariation` does and records nothing. It returns `{ view, exposure, record }`: call `record()` when the user has been shown the variation, or keep `exposure`, which is plain data, and send it from another server. For a help text, a screen that may still decide against showing it, or an email that another server sends. See [Look now, record later](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md#look-now-record-later). The new type is `PeekedVariation`. An object you write yourself and type as `Instance<T>`, a test fake for instance, now needs `peekVariation` too.
- **Move from `aws-chameleon` one instance at a time.** `openchameleon import --only <old instance>` (repeatable) moves some instances of an `aws-chameleon` store and leaves the others for later. The instances named get everything a full import promises, and the same new names; the others are only counted. With `--only`, `--map` adds to the map that is there, and blocks a run that would write one instance into another's document (`NAME_IN_MAP`). A `--from-dir` run may add to a map made from a bucket, so that old data can be repaired in a copy. With `--only`, the advice starts by leaving alone an instance your application already serves from the new store. The migration guide has a section on [moving one instance at a time](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md#moving-one-instance-at-a-time).

### Changed

- The JSON map that `import --map` writes now starts with a `source` field (the old bucket and prefix, or the folder, it was made from) and a `target` field (the store the documents went to).

### Fixed

- When the store answered a server late, an older document could replace a newer one in that server's memory until the next refresh: its own write over a later one of another writer, for example. A server now takes an answer only when it asked for it after the last thing it had learned about the instance. The store was never affected.

## [0.3.1] — 2026-12-28

### Added

- A guide to [sending exposures](https://github.com/openchameleon/openchameleon/blob/main/guide/send-exposures.md): code to copy that sends them in batches, tries again, says what it dropped and finishes at shutdown, for an HTTP address and for a table. The tests run it from the page.

### Fixed

- With the file adapter, a change could be lost when a writer had crashed and left its lock behind and several others arrived together ten seconds later: two of them could both be told that they had written (55 of 943 measured rounds with six processes). Now only one writer breaks such a lock, and the others get a conflict. The S3 adapter has no lock and was never affected.
- When a clock was set back after a writer had crashed, the file adapter refused every change to that document until the clock had caught up. A lock dated 10 seconds or more ahead now counts as left over, as an old one does.
- On Windows, a write with the file adapter failed when the crashed lock it had already moved away could not be deleted yet, for example because a virus scanner had it open. It now succeeds, and a later write removes the file.

## [0.3.0] — 2026-12-28

### Changed

- **Breaking: every experiment assigns users differently.** An experiment now has a `seed`, a random whole number from 0 to 4,294,967,295, in place of its salt, and the seed goes into the hash itself: the bucket is `floor(MurmurHash3(id, seed) * 10000 / 2^32)`. This is assignment algorithm version 2 (`algorithmVersion` 2 in exposure events), with new conformance vectors (`specVersion` 2); version 1 is removed. See [How an id becomes a variation](https://github.com/openchameleon/openchameleon/blob/main/guide/assignment.md).
- **Breaking: documents written by 0.2.0 are refused.** The document format is now 2, so `create()` rejects with `UNKNOWN_FORMAT_VERSION` until each 0.2.0 document is moved out of the store's folder (with `createInBackground` nothing rejects, and those instances serve their defaults).
- **Breaking: `continueFrom` takes no splits.** It copies the earlier experiment's seed and stored split, including one that whole percentages cannot express (such as 50.01 and 49.99). Pass `undefined` for `splits` (leave it out of the CLI's experiment file); giving splits as well is refused with `CONTINUE_FROM_MISMATCH`.
- **Breaking: the `startup` option and the `onStart`, `onRefresh` and `onError` hooks are gone**, with the `Hooks` and `StartInfo` types; the log code `HOOK_FAILED` is now `LISTENER_FAILED`, and its field `hook` is now `event`. What to write instead:
  - `startup: 'fail-fast'`: leave it out. `await OpenChameleon.create(options)` rejects as before.
  - `startup: 'serve-defaults'`: `OpenChameleon.createInBackground(options)`, followed by `await chameleon.waitUntilReady({ timeoutMs: 5000 })` in a `try` if your own startup should wait a while. It serves what loaded: a refused or unread document does not reject, its instance serves its default and records no exposure, and `ready` stays false until everything has loaded.
  - `onStart`: `chameleon.on('ready', listener)`. `onRefresh`: `chameleon.on('refresh', listener)`. `onError`: `chameleon.on('error', listener)`.
- **Breaking: `create()` rejects when a link or a folder has the name of an instance's document**, with `INVALID_DOCUMENT`. It used to start, and that instance served its default. Put the file itself there: a Kubernetes ConfigMap or Secret mount is made of links.
- **Breaking: `openchameleon import` keeps every user in their arm, proves it on every run, and lets nothing go missing quietly.** See [Importing](https://github.com/openchameleon/openchameleon/blob/main/packages/cli/README.md#importing-an-aws-chameleon-bucket).
  - A live experiment arrives **live** (it used to arrive stopped), with the old `hashSeed` (1 when none was stored; any finite number is carried) and the exact bucket counts of the old bounds (50/50 becomes 50.01/49.99). Percentages outside 0 to 100 that sum to 100 are carried instead of being replaced by an equal split, and a table that does not sum to 100 is no longer imported. Translations are taken from what users were served.
  - Every live experiment is compared, from the old store's own JSON, with the finished document: the same arm for every text id of 1 to 256 bytes, and the same payload for the base and every old locale. A longer id now gets the default, and ids your code passed to `aws-chameleon` as numbers all got one arm, which cannot be carried.
  - While any live experiment cannot be carried exactly, nothing is written. The old bucket needs its root `index.json`; an instance it lists and the copy lacks, or an unreadable `archive.json`, stops the run.
  - Running it again is safe: what is already there is `alreadyImported`, and nothing in the new store is changed, stopped or overwritten. A live experiment there that the old store does not serve blocks the run.
  - The dry run and `--apply` share one exit rule: 0 only when everything asked for is carried or already there.
  - New flags: `--check-ids <file>` compares the old arm and payloads with the new ones for your own ids (a UTF-16 file is refused, and it never says `passed` while a live experiment was not compared); `--skip <old instance>[/<old name-id>]` leaves an instance or one experiment out on purpose (of a name-id filed twice, the archived copy alone; a value that names nothing, or two experiments, is a usage error); `--custom-validate <old instance>` is for code that passes its own `validate`.
  - The report ends with a summary of what to do, with the flag to paste, how many live experiments are proven, blocked and left out, and the name of each live one left out. Its exit code is the process's, also when the `--map` files cannot be written. An instance deleted from the old store after an import is not noticed, and stays live in the new store.
  - A `--skip` is offered only for what it leaves out, and a line that takes a live experiment with it names it. A name that is a valid key already keeps it, and the summary lists every renamed instance that had a live experiment. With `--from-dir`, an experiment folder that no index file lists and a symbolic link are warnings, and the run exits 1 until each is dealt with or skipped.
  - Old data past a limit is refused by name, and `--skip` gets the run past it: a file nested more than 100 levels deep, an experiment whose translations would multiply past 500,000 payload values across locales or past 1 MiB, or that does not fit the 1 MiB document, alone or beside what the new store already holds. Such an experiment stops the run only when it is the live one. A locale tag over 35 characters is not carried.
- **Breaking: `openchameleon` no longer exports `resolveVariation`, `assertValidSplitTable`, `N_BUCKETS`, `SplitRange` or `SplitTable`, and `OpenChameleon.manage` no longer takes a `logger`.** Nothing could use them: no call gave you a split table to pass to those functions, and the `logger` was never read. The `logger` of `OpenChameleon.create` stays.
- The migration from `aws-chameleon` is documented as one release on one day ([the guide](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md)).
- A locale tag with an underscore (`en_US`), in a request or a stored overlay, is now read as `en-US`.
- `updateExperiment` accepts a result's `splits` handed back exactly, as unchanged.
- `ageMs` of `CONFIG_STALE` and `staleMs` of `CONFIG_RECOVERED` are measured from the start of the last refresh that fully succeeded.
- `CONFIG_STALE` names the instances that are refused or unread when only some are, also in a new `instances` field.
- `explain` shows the experiment's unit, also in `--json`. `list` and `explain` print a share as `50%`, as `show` does.
- The advice for a document of an earlier release says to create its experiments again under new names, and the message for too many payload values says that archiving old experiments frees room.

### Added

- `OpenChameleon.createInBackground(options)` returns at once and loads in the background; `chameleon.waitUntilReady({ timeoutMs })` resolves once everything the store lists has been loaded, and its error says what is missing; `chameleon.on` and `chameleon.off` add and remove listeners of the `ready`, `change`, `refresh` and `error` events, several per event. A pending wait, a `ready` listener not yet told and a `create()` still loading keep the process running. The first default that `getVariation` serves before everything is loaded logs the new code `NOT_READY`, which is also the `StartupError` code of a `waitUntilReady` that gives up (`CLOSED` when `close()` came first). See [Start when the store is down](https://github.com/openchameleon/openchameleon/blob/main/packages/openchameleon/README.md#start-when-the-store-is-down).
- `maxLocaleValues`, an option of `OpenChameleon.create` and `OpenChameleon.manage`: the most payload values one document may hold across its locales (default 500,000).
- `--default <file.json>` on `openchameleon validate`, `create`, `update` and `explain`: give the value your code passes to `getInstance` as `default`, and a payload a server would refuse is reported before it is written (exit 1, naming the arm, locale, path and kinds, never a value); `explain` says when the user would get the default. Without the flag, `create`, and an `update` that changes a payload, now write one line on standard error saying the payload was not checked. See [Checking against your code's default](https://github.com/openchameleon/openchameleon/blob/main/packages/cli/README.md#checking-against-your-codes-default).
- A [code map](https://github.com/openchameleon/openchameleon/blob/main/guide/code-map.md): every folder and source file, and where to look for a task. The library README's first example now runs as pasted, with no bucket, and shows its output.
- A guide to [results you can trust](https://github.com/openchameleon/openchameleon/blob/main/guide/trustworthy-results.md): the split check, ramping up, repeats, several experiments at once, who is counted and when to stop. The usage guide adds recipes to undo a change or restore a deleted file, to start and stop at a set time and to list the arm for many ids; its recipes that drop repeated exposures now mark an event as done after it is sent, not before.
- A [start and deploy](https://github.com/openchameleon/openchameleon/blob/main/guide/start-and-deploy.md) guide: open the port when the experiments are loaded, health checks, releases, restarts and outages.
- A [limits and scale](https://github.com/openchameleon/openchameleon/blob/main/guide/limits-and-scale.md) guide.
- Log codes `STORE_EMPTY`, `INSTANCE_REMOVED` and `INSTANCE_NOT_FOUND`.
- `chameleon.status()`, from memory: `ready` (true once everything the store lists has been loaded, the rule by which `create()` resolves; it stays true from then on), `lastGoodRefreshAt` (when the last refresh that fully succeeded started) and the `configVersion` of each instance held. It is a new method of the `Chameleon` interface, so a hand-written one, such as a test double, needs it.
- `openchameleon explain <instance> <id>`: which arm an id gets, recording no exposure.
- `openchameleon list` shows each live experiment's split, since when it is live and who made it so (`arms`, `activatedAt` and `activatedBy` with `--json`).
- `OPENCHAMELEON_OPERATOR` names the operator when `--operator` is not given. For scripts: a write that records a history and names nobody now writes one line on standard error, with the same exit code and output; `import` and `delete` write none.

### Performance

- **`getVariation` is faster**, with the same assignments, payloads and exposure events: about 3.5 times for a live experiment with ASCII ids over many instances (more on one instance or with short ids), and about 1.5 times with a requested locale such as `es-MX` or an id that is not ASCII. Other calls take about as long as before (measured side by side on one Apple M3 Pro core), except that a long id whose first non-ASCII character comes late is slower when there is no `onExposure`. One thing to know: the frozen result object is now shared per arm and language until that instance's document changes, and a forced view still makes a new one, so do not use the object's identity to tell calls apart.

### Fixed

- `openchameleon validate` no longer counts the payloads of a `continueFrom` file twice against the size limits.
- `DOCUMENT_TOO_LARGE` says the way out when not even archiving fits and that the CLI is capped at 1 MiB, and the messages for a store, instance or experiment that is not found say what to check.
- **An emptied or wrong store is no longer silent.** A listing with no document, while the server holds one, keeps the last copy of everything and is logged as `STORE_EMPTY`; a startup that finds none warns with the same code. To retire an experiment, deactivate it, wait until every server has refreshed (about 33 seconds with the default interval), then delete the file.
- A document that was read while it was being written, and so refused, is read again at the next refresh. It used to stay refused until its content changed.
- The file adapter works on Windows with several processes on one folder. Windows refuses for a moment to replace a file that is open or to create one that is being deleted; each such call is now made again for about half a second. A write used to fail with `STORAGE_FAILED`, with nothing written.
- `openchameleon update` no longer writes a change and then ends with an unexpected error, when a long payload loses a key named like a built-in method (`toString`).
- A refused state change reads "cannot activate an experiment that is live"; it used to say "a activate is not allowed". The error codes are the same.
- A read that never answers no longer holds back a refresh: at the pass deadline the documents that were read are applied, and the unanswered one keeps its last good copy.
- With the S3 adapter, a body cut short in transit is a failed read, retried at the next refresh, not a refused document.
- A management call given a name on its own where `{ name }` is expected rejects with a `TypeError`.
- `CONFIG_STALE` no longer promises a last good copy to a server that has none, and `ready` no longer turns true because this process wrote a document while the first listing was read.
- `update` with a file that only reorders object keys changes nothing. A refused `OPENCHAMELEON_OPERATOR` is named in the error, and `validate` explains an empty `variations` under `continueFrom` (`CONTINUE_FROM_MISMATCH`).
- The file adapter no longer fails a read, or skips a document for one refresh, when several processes replace that document a few times in a row: it now tries 51 times, not 6.
- The file and S3 adapters answer `failed` for a key that is not a string, and on Windows the file adapter answers `conflict` when it cannot move a stale lock.

### Security

- A locale tag may have at most 35 characters, stored, written or requested.
- The file adapter's `write` answers `failed` for anything at a document's name that is not a regular file, and opening a file never waits on a FIFO.
- The CLI does not print back an unknown command, config path or experiment name that holds `=`, `@` or `://`.
- Stored documents have a tighter limit: by default (the `maxLocaleValues` option) at most 500,000 payload values across locales, counting every object member and array element of each variation's payload, at any depth, times that variation's locale overlays that have keys. A document over it is refused.

### Upgrading from 0.2.0

1. Finish your running experiments.
2. Save each instance's document with the 0.2.0 CLI (`openchameleon show <instance> --json`, which includes the payloads) or a copy of the file, and keep it.
3. Move each 0.2.0 document out of the store's folder. Servers still on 0.2.0 then serve their defaults; the new version would not start while one is there.
4. Upgrade everything that reads or writes the store together: a 0.2.0 reader refuses a new document as newer than it reads.
5. Create the experiments again under new names: the same instance, experiment, arm and id give the same `exposureKey` as before, so your analytics would drop the new exposures as repeats. `openchameleon import` helps only for experiments that came from `aws-chameleon`; it keeps their names, and a live one arrives live, so if it ran on 0.2.0, create a new name with `continueFrom` the imported one and `openchameleon swap <instance> <imported> <new>`. Do the import, the create and the swap before step 4, with the 0.3.0 command line and into a fresh prefix that only the 0.3.0 servers will read: exposures of the imported name carry the 0.2.0 keys, and your analytics would drop them. `continueFrom` cannot reach an experiment in a 0.2.0 document.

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
