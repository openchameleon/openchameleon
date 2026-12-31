# OpenChameleon API reference

> **Purpose:** one index of the whole public surface of OpenChameleon: every export of every package, the options each call
> accepts, the command line, every error code and log code, and the environment variables. Look a name up here, then follow
> its link to the package README that explains it.
> **Scope:** what each package exports and accepts, in one line per item. The package READMEs hold the detail and the worked
> examples: [`openchameleon`](../packages/openchameleon/README.md), [`@openchameleon/s3`](../packages/s3/README.md) and
> [`@openchameleon/cli`](../packages/cli/README.md). Where this page and a README seem to differ, the code is the truth;
> please [open an issue](https://github.com/openchameleon/openchameleon/issues).
> **Status:** release 0.4.0. Public surfaces may still change in a minor release before 1.0. This page is
> written by hand from the packages' entry points. A check fails when an export, a code or a flag is missing here; what the
> page says about one is not checked.

## Table of contents

- [The packages and their entry points](#the-packages-and-their-entry-points)
- [`openchameleon`](#openchameleon)
  - [Runtime](#runtime)
  - [Options of `create`](#options-of-create)
  - [Options of the static `manage`](#options-of-the-static-manage)
  - [The `Chameleon` calls](#the-chameleon-calls)
  - [Options of `getInstance` and `getVariation`](#options-of-getinstance-and-getvariation)
  - [Management calls](#management-calls)
  - [Options of the management calls](#options-of-the-management-calls)
  - [Events](#events)
  - [The file adapter](#the-file-adapter)
  - [Errors](#errors)
  - [Types](#types)
- [`openchameleon/adapter-kit`](#openchameleonadapter-kit)
- [`openchameleon/testing`](#openchameleontesting)
- [`@openchameleon/s3`](#openchameleons3)
- [`@openchameleon/cli`](#openchameleoncli)
  - [Programmatic exports](#programmatic-exports)
  - [Config file](#config-file)
  - [Commands](#commands)
  - [Options](#options)
  - [Exit codes](#exit-codes)
  - [Error codes the command line prints](#error-codes-the-command-line-prints)
  - [Codes in an import report](#codes-in-an-import-report)
- [Log codes](#log-codes)
- [Error codes](#error-codes)
- [Environment variables](#environment-variables)

## The packages and their entry points

| Package              | Entry point                 | What it holds                                                                            | Detail in                                                                                       |
| -------------------- | --------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `openchameleon`      | `openchameleon`             | the runtime, the management calls, the file adapter, the errors                          | [README](../packages/openchameleon/README.md)                                                   |
| `openchameleon`      | `openchameleon/adapter-kit` | what someone writing a storage adapter imports                                           | [README](../packages/openchameleon/README.md#openchameleonadapter-kit-and-openchameleontesting) |
| `openchameleon`      | `openchameleon/testing`     | the adapter conformance checks and the stale-write probe                                 | [README](../packages/openchameleon/README.md#openchameleonadapter-kit-and-openchameleontesting) |
| `@openchameleon/s3`  | `@openchameleon/s3`         | the Amazon S3 storage adapter and a read-only reader                                     | [README](../packages/s3/README.md)                                                              |
| `@openchameleon/cli` | `@openchameleon/cli`        | `run`, the function the command line calls, and two types                                | [README](../packages/cli/README.md#use-from-code)                                               |
| `@openchameleon/cli` | the `openchameleon` command | the command line: every command is under [`@openchameleon/cli`](#openchameleoncli) below | [README](../packages/cli/README.md)                                                             |

Each entry point ships ESM and CommonJS builds with their types. These are the only entry points: a deep import such as
`openchameleon/dist/...` is not public.

## `openchameleon`

### Runtime

| Export                                      | Kind     | What it is                                                                                                                                                               | Detail                                                                                           |
| ------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `OpenChameleon`                             | constant | an object with three functions, `create`, `createInBackground` and `manage`; importing the package does nothing until one is called                                      | [create](../packages/openchameleon/README.md#start-the-library-openchameleoncreate)              |
| `OpenChameleon.create(options)`             | function | loads every instance's document, starts the refresh timer and resolves to a `Chameleon`; rejects with a `StartupError` when the store cannot be read                     | [create](../packages/openchameleon/README.md#start-the-library-openchameleoncreate)              |
| `OpenChameleon.createInBackground(options)` | function | returns a `Chameleon` at once and loads in the background; throws only for invalid options                                                                               | [start when the store is down](../packages/openchameleon/README.md#start-when-the-store-is-down) |
| `OpenChameleon.manage(name, options)`       | function | resolves to a `ManagementHandle` for one instance, for code that does not serve (the command line, scripts, CI); reads only that instance, starts no timer, logs nothing | [Manage experiments](../packages/openchameleon/README.md#manage-experiments)                     |

### Options of `create`

Both take a `CreateOptions`. A missing `storage` is a `TypeError`, and an out-of-range number is a `RangeError`: `create`
rejects with them, and `createInBackground` throws them.

| Option              | Type                                | Default           | What it does                                                                                                                                                                  |
| ------------------- | ----------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`           | `IStorageAdapter`                   | required          | where the documents live: `file({ dir })`, `s3(...)` or your own adapter                                                                                                      |
| `onExposure`        | `(event: ExposureEvent) => unknown` | none              | called when a user is put in a variation and shown it; without it a `EXPOSURES_NOT_RECORDED` warning is logged at startup                                                     |
| `logger`            | `Logger`                            | the console       | an object with `info`, `warn` and `error` methods, each called with a message and one fields object                                                                           |
| `instances`         | `readonly string[]`                 | every instance    | the instances to hold: only their documents are read, with no listing; `[]` holds none until `refreshInstance` asks for one                                                   |
| `refreshIntervalMs` | `number`                            | `30000`           | how often the store is re-read, in milliseconds; a positive integer of at most 715,827,882 (about 8 days), or `create` rejects with a `RangeError`                            |
| `maxDocumentBytes`  | `number`                            | `1048576` (1 MiB) | the largest document read or written, in bytes; a positive integer, or `create` rejects with a `RangeError`                                                                   |
| `maxLocaleValues`   | `number`                            | `500000`          | the most payload values one document may hold across its locales; a positive integer, or `create` rejects with a `RangeError`; the same on every server and tool of one store |

Detail: [Start the library](../packages/openchameleon/README.md#start-the-library-openchameleoncreate) and
[Start when the store is down](../packages/openchameleon/README.md#start-when-the-store-is-down).

### Options of the static `manage`

`OpenChameleon.manage(name, options)` takes a `ManageOptions`.

| Option             | Type                                 | Default           | What it does                                                                        |
| ------------------ | ------------------------------------ | ----------------- | ----------------------------------------------------------------------------------- |
| `storage`          | `IStorageAdapter`                    | required          | where the documents live                                                            |
| `maxDocumentBytes` | `number`                             | `1048576` (1 MiB) | the largest document read or written, in bytes                                      |
| `maxLocaleValues`  | `number`                             | `500000`          | the most payload values one document may hold across its locales                    |
| `default`          | `T`                                  | none              | what `getInstance` calls `default`: written payloads must have its shape            |
| `validate`         | `(payload: unknown) => payload is T` | none              | your own check, which replaces the shape check; it may be given without a `default` |

With a `default` or a `validate`, `createExperiment` and `updateExperiment` refuse a payload that fails it
(`INVALID_PAYLOAD`), and the handle's payloads are typed by it. `activateExperiment` and `swapExperiment`
check no payload on any handle. Detail:
[Check payloads on a handle that does not serve](../packages/openchameleon/README.md#check-payloads-on-a-handle-that-does-not-serve).

### The `Chameleon` calls

What `create` resolves to and `createInBackground` returns.

| Call                              | Kind   | What it does                                                                                                                                                                                                                                                                                                      | Detail                                                                                           |
| --------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `getInstance(name, options)`      | method | the instance called `name`, with the default you give; the same instance every time for the same default                                                                                                                                                                                                          | [getInstance](../packages/openchameleon/README.md#name-the-part-under-test-getinstance)          |
| `manage(name, options?)`          | method | the management calls for an instance with no `getVariation`; a `default` or `validate` in `options` checks the payloads written through it; with neither, they are not checked                                                                                                                                    | [Manage experiments](../packages/openchameleon/README.md#manage-experiments)                     |
| `getAllInstances()`               | method | the name of every instance held, in alphabetical order: every one in the store, unless the `instances` option names some                                                                                                                                                                                          | [The other calls](../packages/openchameleon/README.md#the-other-chameleon-calls-and-close)       |
| `getActiveInstances()`            | method | the name of every instance held whose document has a live experiment, in alphabetical order                                                                                                                                                                                                                       | [The other calls](../packages/openchameleon/README.md#the-other-chameleon-calls-and-close)       |
| `status()`                        | method | `ready` (true, and then for good, once everything the store lists has been loaded; an empty store counts), `lastGoodRefreshAt` and each held instance's `configVersion`, from memory; never throws, also after `close()`                                                                                          | [status](../packages/openchameleon/README.md#what-this-server-holds-status)                      |
| `waitUntilReady(options?)`        | method | resolves when `status().ready` is true; with `{ timeoutMs }` rejects with `StartupError` `NOT_READY` after that long, and loading goes on; `close()` before ready rejects it with `CLOSED`; the message says what is missing                                                                                      | [start when the store is down](../packages/openchameleon/README.md#start-when-the-store-is-down) |
| `refreshInstance(name, options?)` | method | reads one instance's document from the store now and serves it from then on; resolves to `{ configVersion }`, `null` when there is no document; with `{ configVersion }` reads only when another version is held; rejects with `STORAGE_FAILED`, or `CLOSED` after `close()` unless the version asked for is held | [refreshInstance](../packages/openchameleon/README.md#read-one-instance-now-refreshinstance)     |
| `releaseInstance(name)`           | method | stops holding an instance, with the `instances` option; what `getInstance` returned for it serves its default from then on; without the option a `TypeError`                                                                                                                                                      | [Hold only some instances](../packages/openchameleon/README.md#hold-only-some-instances)         |
| `on(event, listener)`             | method | adds a listener for an event; returns the object                                                                                                                                                                                                                                                                  | [Events](#events)                                                                                |
| `off(event, listener)`            | method | removes it; returns the object                                                                                                                                                                                                                                                                                    | [Events](#events)                                                                                |
| `close()`                         | method | stops the refresh loop and every event; safe to call twice; returns a promise                                                                                                                                                                                                                                     | [The other calls](../packages/openchameleon/README.md#the-other-chameleon-calls-and-close)       |

An `Instance` (from `getInstance`) has everything in [Management calls](#management-calls) and these:

| Member                        | Kind     | What it does                                                                                                                                                  |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                        | property | the instance's name                                                                                                                                           |
| `default`                     | property | the default, as a deep-frozen copy of what `getInstance` was given                                                                                            |
| `getVariation(id, options?)`  | method   | the payload for this user, as a `Variation`: synchronous, in memory, never `null`; throws only for a `force` that names nothing servable (`FORCE_UNRESOLVED`) |
| `peekVariation(id, options?)` | method   | as `getVariation`, but records nothing: returns `{ view, exposure, record }`, a `PeekedVariation` ([Look now, record later](usage.md#look-now-record-later))  |

Detail: [Serve a user](../packages/openchameleon/README.md#serve-a-user-getvariation) and
[`peekVariation`](../packages/openchameleon/README.md#look-now-record-later-peekvariation). The options of
`getVariation` below are also those of `peekVariation`.

### Options of `getInstance` and `getVariation`

| Call           | Option     | Type                                        | Default  | What it does                                                                                                                                                  |
| -------------- | ---------- | ------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getInstance`  | `default`  | `T`                                         | required | the payload served when no experiment is live; its shape is the shape every stored payload must have                                                          |
| `getInstance`  | `validate` | `(payload: unknown) => payload is T`        | none     | your own check in place of the shape check; it must return exactly `true` for an acceptable payload, the default must pass it, and throwing counts as failing |
| `getVariation` | `id`       | `string` or `number` (the first argument)   | required | the unit's id; one that cannot be bucketed serves the default and logs `INVALID_ID`                                                                           |
| `getVariation` | `locale`   | `string`, `null` or absent                  | none     | a locale tag such as `es-MX` (`es_MX` is read the same); a tag longer than 35 characters is treated as no locale                                              |
| `getVariation` | `force`    | `{ experiment: string, variation: string }` | none     | a QA override: serve this variation of this experiment, in any state a server holds; never an exposure                                                        |

### Management calls

On every `Instance`, on `chameleon.manage(name)` and on the handle the static `manage` resolves to (a `ManagementHandle`).
Each change reads the document from the store, then writes it back with a compare-and-set, and resolves to the new state or
rejects with a typed error. Every `Experiment` a call returns, those in `readExperiments()` and in `Swapped` included, carries
`configVersion`, the SHA-256 of the document it was read from or that the write left: hand it to `refreshInstance`.
Detail: [Manage experiments](../packages/openchameleon/README.md#manage-experiments).

| Call                                                            | Resolves to                | What it does                                                                                                                                                                    |
| --------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createExperiment(spec, control, variations, splits, options?)` | `Experiment`               | adds a draft at revision 1; the first one on an instance creates its document                                                                                                   |
| `updateExperiment(ref, changes, options?)`                      | `Experiment`               | changes payloads or overlays (a new revision), a never-live draft's arms and splits, or the label and notes alone                                                               |
| `activateExperiment(ref, options?)`                             | `Experiment`               | makes a draft or stopped experiment live; refused while another is live                                                                                                         |
| `deactivateExperiment(ref, options?)`                           | `Experiment`               | stops the live experiment; users get the default                                                                                                                                |
| `swapExperiment(from, to, options?)`                            | `Swapped`                  | stops `from` and makes `to` live in one write, so no moment serves the default                                                                                                  |
| `archiveExperiment(ref, options?)`                              | `Experiment`               | archives a draft or stopped experiment                                                                                                                                          |
| `unarchiveExperiment(ref, options?)`                            | `Experiment`               | brings an archived experiment back as stopped                                                                                                                                   |
| `deleteExperiment(ref, options?)`                               | `Experiment`               | removes an archived experiment, history included; resolves to it as it was                                                                                                      |
| `getActiveExperiment()`                                         | `Experiment` or `null`     | the live experiment as this handle last knew it; synchronous                                                                                                                    |
| `getAllExperiments()`                                           | `Experiment[]`             | the draft, live and stopped experiments as this handle last knew them; synchronous                                                                                              |
| `getAllArchivedExperiments()`                                   | `Promise<Experiment[]>`    | the archived experiments, read from the store now                                                                                                                               |
| `readExperiments()`                                             | `Promise<ExperimentsRead>` | every experiment in every state, archived included, and the document's `version` and `configVersion` (`null` when the instance has no document), from one read of the store now |
| `name`                                                          | `string` (property)        | the instance's name                                                                                                                                                             |

### Options of the management calls

| Argument or option        | Used by                   | Type                                 | Default                         | What it does                                                                                                                                                                                                                                                  |
| ------------------------- | ------------------------- | ------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ref`, `from`, `to`       | every call that names one | `{ name: string }` (`ExperimentRef`) | required                        | the experiment, by its name                                                                                                                                                                                                                                   |
| `spec.name`               | `createExperiment`        | `string`                             | required                        | the experiment's name: it becomes part of storage, so it follows the name rule (1 to 64 of lowercase letters, digits, `_` and `-`, starting with a letter or digit)                                                                                           |
| `spec.label`              | `createExperiment`        | `string`                             | none                            | free text for people: any language, may repeat, no control characters                                                                                                                                                                                         |
| `spec.notes`              | `createExperiment`        | `{ [key]: string }`                  | none                            | short texts for people and tools, never used when serving: at most 20, keys by the name rule (not `constructor` or `prototype`, which are `INVALID_PAYLOAD`), values of 1 to 1,000 characters                                                                 |
| `spec.unit`               | `createExperiment`        | `string`                             | `'user'`                        | what the experiment's ids identify                                                                                                                                                                                                                            |
| `control`, `variations[]` | `createExperiment`        | `ArmInput<T>`                        | required                        | an arm: `name`, `data` (its payload) and optional `locales` (a locale tag of at most 35 characters to the overlay, only what differs from `data`)                                                                                                             |
| `splits`                  | `createExperiment`        | `number[]` or `undefined`            | required without `continueFrom` | whole-number percentages, control first, one per arm, adding to 100; `undefined` with `continueFrom`, which copies the earlier experiment's stored split                                                                                                      |
| `changes.control`         | `updateExperiment`        | `ArmInput<T>`                        | none                            | fixes the control's payload or overlays                                                                                                                                                                                                                       |
| `changes.variations`      | `updateExperiment`        | `ArmInput<T>[]`                      | none                            | fixes payloads or overlays, matched by name; only the arms named change                                                                                                                                                                                       |
| `changes.label`           | `updateExperiment`        | `string`                             | none                            | replaces the label; allowed in every state; moves nobody and adds no revision                                                                                                                                                                                 |
| `changes.notes`           | `updateExperiment`        | `{ [key]: string }`                  | none                            | replaces all the notes (`{}` removes them); allowed in every state; moves nobody and adds no revision                                                                                                                                                         |
| `changes.splits`          | `updateExperiment`        | `number[]`                           | none                            | new whole percentages, which only a never-live draft may change; the result's `splits` handed back exactly counts as unchanged                                                                                                                                |
| `options.operator`        | every write               | `string`                             | none                            | who made the change: recorded in the history as given, unverified                                                                                                                                                                                             |
| `options.expectedVersion` | every write               | `string` or `null`                   | none                            | the `version` of `readExperiments()`, not a `configVersion`: the write is refused as `CONFLICT`, writing nothing, if that is no longer the version stored (`null`: there was no document); absent, the call applies to whatever the store holds when it reads |
| `options.continueFrom`    | `createExperiment`        | `string`                             | none                            | the name of an earlier experiment on the instance whose seed and split this one takes, so every user keeps their arm                                                                                                                                          |

### Events

| Event or function                         | When, and its argument                                                                                                                                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`                                   | once, when `status().ready` turns true (a later listener is still told): `ReadyInfo`, `{ instances: { name, configVersion }[] }`, the hash of each document's bytes                            |
| `change`                                  | once ready, after a refresh or a `refreshInstance` that changed what is served, before `refresh`; not for this process's own writes: `RefreshInfo`, `{ changed: string[], removed: string[] }` |
| `refresh`                                 | after each later refresh that read what it had to: `RefreshInfo`; not for a failed read or an emptied store                                                                                    |
| `error`                                   | with each `warn` or `error` line, except `LISTENER_FAILED`: `ErrorInfo`, `{ code: LogCode, level: 'warn' or 'error', instance?: string, message: string }`; never an id or a payload           |
| `onExposure(event)`                       | `ExposureEvent`: `schemaVersion` (1), `instance`, `experiment`, `variation`, `unit`, `unitId`, `revision`, `configVersion`, `algorithmVersion`, `timestamp` (ISO 8601 UTC) and `exposureKey`   |
| `logger.info/warn/error(message, fields)` | `Logger` methods; `fields` is `LogFields`: `{ code: LogCode, ...more }`                                                                                                                        |

Several listeners may be added to one event; they are called in the order added, and the same function twice is called once.
A listener is never awaited; one that throws or rejects is caught and logged as `LISTENER_FAILED`. An `error` event nobody
listens to does nothing. An unknown event or a listener that is not a function is a `TypeError`. Detail:
[Start when the store is down](../packages/openchameleon/README.md#start-when-the-store-is-down),
[Exposure](../packages/openchameleon/README.md#exposure-onexposure) and
[Log lines and events](../packages/openchameleon/README.md#log-lines-and-events).

### The file adapter

| Export               | Kind     | What it is                                                                                                               | Detail                                                                        |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `file(options)`      | function | a storage adapter over one folder: each instance document is `<dir>/<name>.json`; for development, tests and one machine | [The file adapter](../packages/openchameleon/README.md#the-file-adapter-file) |
| `FileAdapterOptions` | type     | the options of `file`                                                                                                    | same                                                                          |

| Option | Type     | Default  | What it does                                                                                                         |
| ------ | -------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `dir`  | `string` | required | the folder that holds the documents; it must already exist (a relative path is resolved once, when `file` is called) |

How an id becomes a bucket is specified in [How an id becomes a variation](assignment.md).

### Errors

Every class below is exported from `openchameleon`. Branch on the stable `code`, not on `instanceof`. The codes each class
can carry are in [Error codes](#error-codes); detail in [Errors](../packages/openchameleon/README.md#errors).

| Export                   | Kind  | What it is                                                                                                    |
| ------------------------ | ----- | ------------------------------------------------------------------------------------------------------------- |
| `ChameleonError`         | class | the base of every error the library raises; has a `code`; the constructor takes `(code, message, { cause }?)` |
| `StartupError`           | class | the store could not be used when the instance started                                                         |
| `ValidationError`        | class | a change or input was refused because it breaks a rule                                                        |
| `InvalidSplitTableError` | class | a `ValidationError` whose code is `INVALID_SPLIT_TABLE`: a split table that cannot be trusted                 |
| `ConflictError`          | class | another write landed first                                                                                    |
| `NotFoundError`          | class | the experiment or instance does not exist                                                                     |
| `StorageError`           | class | a read or write failed after startup, or the adapter lacks a needed capability                                |

### Types

Every item here is exported as a type from `openchameleon`. Detail: [Exported types](../packages/openchameleon/README.md#exported-types).

| Type                                                                                                                 | What it is                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CreateOptions`, `ManageOptions<T>`, `InstanceOptions<T>`                                                            | the options of `create`, the static `manage` and `getInstance`                                                                                     |
| `PayloadCheckOptions<T>`                                                                                             | `{ default?, validate? }`: what `chameleon.manage` takes, and part of `ManageOptions<T>`                                                           |
| `GetVariationOptions`                                                                                                | the options of `getVariation`: `locale` and `force`                                                                                                |
| `Chameleon`, `Instance<T>`, `ManagementHandle<T>`                                                                    | what `create` resolves to, one named instance, and the management calls                                                                            |
| `RuntimeStatus`                                                                                                      | what `status()` returns                                                                                                                            |
| `Variation<T>`                                                                                                       | what `getVariation` returns: `data` (deep-frozen), `variation`, `experiment` and `forced` (only on a `force`)                                      |
| `PeekedVariation<T>`                                                                                                 | what `peekVariation` returns: `view`, `exposure` (an `ExposureEvent` or `null`) and `record()`                                                     |
| `Experiment<T>`, `ExperimentArm<T>`                                                                                  | an experiment and an arm as a management call returns them, with its times: `createdAt`, `updatedAt`, `activatedAt`, `deactivatedAt`, `archivedAt` |
| `ExperimentSpec`, `ExperimentRef`, `ExperimentChanges<T>`, `ArmInput<T>`                                             | the arguments of the management calls                                                                                                              |
| `CreateExperimentOptions`, `WriteOptions`                                                                            | the last argument of `createExperiment`, and of every write (`WriteOptions` is `{ operator?, expectedVersion? }`)                                  |
| `ExperimentsRead<T>`                                                                                                 | what `readExperiments` resolves to: `{ version: string or null, configVersion: string or null, experiments: Experiment<T>[] }`                     |
| `Swapped<T>`                                                                                                         | what `swapExperiment` resolves to: `{ from, to }`                                                                                                  |
| `ExperimentState`                                                                                                    | `'draft'`, `'live'`, `'stopped'` or `'archived'`                                                                                                   |
| `HistoryEntry`                                                                                                       | one recorded change: `change`, `at`, `revision`, and when given `with` (a swap's other experiment) and `operator`                                  |
| `ExposureEvent`                                                                                                      | what `onExposure` receives                                                                                                                         |
| `ChameleonEvents`, `ChameleonEvent`, `ChameleonListener<E>`                                                          | each event's argument, the event names, and the listener of one event                                                                              |
| `ReadyInfo`, `RefreshInfo`, `ErrorInfo`                                                                              | what the events hand their listeners                                                                                                               |
| `Logger`, `LogFields`, `LogLevel`, `LogCode`                                                                         | the logger interface, its fields object, `'info'`, `'warn'` or `'error'`, and the [log codes](#log-codes)                                          |
| `ErrorCode`, `StartupErrorCode`, `ValidationErrorCode`, `ConflictErrorCode`, `NotFoundErrorCode`, `StorageErrorCode` | the unions of the [error codes](#error-codes)                                                                                                      |
| `ChameleonErrorOptions`                                                                                              | the optional second argument of every error: `{ cause? }`                                                                                          |
| `JsonValue`                                                                                                          | any value JSON can hold                                                                                                                            |
| `VariationKey`                                                                                                       | a variation's key                                                                                                                                  |
| `FileAdapterOptions`                                                                                                 | the options of `file`                                                                                                                              |

## `openchameleon/adapter-kit`

What someone writing a storage adapter imports. The contract itself is the
[storage module README](../packages/openchameleon/src/storage/README.md); the
[package README](../packages/openchameleon/README.md#openchameleonadapter-kit-and-openchameleontesting) is the summary.

| Export                                     | Kind     | What it is                                                                                                                                  |
| ------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `IStorageAdapter`                          | type     | what every adapter implements: `capabilities`, `read(key, options)`, `write(key, bytes, ifMatch?)` and `list(prefix, options?)`             |
| `AdapterCapabilities`                      | type     | `{ conditionalWrites: boolean }`: true when `write` is a real compare-and-set                                                               |
| `ReadOptions`                              | type     | `{ ifNoneMatch?: string, maxBytes: number }`: the version to answer `unchanged` for, and the most bytes to accept (a positive whole number) |
| `ReadResult`, `ReadFound`, `ReadUnchanged` | types    | what `read` answers: the bytes and the version, `unchanged`, or a failure                                                                   |
| `WriteResult`, `WriteSucceeded`            | types    | what `write` answers: the new version, or a failure                                                                                         |
| `ListOptions`                              | type     | `{ maxBytes?: number }`: the most bytes the caller accepts for one document                                                                 |
| `ListResult`, `ListSucceeded`, `ListEntry` | types    | what `list` answers: `entries` (`key`, `version`) and optional `skipped` keys, or a failure                                                 |
| `StorageFailure`                           | type     | `{ ok: false, kind }`: a call that did not succeed                                                                                          |
| `StorageFailureKind`                       | type     | `'notFound'`, `'conflict'`, `'accessDenied'`, `'unreachable'`, `'tooLarge'` or `'failed'`                                                   |
| `STORAGE_FAILURE_KINDS`                    | constant | every `StorageFailureKind`, as a read-only array                                                                                            |
| `storageFailure(kind)`                     | function | builds a `StorageFailure` of the given kind                                                                                                 |
| `instanceKey(name)`                        | function | the key of an instance's document (the name and `.json`), or `null` when the name breaks the name rule                                      |
| `instanceNameFromKey(key)`                 | function | the instance name a listed key stands for, or `null` when the key is not an instance document                                               |
| `normalizePrefix(prefix)`                  | function | the prefix as an adapter that keeps documents under one must prepend it: empty stays empty, any other gets a trailing `/`                   |
| `probeKey()`                               | function | the key of the probe file, `.openchameleon-init`, relative to the adapter's root                                                            |
| `isValidName(value)`                       | function | true when the value is a string that follows the name rule                                                                                  |

## `openchameleon/testing`

The adapter conformance suite and the stale-write probe. Detail:
[the testing module README](../packages/openchameleon/src/testing/README.md).

| Export                       | Kind     | What it is                                                                                                                            |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `conformanceChecks(factory)` | function | the checks an adapter must pass, in a fixed order, each independent; run each inside your own test runner and let a rejection fail it |
| `AdapterFactory`             | type     | makes a new empty store each time it is called: an `AdapterHarness` or a promise of one                                               |
| `AdapterHarness`             | type     | `{ adapter, cleanup? }`: a fresh store for one check, and how to clean up after it                                                    |
| `ConformanceCheck`           | type     | `{ name, run() }`: one named check; `run` rejects with an `Error` that says what failed                                               |
| `probeStaleWrite(adapter)`   | function | proves a store enforces conditional writes by writing the probe file with a superseded version; resolves to a `StaleWriteProbeResult` |
| `StaleWriteProbeResult`      | type     | `{ ok: true }`, or `{ ok: false, problem, reason, failure? }`                                                                         |
| `StaleWriteProbeProblem`     | type     | `'conditionalWritesDeclaredOff'`, `'staleWriteAccepted'`, `'adapterFailed'` or `'unexpectedResult'`                                   |

## `@openchameleon/s3`

Detail: [the package README](../packages/s3/README.md).

| Export              | Kind     | What it is                                                                                                                                                    | Detail                                                                                                          |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `s3(options)`       | function | an S3 storage adapter: writes only with a condition, never deletes, sends nothing until a method is called; throws a `TypeError` for options that cannot work | [Use](../packages/s3/README.md#use), [Options](../packages/s3/README.md#options)                                |
| `S3AdapterOptions`  | type     | the options of `s3`                                                                                                                                           | [Options](../packages/s3/README.md#options)                                                                     |
| `s3Reader(options)` | function | read-only access to every object under a prefix, whatever its key, with `list()` and `read(key, maxBytes)`; sends only `ListObjectsV2` and `GetObject`        | [Reading a bucket the adapter does not own](../packages/s3/README.md#reading-a-bucket-the-adapter-does-not-own) |
| `S3ReaderOptions`   | type     | the options of `s3Reader`: the same as `S3AdapterOptions`                                                                                                     | same                                                                                                            |
| `S3Reader`          | type     | what `s3Reader` returns: `list()` and `read(key, maxBytes)`                                                                                                   | same                                                                                                            |
| `ReaderListResult`  | type     | `{ ok: true, keys }` or a failure of kind `accessDenied`, `unreachable` or `failed`                                                                           | same                                                                                                            |
| `ReaderReadResult`  | type     | `{ ok: true, bytes }` or a failure of kind `notFound`, `tooLarge`, `accessDenied`, `unreachable` or `failed`                                                  | same                                                                                                            |

Options of `s3` and `s3Reader`:

| Option                | Type       | Default                  | What it does                                                                                                                                                       |
| --------------------- | ---------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bucket`              | `string`   | required                 | the bucket that holds the configuration; the adapter never creates it                                                                                              |
| `prefix`              | `string`   | the bucket root          | where in the bucket the documents live; `docs` and `docs/` mean the same                                                                                           |
| `region`              | `string`   | the AWS SDK's own choice | the region for the client the adapter creates; cannot be combined with `client`                                                                                    |
| `endpoint`            | `string`   | none                     | the URL of an S3-compatible store (R2, MinIO, a local store); path-style addressing, region `us-east-1` unless `region` is given; cannot be combined with `client` |
| `client`              | `S3Client` | a client it creates      | a ready client, for credentials, a proxy or timeouts; cannot be combined with `region` or `endpoint`                                                               |
| `expectedBucketOwner` | `string`   | none                     | the account id that must own the bucket; sent as `ExpectedBucketOwner` on every call                                                                               |

The client the adapter creates waits 3 seconds to connect and 10 seconds for an answer, per attempt. An empty `bucket`,
`region`, `endpoint` or `expectedBucketOwner`, or a `client` together with `region` or `endpoint`, is a `TypeError`. The
adapter's storage failures reach the library as the kinds in [Storage failure kinds](../packages/s3/README.md#failures).

## `@openchameleon/cli`

The package installs the `openchameleon` command. Detail: [the package README](../packages/cli/README.md).

### Programmatic exports

| Export          | Kind     | What it is                                                                                                                                                               | Detail                                                   |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `run(argv, io)` | function | runs one command line (the arguments without `node` and the script) and resolves to the exit code; never exits the process and reads nothing from the environment itself | [Use from code](../packages/cli/README.md#use-from-code) |
| `Io`            | type     | what `run` takes from the outside: `stdout`, `stderr`, `cwd` and optionally `env`, `prompt`, `storage`, `sourceClient` and `now`                                         | same                                                     |
| `Target`        | type     | a resolved store: `{ bucket, prefix, region?, endpoint? }`                                                                                                               | same                                                     |

### Config file

`openchameleon.config.json` in the current folder, or the file `--config` names. It holds an `environments` object; each
environment is an object with these fields, and any other field is a usage error. A field that looks like a credential is
refused.

| Field      | Type     | Default                  | What it does                           |
| ---------- | -------- | ------------------------ | -------------------------------------- |
| `bucket`   | `string` | required                 | the bucket                             |
| `prefix`   | `string` | `''`                     | where in the bucket the documents live |
| `region`   | `string` | the AWS SDK's own choice | the bucket's region                    |
| `endpoint` | `string` | none                     | an S3-compatible store                 |

Detail: [Configuration](../packages/cli/README.md#configuration).

### Commands

| Command                                                        | What it does                                                                                                                                                                                             | Detail                                                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `openchameleon init`                                           | run once at setup: checks the store is reachable and honours conditional writes; writes only `.openchameleon-init`                                                                                       | [init](../packages/cli/README.md#init)                                                                                  |
| `openchameleon list`                                           | the instances in the store, each with its live experiment, split, since when, who by and label                                                                                                           | [list](../packages/cli/README.md#list)                                                                                  |
| `openchameleon show <instance> [experiment]`                   | the experiments of an instance, live first and archived last, or one by name; `--json` prints the stored document, its experiments list cut to the matches when a name, `--state` or `--search` is given | [show](../packages/cli/README.md#show)                                                                                  |
| `openchameleon explain <instance> <id>`                        | which arm an id gets, recording nothing                                                                                                                                                                  | [explain](../packages/cli/README.md#explain)                                                                            |
| `openchameleon validate <file>`                                | checks an [experiment file](../packages/cli/README.md#validate) the way `create` would, writing nothing; needs no config file and no store                                                               | [validate](../packages/cli/README.md#validate)                                                                          |
| `openchameleon create <instance> <file>`                       | creates a draft experiment from an experiment file                                                                                                                                                       | [create](../packages/cli/README.md#create)                                                                              |
| `openchameleon update <instance> <experiment> [file]`          | fixes payloads, overlays or (for a never-live draft) splits from a file as a new revision, or the label and notes alone (`--label`, `--note`, `--clear-notes`)                                           | [update](../packages/cli/README.md#update)                                                                              |
| `openchameleon activate <instance> <experiment>`               | makes a draft or stopped experiment live                                                                                                                                                                 | [activate and the other lifecycle commands](../packages/cli/README.md#activate-deactivate-archive-unarchive-and-delete) |
| `openchameleon deactivate <instance> <experiment>`             | stops the live experiment; users get the default                                                                                                                                                         | same                                                                                                                    |
| `openchameleon archive <instance> <experiment>`                | archives a draft or stopped experiment                                                                                                                                                                   | same                                                                                                                    |
| `openchameleon unarchive <instance> <experiment>`              | brings an archived experiment back as stopped                                                                                                                                                            | same                                                                                                                    |
| `openchameleon delete <instance> <experiment>`                 | removes an archived experiment, its history included, from its instance's document                                                                                                                       | same                                                                                                                    |
| `openchameleon swap <instance> <from> <to>`                    | stops the live experiment and makes another live in one write, with no gap                                                                                                                               | [swap](../packages/cli/README.md#swap)                                                                                  |
| `openchameleon import --from-bucket <old> \| --from-dir <dir>` | imports an `aws-chameleon` bucket: a dry run unless `--apply`; every user keeps their arm (a live experiment arrives live), or nothing is written; a second run changes, stops and overwrites nothing    | [Importing](../packages/cli/README.md#importing-an-aws-chameleon-bucket)                                                |

There is no command that deletes an instance's file, and an unknown command is a usage error (exit 64). A command given the
wrong number of arguments is a usage error too.

### Options

Every command accepts every option below and ignores one it does not use, except where the Only for column says it is refused.

| Option                             | Takes                                    | Default                                           | Only for                                  | What it does                                                                                                                                                                                  |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <path>`                  | a path                                   | `openchameleon.config.json` in the current folder | all                                       | the config file                                                                                                                                                                               |
| `--env <name>`                     | a name                                   | the only environment, when there is one           | all                                       | the environment of the config file; required when the file has several; an error when there is no config file                                                                                 |
| `--bucket <name>`                  | a name                                   | the environment's `bucket`                        | all                                       | the bucket, for a one-off command with no config file; overrides the environment's                                                                                                            |
| `--endpoint <url>`                 | a URL                                    | the environment's `endpoint`                      | all                                       | an S3-compatible store; must be `http://` or `https://` and hold no user name or password                                                                                                     |
| `--prefix <path>`                  | a path                                   | the environment's `prefix`, else none             | all                                       | where in the bucket the documents live; an empty value means none                                                                                                                             |
| `--operator <name>`                | a name                                   | `OPENCHAMELEON_OPERATOR`, else none               | all                                       | the name recorded in the history by commands that change experiments                                                                                                                          |
| `--yes`                            | flag                                     | off                                               | all                                       | skips the confirmation of a change that affects a live experiment or deletes                                                                                                                  |
| `--json`                           | flag                                     | off                                               | all                                       | prints one machine-readable JSON document on standard output: the result, or an error                                                                                                         |
| `--label <text>`                   | text                                     | none                                              | `update`                                  | the new label, for `update` with no file; refused on any other command                                                                                                                        |
| `--note <key=value>`               | text, repeatable                         | none                                              | `create`, `update`                        | a note about the experiment; on `update` the notes given replace all, with no file                                                                                                            |
| `--clear-notes`                    | flag                                     | off                                               | `update`                                  | removes every note, with no file                                                                                                                                                              |
| `--state <state>`                  | `live`, `draft`, `stopped` or `archived` | none                                              | `show`                                    | keeps only experiments in that state; refused together with an experiment name                                                                                                                |
| `--search <text>`                  | text                                     | none                                              | `show`                                    | keeps only experiments whose name or label contains the text, in any case; refused together with an experiment name                                                                           |
| `--default <file>`                 | a path                                   | none                                              | `validate`, `create`, `update`, `explain` | the value the app passes to `getInstance` as `default`: checks the payloads as a server does; refused on an update that changes no payload                                                    |
| `--custom-validate <old instance>` | a name, repeatable                       | none                                              | `import`                                  | for an app that passes its own `validate` to `getInstance`: payloads need not have the default's shape                                                                                        |
| `--from-bucket <name>`             | a name                                   | none                                              | `import`                                  | the old `aws-chameleon` bucket to read; it is never written                                                                                                                                   |
| `--from-prefix <path>`             | a path                                   | none                                              | `import`                                  | where in the old bucket its folders live; with `--from-bucket` only                                                                                                                           |
| `--from-region <name>`             | a name                                   | none                                              | `import`                                  | the old bucket's region; with `--from-bucket` only                                                                                                                                            |
| `--from-endpoint <url>`            | a URL                                    | none                                              | `import`                                  | an S3-compatible store that holds the old data; with `--from-bucket` only                                                                                                                     |
| `--from-dir <folder>`              | a path                                   | none                                              | `import`                                  | a local copy of the old bucket; exactly one of `--from-bucket` and `--from-dir` is required                                                                                                   |
| `--only <old instance>`            | a name, repeatable                       | none                                              | `import`                                  | move only these instances; the others are left for later, and `--map` adds to the map that is there                                                                                           |
| `--defaults <file>`                | a path                                   | none                                              | `import`                                  | a JSON object: old instance name to the value the app served when `getVariation` returned `null`                                                                                              |
| `--map <path>`                     | a path                                   | none                                              | `import`                                  | writes (with `--only`, adds) the old-to-new names to `<path>.json` and `<path>.csv` (a trailing `.json` or `.csv` on the path is dropped first); without `--only`, refused when either exists |
| `--skip <what>`                    | `<instance>[/<name-id>]`, repeatable     | none                                              | `import`                                  | leaves an instance, one experiment or an unread path out on purpose; naming nothing or two things is exit 64                                                                                  |
| `--check-ids <file>`               | a path                                   | none                                              | `import`                                  | one id per line; compares the old arm and payloads with the new ones and exits 1 when anything differs                                                                                        |
| `--apply`                          | flag                                     | off (a dry run)                                   | `import`                                  | creates the documents                                                                                                                                                                         |
| `-h`, `--help`                     | flag                                     | off                                               | all                                       | prints the usage; with `--json`, `{"usage": "..."}`                                                                                                                                           |
| `-v`, `--version`                  | flag                                     | off                                               | all                                       | prints the version; with `--json`, `{"version": "..."}`                                                                                                                                       |

An option that takes a value refuses an empty one, except `--prefix` and `--from-prefix`, where empty means none.

### Exit codes

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`  | success                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `1`  | refused: the input broke a rule (`ValidationError`), a file that is not valid JSON or has the wrong shape, a change that needed a yes and did not get one, an `import` with a live experiment that cannot be carried or a failed `--check-ids`, an `import` (dry run or not) that left something out, or did not read part of a `--from-dir` folder, without `--skip`, or a defect in the tool (`UNEXPECTED`)                                                                                                            |
| `2`  | a conflict: someone else wrote first (`ConflictError`); nothing was applied, run it again                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `3`  | not found (`NotFoundError`): an instance with no document, or an experiment that is not in it                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `4`  | the store could not be used (`StartupError`, `StorageError`): unreachable, access refused, a document that is invalid or too large when a command opens it, or an `init` probe the store failed                                                                                                                                                                                                                                                                                                                          |
| `64` | wrong usage: an unknown command or option, a missing or extra argument, an option on a command that does not take it, a config file that is missing, malformed or holds credentials, a file argument (`--check-ids` included) that cannot be read, an `import` without exactly one of `--from-bucket` and `--from-dir`, a `--only`, `--skip` or `--custom-validate` that names nothing in the old store, or a `--map` path whose folder is missing, whose files exist (without `--only`) or cannot be added to (with it) |

When several instances of a `list` fail, the exit code is the highest of theirs. Detail:
[Exit codes](../packages/cli/README.md#exit-codes).

### Error codes the command line prints

An error is one line on standard error, `error: <message> (<code>)`, or with `--json` an object `{ "error": { "code",
"message", "exitCode" } }` on standard output (with a `change` field for `CONFIRMATION_REQUIRED`). The code is one of the
library's [error codes](#error-codes) or one of these:

| Code                    | Exit | When                                                                                                                      |
| ----------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------- |
| `USAGE`                 | 64   | wrong usage (see exit code 64)                                                                                            |
| `INVALID_FILE`          | 1    | an experiment file, update file, `--default` file or `--defaults` file is not valid JSON or does not have the right shape |
| `CONFIRMATION_REQUIRED` | 1    | a change needs a yes and there is no terminal to ask on, or `--json` is set (it never asks); nothing was written          |
| `DECLINED`              | 1    | the person answered no to the confirmation; nothing was written                                                           |
| `UNEXPECTED`            | 1    | a defect in the tool; the message says what was caught                                                                    |

Detail: [Output](../packages/cli/README.md#output) and [Confirmations](../packages/cli/README.md#confirmations).

### Codes in an import report

`import` prints a report, and an item it did not create carries a reason with a code. The report's own exit codes are in
[Errors you can see](../packages/cli/README.md#errors-you-can-see).

| Code                                                                                           | When                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NO_DEFAULT`                                                                                   | the instance is not in the `--defaults` file, so it was skipped                                                                                                          |
| `NAME_IN_MAP`                                                                                  | with `--only --map`: the map says the new name is another old instance's, or that this instance has another one (as after a rename in the old store); nothing is written |
| `INVALID_PAYLOAD`                                                                              | a payload or an overlay merged over it does not match the default                                                                                                        |
| `INDEX_UNREADABLE`                                                                             | an old `index.json` is not valid UTF-8 JSON, is not an instance, is another instance's, or is too big or too deeply nested                                               |
| `INSTANCE_MISSING`                                                                             | an instance listed as live, or with files left behind, has no `index.json`: the copy is incomplete                                                                       |
| `ARCHIVE_UNREADABLE`                                                                           | an old `archive.json` cannot be read, so nothing is written                                                                                                              |
| `LOCALES_COLLIDE`                                                                              | two old tags that are one locale served different payloads                                                                                                               |
| `ASSIGNMENT_DIFFERS`, `LIVE_NOT_PROVEN`                                                        | the proof made on every run failed, so nothing is written                                                                                                                |
| `OLD_STORE_CHANGED`                                                                            | the old store changed while it was read: freeze edits and run the import again                                                                                           |
| `EXPERIMENT_UNREADABLE`                                                                        | an old record lacks the old format's fields                                                                                                                              |
| `EXPERIMENT_EXISTS`                                                                            | the target already has a different experiment of that name                                                                                                               |
| `NAME_SHARED`                                                                                  | the target holds another experiment under a name that more than one old name can take                                                                                    |
| `DUPLICATE_RECORD`                                                                             | a name-id is filed in both `index.json` and `archive.json`, so only the first is imported                                                                                |
| `SEED_NOT_CARRIED`, `SPLITS_NOT_CARRIED`                                                       | the old seed or split table cannot be reproduced, so the experiment was not imported                                                                                     |
| `PAYLOAD_DIFFERS`                                                                              | a live experiment's base or locale payload would not be what the old library served                                                                                      |
| `ANOTHER_EXPERIMENT_LIVE`                                                                      | the target has a live experiment where the old store serves none or a different one                                                                                      |
| `BLOCKED`, `LEFT_OUT`                                                                          | nothing was written because of a live experiment or a failed check; it was left out with `--skip`                                                                        |
| `NOT_ATTEMPTED`                                                                                | an earlier write failed, so this instance was not attempted                                                                                                              |
| `DOCUMENT_TOO_LARGE`                                                                           | an experiment, or an instance with its translations, does not fit one document                                                                                           |
| `NO_ROOM`                                                                                      | it fits a document alone, but not beside what the target already holds; the report says what to do                                                                       |
| `CONFLICT`, `DOCUMENT_TOO_LARGE`, `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE`, `STORAGE_FAILED` | a write to the target failed or was refused: exit 2, 1, 4, 4 and 4                                                                                                       |
| `UNEXPECTED`                                                                                   | a defect stopped this instance or the import                                                                                                                             |

The library's own [error codes](#error-codes) also appear, for what it refuses (for example `INVALID_DOCUMENT` for a document
already in the target that is invalid, and `INVALID_SPLIT_TABLE`).

## Log codes

Every line is `logger.<level>(message, { code, ...fields })`. A `warn` or `error` line also raises the `error` event with the same
code and message, except `LISTENER_FAILED`, which never does. A line is limited to one per code and instance per 60 seconds.
No line carries a payload, a user's id, a stored key or document text. Detail:
[Log lines and events](../packages/openchameleon/README.md#log-lines-and-events).

| Code                     | Level   | Written when                                                                                                                                                | Fields beside `code`                                                                                                                                   |
| ------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EXPOSURES_NOT_RECORDED` | `warn`  | on the first load, when there is no `onExposure`                                                                                                            | none                                                                                                                                                   |
| `REFRESH_FAILED`         | `warn`  | the first store failure of a streak of refreshes; the last good copy keeps serving, or the default where there is none                                      | `error`                                                                                                                                                |
| `CONFIG_STALE`           | `error` | the tenth refresh in a row that did not fully succeed, then every hour while the streak lasts                                                               | `ageMs` since the last refresh that fully succeeded started (since the library started, if none has); `instances` when only some are refused or unread |
| `CONFIG_RECOVERED`       | `info`  | a refresh ends a streak that had a store failure or an emptied store                                                                                        | `staleMs`: the time from the start of the last refresh that fully succeeded (or of the library) to this recovery                                       |
| `DOCUMENT_REFUSED`       | `error` | a refresh, or the first load of `createInBackground`, refused a stored document, or the listing skipped a name that is not a regular file                   | `instance`, `check`, and for `size` also `maxDocumentBytes` and, when read, `sizeBytes`                                                                |
| `STORE_EMPTY`            | `error` | a refresh found no document while some are held (the last copies keep serving); `warn` when a server becomes ready with none                                | none                                                                                                                                                   |
| `INSTANCE_REMOVED`       | `warn`  | a held document is gone and others remain                                                                                                                   | `instance`                                                                                                                                             |
| `INSTANCE_NOT_FOUND`     | `info`  | a name with no document, asked for by `getInstance` or named in `instances`; once per name per process                                                      | `instance`                                                                                                                                             |
| `INVALID_PAYLOAD`        | `error` | a stored payload fails the instance's check (its experiment is not served), or a stored locale overlay does (the locale is ignored)                         | `instance`, `experiment`, `variation`                                                                                                                  |
| `INVALID_ID`             | `warn`  | `getVariation` or `peekVariation` got an id it cannot bucket; the default was served                                                                        | `instance`, `idType`: the id's type name, never its value                                                                                              |
| `ON_EXPOSURE_FAILED`     | `error` | `onExposure` threw or rejected                                                                                                                              | `instance`, `errorName`, and `errorCode` when the error has one                                                                                        |
| `LISTENER_FAILED`        | `error` | a listener of an event threw or rejected                                                                                                                    | `event`, `errorName`, and for `error` also `forCode`                                                                                                   |
| `NOT_READY`              | `warn`  | `getVariation` or `peekVariation` served a default before everything the store lists was loaded (`createInBackground`); once per object                     | none                                                                                                                                                   |
| `INSTANCE_NOT_LOADED`    | `warn`  | `getVariation` or `peekVariation` served a default for an instance this server does not hold (the `instances` option); once per instance until it is let go | `instance`                                                                                                                                             |

The `check` field of `DOCUMENT_REFUSED` is the rule the document broke: `size`, `encoding`, `json`, `forbiddenKey`,
`formatVersion`, `structure`, `name`, `label`, `notes`, `unit`, `operator`, `locale`, `duplicateExperiment`, `duplicateArm`, `seed`,
`algorithmVersion`, `splits`, `history`, `liveExperiments`, `liveLocales` or `mergedSize`; or `not-a-regular-file` for a skipped name.

## Error codes

Every error the library raises is a `ChameleonError` with one of these stable codes. Detail:
[Errors](../packages/openchameleon/README.md#errors).

| Code                             | Class             | Raised when                                                                                                                                                                                                                |
| -------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORE_UNREACHABLE`              | `StartupError`    | the store cannot be reached or failed, a pass over it timed out, or the adapter threw                                                                                                                                      |
| `STORE_ACCESS_DENIED`            | `StartupError`    | the store refuses the read at startup                                                                                                                                                                                      |
| `UNKNOWN_FORMAT_VERSION`         | `StartupError`    | a document has another format version: written by a newer release, or by an earlier one                                                                                                                                    |
| `INVALID_DOCUMENT`               | `StartupError`    | a stored document is too large, not UTF-8, not JSON or breaks a rule, or a link or a folder has its name                                                                                                                   |
| `NOT_READY`                      | `StartupError`    | `waitUntilReady` passed its `timeoutMs`; loading goes on                                                                                                                                                                   |
| `CLOSED`                         | `StartupError`    | `waitUntilReady` was waiting when `close()` was called, or was called after it, and the experiments were never loaded; or `refreshInstance` was running or called after `close()` for a version not held. Do not try again |
| `INVALID_NAME`                   | `ValidationError` | a name, label, note, unit, operator or locale breaks its rule                                                                                                                                                              |
| `INVALID_PAYLOAD`                | `ValidationError` | a default or written payload is not plain JSON, has a forbidden key, or fails the shape check or `validate`                                                                                                                |
| `DOCUMENT_TOO_LARGE`             | `ValidationError` | a document is over `maxDocumentBytes` or a write would make it so or pass `maxLocaleValues` payload values across locales, or the store refuses it                                                                         |
| `INVALID_SPLIT_TABLE`            | `ValidationError` | the splits are not whole-number percentages from 0 to 100, one per arm, for at least two arms, adding to 100                                                                                                               |
| `DEFAULT_MISMATCH`               | `ValidationError` | `getInstance` is called again with the same name and a different default                                                                                                                                                   |
| `FORCE_UNRESOLVED`               | `ValidationError` | `getVariation` or `peekVariation` has a `force` that names no servable experiment or variation, or is malformed                                                                                                            |
| `EXPERIMENT_EXISTS`              | `ValidationError` | `createExperiment` names an experiment already in the instance                                                                                                                                                             |
| `ANOTHER_EXPERIMENT_LIVE`        | `ValidationError` | an activation while another experiment is live                                                                                                                                                                             |
| `INVALID_STATE`                  | `ValidationError` | the change is not allowed from the experiment's state, or a swap with a wrong state or with itself                                                                                                                         |
| `LIVE_CHANGE_REFUSED`            | `ValidationError` | a change to the splits or arm names of an experiment that is or was live, or was made with `continueFrom`                                                                                                                  |
| `EXPERIMENT_IS_LIVE`             | `ValidationError` | an archive of the live experiment                                                                                                                                                                                          |
| `NOT_ARCHIVED`                   | `ValidationError` | a delete of an experiment that is not archived                                                                                                                                                                             |
| `CONTINUE_FROM_MISMATCH`         | `ValidationError` | `continueFrom` with another unit, arm names or order than the earlier experiment, or with `splits` given                                                                                                                   |
| `LOCALES_INCOMPLETE`             | `ValidationError` | the arms of an experiment do not cover the same locales                                                                                                                                                                    |
| `CONFLICT`                       | `ConflictError`   | another write landed since this call read the document, or the stored document is no longer the `expectedVersion` the call named                                                                                           |
| `NOT_FOUND`                      | `NotFoundError`   | there is no experiment with that name, or no `continueFrom` or swap target                                                                                                                                                 |
| `STORAGE_FAILED`                 | `StorageError`    | a read or write failed after startup, `refreshInstance` included, or the adapter threw                                                                                                                                     |
| `CONDITIONAL_WRITES_UNSUPPORTED` | `StorageError`    | a management write through an adapter that does not declare compare-and-set                                                                                                                                                |

Beside these, a missing `storage`, an `instances` that is not an array, `releaseInstance` without the `instances` option and a
`configVersion` that is not a string are each a `TypeError`, a `refreshIntervalMs`, `maxDocumentBytes`, `maxLocaleValues` or `timeoutMs` out of range is a
`RangeError`, a management call given a name on its own where `{ name }` is expected is a `TypeError`, and `s3()` and `s3Reader()` throw a `TypeError` for options that cannot work.

## Environment variables

The libraries read no environment variable of their own. The CLI reads one, `OPENCHAMELEON_OPERATOR`: the operator
recorded by a command that changes experiments when `--operator` is not given. An empty or blank value counts as not set,
and the flag wins. The CLI and the S3 adapter build their client with the
AWS SDK's default configuration, so credentials, and the region when none is given, come from the SDK's usual sources, which
include its environment variables, a shared profile and a role; the CLI never takes a credential as a flag or a config field.
See [Credentials and permissions](../packages/cli/README.md#credentials-and-permissions) and
[Permissions](../packages/s3/README.md#permissions).
