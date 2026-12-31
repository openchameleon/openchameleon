# openchameleon

Open-source, server-side-first A/B/n experimentation for Node.js: deterministic variation assignment
that runs in memory on the request path, with the experiment configuration kept in storage you
already own.

**Purpose:** the reference for the `openchameleon` package: every call, option, error code and log
code. **Scope:** the library only; the S3 storage adapter is
[`@openchameleon/s3`](https://github.com/openchameleon/openchameleon/tree/main/packages/s3) and the
command line is [`@openchameleon/cli`](https://github.com/openchameleon/openchameleon/tree/main/packages/cli).
To set a project up from nothing, follow the
[usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md).
**Status:** released on npm. The public surface may still change in a minor release before 1.0.

## Install

```sh
npm install openchameleon
mkdir -p ./experiments
```

The `mkdir` makes the folder that the examples naming `./experiments` read and write: `file({ dir })` never
creates `dir`, so it must exist before the library starts.

The package ships ESM and CommonJS builds with types, and three entry points: `openchameleon`,
`openchameleon/adapter-kit` and `openchameleon/testing`. Importing a package does nothing by itself;
only `OpenChameleon.create` reads the store.

## Table of contents

- [How it works](#how-it-works)
- [Start the library: `OpenChameleon.create`](#start-the-library-openchameleoncreate)
- [Name the part under test: `getInstance`](#name-the-part-under-test-getinstance)
- [Serve a user: `getVariation`](#serve-a-user-getvariation)
- [Exposure: `onExposure`](#exposure-onexposure)
- [Look now, record later: `peekVariation`](#look-now-record-later-peekvariation)
- [Manage experiments](#manage-experiments)
- [The other `Chameleon` calls and `close`](#the-other-chameleon-calls-and-close)
- [The file adapter: `file()`](#the-file-adapter-file)
- [`openchameleon/adapter-kit` and `openchameleon/testing`](#openchameleonadapter-kit-and-openchameleontesting)
- [Exported types](#exported-types)
- [Payload keys that are refused](#payload-keys-that-are-refused)
- [Errors](#errors)
- [Log lines and events](#log-lines-and-events)
- [Requirements and licence](#requirements-and-licence)

## How it works

```text
 your team / CLI / admin code                 your store                       every server
 ────────────────────────────                 ──────────                       ────────────
 createExperiment, activateExperiment ─write─► <instance>.json  ◄─ list + read ─ OpenChameleon.create()
 (compare-and-set, one write each)             one file per                      keeps the files in memory,
                                               instance                          re-reads them on a timer
                                                                                 │
                                                          instance.getVariation(id)   synchronous, no I/O
                                                                                 │
                                                                                 ▼
                                                          onExposure(event) ─► your analytics
```

- An **instance** names a part of your product that you want to test, such as `paywall`. Your code
  asks the instance what to show and never names an experiment. Each instance is one JSON file in the
  store, and it holds that instance's experiments.
- An **experiment** has a control, one or more variations, a split of traffic and a history. One
  experiment is live per instance at a time.
- A **default** lives in your code. It is what a user gets when no experiment is live, and its shape is
  the shape every stored payload must have.
- The library sends nothing anywhere except to the store you configured and to the functions you pass
  in.

**A first run.** This needs no bucket and no server: save it as `example.mjs` and run `node example.mjs`. It puts the
documents in a new temporary folder with the file adapter, and removes the folder at the end.

```ts
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenChameleon, file } from 'openchameleon'

const dir = await mkdtemp(join(tmpdir(), 'openchameleon-')) // a new, empty folder for the documents
const storage = file({ dir })

// One experiment: create it (a draft), then activate it (live).
const admin = await OpenChameleon.manage('paywall', { storage })
await admin.createExperiment(
  { name: 'slideshow-test' },
  { name: 'control', data: { layout: 'classic' } },
  [{ name: 'slideshow', data: { layout: 'slideshow' } }],
  [0, 100], // everyone gets the new arm, so your output matches the one below; a real test is [50, 50]
)
await admin.activateExperiment({ name: 'slideshow-test' })

// Your server: load the folder, then serve from memory.
const chameleon = await OpenChameleon.create({
  storage,
  onExposure: (e) => console.log('exposure', e.variation, e.unitId, e.exposureKey),
})
const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic' } })

for (const userId of ['user-1', 'user-2']) {
  const view = paywall.getVariation(userId)
  console.log('served', userId, view.variation, view.data.layout)
}

await chameleon.close()
await rm(dir, { recursive: true })
```

It prints this (measured: `pnpm smoke` runs the block above from the built package and fails when its output differs).
Each exposure comes first, because `onExposure` is called before `getVariation` returns:

```text
exposure slideshow user-1 ["paywall","slideshow-test","slideshow","user-1"]
served user-1 slideshow slideshow
exposure slideshow user-2 ["paywall","slideshow-test","slideshow","user-2"]
served user-2 slideshow slideshow
```

In a server, `create()` runs once at startup, `onExposure` sends each event to your analytics, and the experiments are
managed from the [command line](https://github.com/openchameleon/openchameleon/tree/main/packages/cli) or your own admin
code, not by the server itself.

## Start the library: `OpenChameleon.create`

`OpenChameleon.create(options)` lists the store once, reads every instance's document, builds an
in-memory snapshot, starts a refresh timer and resolves to a `Chameleon`. With the `instances` option it
[reads only the instances named](#hold-only-some-instances) and lists nothing.

| Option              | Meaning                                                                                                                                                                                                                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`           | Required. Where the documents live: any storage adapter, such as `file({ dir })` or `s3(...)` from `@openchameleon/s3`.                                                                                                                                                                                                      |
| `onExposure`        | Where exposures go (see [Exposure](#exposure-onexposure)). Without it a warning is logged at startup and nothing is recorded.                                                                                                                                                                                                |
| `logger`            | Where warnings and errors go: an object with `info`, `warn` and `error` methods, each called with a message and one fields object. `console`, pino and winston fit. Default: the console.                                                                                                                                    |
| `instances`         | The names of the instances to hold: only their documents are read, at the start and at each refresh. `[]` holds none until `refreshInstance` asks for one. Default: every instance in the store ([below](#hold-only-some-instances)). A name that breaks the grammar is `INVALID_NAME`, anything but an array a `TypeError`. |
| `refreshIntervalMs` | How often the store is re-read, in milliseconds. Default 30,000. Each wait is the interval within plus or minus 10 %. A positive integer of at most 715,827,882 (about 8 days), or `create` rejects with a `RangeError`.                                                                                                     |
| `maxDocumentBytes`  | The largest document read or written, in bytes. Default 1,048,576 (1 MiB). A positive integer, or `create` rejects with a `RangeError`.                                                                                                                                                                                      |
| `maxLocaleValues`   | The most payload values one document may hold across its locales, counted as in [limits and scale](../../guide/limits-and-scale.md#limits). Default 500,000. A positive integer, or `create` rejects with a `RangeError`. Give every server and tool on one store the same value.                                            |

A missing `storage` is a `TypeError`; `create` is asynchronous, so a `TypeError` or `RangeError` arrives
as a rejection, not a throw.

`create` rejects with a `StartupError` when the store cannot be listed or read, or a stored document is
invalid or of another format version; see [Errors](#errors). A rejected `create` leaves no
timer behind. It waits for one pass over the store, which is given up after three refresh intervals, and
never less than 30 seconds.

### Start when the store is down

`create` rejects when the store cannot be read, so an outage during a deploy stops the app from
booting. `OpenChameleon.createInBackground(options)` takes the same options, returns the object at once
and loads in the background:

```ts
import { OpenChameleon, file } from 'openchameleon'

declare const analytics: { track(name: string, event: unknown): void }

const chameleon = OpenChameleon.createInBackground({
  storage: file({ dir: './experiments' }),
  onExposure: (event) => analytics.track('exposure', event),
})
chameleon
  .on('ready', ({ instances }) => console.info('instances loaded', instances.length))
  .on('error', ({ code, instance }) => {
    if (code === 'REFRESH_FAILED') console.warn('the store or a document could not be read')
    if (code === 'DOCUMENT_REFUSED') console.warn('a document was refused', instance)
    if (code === 'STORE_EMPTY') console.warn('the store lists no document')
  })

// Optional: hold your own startup back, for no longer than you choose.
try {
  await chameleon.waitUntilReady({ timeoutMs: 2000 })
} catch (error) {
  console.warn('starting on the defaults', error)
}
```

The store is first called after `createInBackground` has returned, so a listener added on the next
lines misses nothing. Invalid options throw at once. Nothing else is thrown: what was read and accepted
is served, and the rest is tried again at each refresh.

- **Before ready**, an instance with nothing loaded serves your default: `variation` and `experiment`
  are `null`, no exposure is recorded, and a `force` throws `FORCE_UNRESOLVED`. The first such
  `getVariation` of the object logs `NOT_READY`. `getAllInstances` and `getActiveInstances` are empty
  until the store has answered, `status().ready` is `false`, and the management calls work, since they
  read the store themselves.
- **After a partial load**, an instance whose document was refused (invalid, another format version, or
  a link or folder in its place; `DOCUMENT_REFUSED`) or could not be read (`REFRESH_FAILED`) serves its
  default the same way, while the others are served. The object is **not ready** until every document the
  store lists is loaded: the rule `create()` has.
- **`waitUntilReady()`** resolves when `status().ready` is `true`, and at once if it already is. Without
  `timeoutMs` it waits as long as it takes. With it (an integer from 1 to 2,147,483,647, or it rejects
  with a `RangeError`) it rejects after that time with a `StartupError` whose code is `NOT_READY`. Its
  message says what is missing (the store has not answered, or which instance is at fault and why), and
  its `cause` is the error `create()` would have rejected with. Loading goes on.
  When `close()` comes before ready, it rejects with the code `CLOSED`, and so does every later call: a
  program that tries again should stop there. To wait as long as it takes, leave `timeoutMs` out: no loop is needed.
- **Whoever waits for ready keeps the process running**: a pending `waitUntilReady()`, with or without
  `timeoutMs`, a `ready` listener that has not been told yet, and a `create()` that is still loading. So a server that opens its port only
  then does not end without a word while the store is down. Once nobody waits, nothing of the library
  holds the process open. With a store that is never read, a wait without `timeoutMs` or a `ready` listener
  holds it until `close()`.
- `CONFIG_STALE` follows at the tenth unsuccessful pass, counting the first one (about 4.5 minutes
  after the start at the default interval).

### Events: `on` and `off`

`chameleon.on(event, listener)` adds a listener and `chameleon.off(event, listener)` removes it; both
return the object, on one from `create` and from `createInBackground` alike.

| Event     | When                                                                                                                                                                       | The listener gets                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `ready`   | Once, when `status().ready` turns `true`. A listener added later is still told, once, right after `on` returns.                                                            | `{ instances: [{ name, configVersion }] }` |
| `change`  | Once ready, after a refresh or a `refreshInstance` that changed what is served from the store. Not for the load that made it ready, and not for a write this process made. | `{ changed, removed }`, names of instances |
| `refresh` | After each refresh that read what it had to, also when nothing changed. Not for an emptied store, nor the first listing that answers. After `change`.                      | `{ changed, removed }`                     |
| `error`   | For every warning or error the library logs, except `LISTENER_FAILED`. An `error` nobody listens to does nothing: it never throws and never stops the app.                 | `{ code, level, instance?, message }`      |

Listeners are called in the order they were added, and adding the same function twice calls it once.
An unknown event or a listener that is not a function is a `TypeError`. A listener may be async; it is
never awaited, and one that throws or rejects is logged as `LISTENER_FAILED` and does not stop the
others. What `create` logged while it was loading reaches an `error` listener added on the line after
`await`.

**The refresh.** After the first load the store is listed on a timer, and only documents whose version
changed are read again. A refresh that finds nothing new is one listing call (with `instances`, one conditional
read for each instance held). If the store fails or a
document is refused, the library keeps serving the last good copy of it; `REFRESH_FAILED`, then after
ten refreshes in a row that did not fully succeed `CONFIG_STALE`, say so, and `CONFIG_RECOVERED`
says it is over. A change made through the management calls in this process is served at once, before
the next refresh; a change made elsewhere (the CLI, another server) reaches a server within 1.1
intervals (the wait is jittered by up to 10 %) plus the time a pass takes. The `refresh` event fires after
a refresh that refused a document as well; it is skipped only when the store failed to answer or
listed nothing while documents are held, or a document could not be read.

**An emptied store is never silent.** A listing with no document, while this server holds one, keeps
the last copy of everything and logs `STORE_EMPTY`; a server that becomes ready with no document warns with the
same code. One document gone among others logs `INSTANCE_REMOVED` and that instance serves its
default. When the only document is deleted it looks like an emptied store, so deactivate its
experiment, wait until every server has refreshed (about 33 seconds with the default interval), then
delete the file.

## Name the part under test: `getInstance`

`chameleon.getInstance(name, { default, validate? })` returns the instance called `name`; the same
name with the same default returns the same instance. It is synchronous and does no I/O.

- `name` is 1 to 64 characters of lowercase letters, digits, `_` and `-`, starting with a letter or a
  digit (`^[a-z0-9][a-z0-9_-]{0,63}$`); anything else throws `INVALID_NAME`.
- `default` is the payload served when no experiment is live. It must be plain JSON data. Its shape is
  the shape every stored payload must have: the same JSON kinds all the way down, every key the
  default has, and possibly more keys. A payload that does not match is not served: that experiment
  gives everyone the default on that server, and `INVALID_PAYLOAD` is logged. A locale overlay whose
  merged payload does not match is treated differently: that locale is ignored for every arm of the
  experiment (those users get the arm's base payload), the experiment keeps serving, and
  `INVALID_PAYLOAD` is logged.
- `validate`, optional, replaces the shape check: `(payload: unknown) => payload is T`. It must return
  exactly `true` for an acceptable payload, and the default must pass it. A throw counts as failing.
- The same name with a different default throws `DEFAULT_MISMATCH`.

## Serve a user: `getVariation`

`instance.getVariation(id, { locale?, force? })` is synchronous and in memory. It never returns
`null` and never throws, except for a `force` that names nothing that can be served.

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })

const view = paywall.getVariation('user-42', { locale: 'es-MX' })
view.data // the arm's payload for that locale, or the default
view.variation // the arm's name, or null
view.experiment // the experiment's name, or null
view.forced // true on a QA override; absent otherwise
```

- **The id** is a non-empty string of at most 256 UTF-8 bytes, or a safe integer, which is turned into
  its decimal digits (`123` and `'123'` give the same arm). Anything else is not bucketed: the user
  gets the default with `variation: null`, and `INVALID_ID` is logged. The id travels in every
  exposure to your analytics, so hash personal data such as an email address before passing it.
- **The result.** `data` is the arm's payload, or the default, deep-frozen, so changing it throws in
  strict mode and cannot change what the next request gets. `variation` and `experiment` are the arm
  and the experiment the user is in, or `null` and `null` when no experiment is live, the instance has no
  document, the live experiment's payload fails the check on this server, or the id is invalid. The object is frozen too, and calls that get one arm in one language return the same one, so
  do not use it to tell two calls apart.
- **Assignment** is a pure function of the id, the experiment's seed and the split table, so a user
  keeps their arm across servers, restarts and revisions of a payload. Any change of id can change the
  arm. [Why every experiment has its own seed](../../guide/assignment.md#why-every-experiment-has-its-own-seed).
- **`locale`** is a tag such as `es-MX` (`es_MX` is read the same). The payload is matched on the canonical tag, then on the
  language alone (`es`), then falls back to the arm's base payload. An absent, `null`, ill-formed or
  over-long locale (more than 35 characters, the practical limit of a tag) means no locale, with no
  error and no log line.
- **`force: { experiment, variation }`** serves that arm of that experiment, whether it is live,
  stopped or a draft, so QA can see a variation without being assigned to it. The id is not read, a
  forced view is never an exposure, and it never falls back to bucketing. It throws a `ValidationError`
  with code `FORCE_UNRESOLVED` when the experiment is not on the instance (an archived one is not
  held), has no such variation, or cannot be served on this server because a payload failed its check.

### How fast it is

`getVariation` reads memory only, so its cost is CPU time. These figures come from `pnpm bench`; they
are a measurement on one machine, not a promise, and the default object, the payloads and the id
lengths are the bench's own (payloads of 40 items; ids of 36 ASCII characters, 46 in the row that is
not ASCII). What grows with traffic and what it costs is in
[limits and scale](https://github.com/openchameleon/openchameleon/blob/main/guide/limits-and-scale.md).

<!-- bench:begin (written by scripts/bench.mjs) -->

Measured on 2026-12-30, Node 24.22.3, Apple M3 Pro, one core, in memory.

| Calls per second                | 1 instance | 250 instances |
| ------------------------------- | ---------: | ------------: |
| a live experiment               |  4,080,229 |     2,875,740 |
| with a locale                   |    442,134 |       409,089 |
| an id that is not ASCII         |  1,151,438 |     1,005,029 |
| no `onExposure`                 |  6,149,384 |     4,391,229 |
| no live experiment              |  2,609,044 |     2,386,515 |
| an invalid id                   |  4,251,844 |     2,852,014 |
| a forced view                   | 12,495,054 |     6,052,277 |
| `peekVariation`, never recorded |  2,921,597 |     2,161,839 |

| With 250 instances                    | Measured |
| ------------------------------------- | -------: |
| Start: `create()` over a local folder |    73 ms |
| One refresh with nothing changed      |  35.2 ms |
| Heap held per instance                |    48 KB |

<!-- bench:end -->

## Exposure: `onExposure`

`onExposure` is called when a user is put in a variation and shown it. Send it to your analytics; the
library sends nothing anywhere itself.

An exposure is made by construction, in exactly one place: where an id is put in an arm. An id put in
an arm records one exposure, unless the code asked to look first; then the exposure is recorded by the
function, or sent from the data, that came with the answer. The default, a forced view and an invalid id record none. The event has these
fields and nothing else; it never carries the payload, the locale or anything else about the user:

```ts
import type { ExposureEvent } from 'openchameleon'

const example: ExposureEvent = {
  schemaVersion: 1,
  instance: 'paywall',
  experiment: 'paywall-2026',
  variation: 'slideshow',
  unit: 'user', // what the experiment's ids identify
  unitId: 'user-42', // the id as the string the assignment used: 42 and '42' both give '42'
  revision: 1, // the experiment's revision the user was served
  configVersion: '9b74c9897bac', // SHA-256 of the instance document's bytes that decided it (shortened here)
  algorithmVersion: 2,
  timestamp: '2026-11-26T00:00:01.234Z', // ISO 8601 in UTC with milliseconds
  exposureKey: '["paywall","paywall-2026","slideshow","user-42"]',
}
```

- **Repeats, and no retry.** The library calls `onExposure` once for each `getVariation` that puts an
  id in an arm, and once for each `record()` of a peek that did, so a user served on every request gives one call per request. It retries nothing: an
  event your code loses is gone, unless that user is served again. Every repeat of one exposure has
  the same `exposureKey`, which has no revision, `configVersion` or time, so a payload fix is not a new
  exposure. The library does not de-duplicate, so its memory does not grow with the number of users:
  drop repeats in your pipeline by `exposureKey`.
- **Synchronous and never awaited.** The function is called once, after the result is built. A throw
  or a rejected promise is caught and logged as `ON_EXPOSURE_FAILED` (the error's name and code, never
  its message, which can hold the event); nothing reaches the caller of `getVariation`.
- **Missing `onExposure`** (absent, `null` or not a function): one `EXPOSURES_NOT_RECORDED` warning at
  startup, and nothing is recorded.

## Look now, record later: `peekVariation`

`instance.peekVariation(id, { locale?, force? })` answers as `getVariation` does, and records nothing:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })

const { view, exposure, record } = paywall.peekVariation('user-42')
view.data // what getVariation would have returned, the same object
exposure // the event as plain, frozen data, stamped now; null for the default, a forced view or an invalid id
record() // the user has been shown it: calls onExposure, stamped now, once at most
```

`record()` records what was served at the peek, even if the experiment changed since. It never throws, and a failing
`onExposure` is logged as `ON_EXPOSURE_FAILED`. `exposure` is there without an `onExposure` too, to send from anywhere
later. A user who is peeked and never
recorded, by this or any other call, is left out of the result, and recording must not depend on the
arm. Three examples are in the usage guide, [Look now, record later](../../guide/usage.md#look-now-record-later).

## Manage experiments

The management calls change the stored documents. Each is one read of the instance's document from the
store, a pure change, and one compare-and-set write; it resolves to the new state, or rejects with a
typed error and writes nothing. They are on every instance, on `chameleon.manage(name)` and on the
handle the static `OpenChameleon.manage(name, { storage })` resolves to.

| Call                                                                     | What it does                                                                                                                                         |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createExperiment(spec, control, variations, splits, options?)`          | Adds a draft at revision 1. The first one on an instance creates its document. `splits` are whole-number percentages, control first, adding to 100.  |
| `updateExperiment(ref, changes, options?)`                               | Changes payloads or overlays (a new revision), a never-live draft's arms and splits, or the label and notes alone.                                   |
| `activateExperiment(ref, options?)`                                      | Makes a draft or stopped experiment live; refused while another is live.                                                                             |
| `deactivateExperiment(ref, options?)`                                    | Stops the live experiment; users get the default.                                                                                                    |
| `swapExperiment(from, to, options?)`                                     | Stops `from` and makes `to` live in one write, so no moment serves the default. Resolves to `{ from, to }`.                                          |
| `archiveExperiment(ref, options?)`, `unarchiveExperiment(ref, options?)` | Archive a draft or stopped experiment (servers drop it from memory); bring an archived one back as stopped.                                          |
| `deleteExperiment(ref, options?)`                                        | Removes an archived experiment, history included; resolves to it as it was.                                                                          |
| `getActiveExperiment()`                                                  | The live experiment as this handle last knew it, or `null`. Synchronous.                                                                             |
| `getAllExperiments()`                                                    | The draft, live and stopped experiments as this handle last knew them. Synchronous.                                                                  |
| `getAllArchivedExperiments()`                                            | The archived experiments, read from the store now. Unlike the calls above, it returns a `Promise` that resolves to the list.                         |
| `readExperiments()`                                                      | Every experiment in every state and the document's `version`, from one read of the store now. Resolves to `{ version, configVersion, experiments }`. |

The shapes the calls take and return:

| Shape                             | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| spec (`createExperiment`'s first) | `name` (required, the name rule); `label` (optional text for people, no control characters, may repeat); `notes` (optional, [below](#notes-on-an-experiment)); `unit` (optional, what the ids identify, non-empty text with no control characters; default `'user'`).                                                                                                                                                                            |
| arm (control and each variation)  | `{ name, data, locales? }`: `name` follows the name rule and is unique in the experiment; `data` is the payload; `locales` maps a locale tag to its overlay.                                                                                                                                                                                                                                                                                     |
| `updateExperiment`'s `changes`    | any of `control` (an arm), `variations` (arms), `label` (text), `notes` and `splits` (percentages, control first).                                                                                                                                                                                                                                                                                                                               |
| the `Experiment` result           | `name`, `label?`, `notes?`, `unit`, `state`, `revision`, `continueFrom?`, `splits`, `control`, `variations` (each `{ name, data, locales }`, the overlays as stored), `createdAt`, `updatedAt`, `activatedAt`, `deactivatedAt` and `archivedAt` (each `null` until it happens), `history` (oldest first: `{ change, at, revision, with?, operator? }`) and `configVersion`, the version of the document it was read from or that the write left. |

Two rules govern `changes`. First, arms are matched by name and only the arms named change, unless
`splits` is given on a draft that has never been live and was not made with `continueFrom`: then
`variations` is the whole new list of arms, and `splits` has one percentage per arm. Adding an arm
without `splits` is refused with `INVALID_SPLIT_TABLE`. Second, once an experiment is or was live, or a
draft was made with `continueFrom`, a change to the splits, the arm names or the set of arms is refused
with `LIVE_CHANGE_REFUSED`; only payloads and overlays of existing arms (a new revision), and the label
and notes (no new revision), can change.

The `splits` of a result, handed back exactly, count as unchanged, including a carried or imported split that
is not in whole percentages (50.01 and 49.99). Any other value must be a whole-number percentage.

`options` is `{ operator?, expectedVersion? }`: who made the change, recorded in the history as given and
not verified, and the version of the document you worked from (below). `createExperiment` also takes `continueFrom`, the name of an earlier experiment whose seed and split the
new one takes, so every user keeps their arm; it requires the same unit and arm names, and `splits` is
left out (`undefined`). A change that leaves the document unchanged resolves without a write.

**Apply a change only if nothing moved: `expectedVersion`.** Every call reads the document when it is
called, so on its own it applies to whatever is stored at that moment. To say "only if it is still the
version I showed", read with `readExperiments()` and pass its `version` as `expectedVersion`. If the
stored document is no longer that version the call rejects with `CONFLICT` and writes nothing, even
when the change would have been refused or would have changed nothing on the newer document. The
version is an opaque string; `null` means the instance had no document, so a first `createExperiment`
with `expectedVersion: null` is refused once someone else has created one. It is not the `configVersion` that
every result has: the two are equal with the file adapter and never with S3, where passing it is always a `CONFLICT`. Without the option a call
behaves as it always has.

An experiment moves between states like this. A move that is not in the diagram is refused:
`EXPERIMENT_IS_LIVE` for an archive of the live one, `NOT_ARCHIVED` for a delete of one that is not
archived, and `INVALID_STATE` for every other (for example activating a live one, or changing the
payloads of an archived one; only its label and notes may change there):

```text
 draft ──activate──► live ──deactivate──► stopped ──activate──► live
   │                  │                      │
   └──archive──┐      └─ archive refused     └──archive──┐
               ▼        (EXPERIMENT_IS_LIVE)             ▼
            archived ──unarchive──► stopped          archived ──delete──► gone
```

```ts
import { mkdirSync } from 'node:fs'
import { OpenChameleon, file } from 'openchameleon'

mkdirSync('./experiments', { recursive: true }) // the file adapter never creates its folder

// A script or CI job with no default and no server: one document read, no timer, no warning.
const admin = await OpenChameleon.manage('paywall', { storage: file({ dir: './experiments' }) })

const draft = await admin.createExperiment(
  { name: 'paywall-2026', label: 'Paywall test' },
  { name: 'control', data: { layout: 'classic', trialDays: 7 } },
  [{ name: 'slideshow', data: { layout: 'slideshow', trialDays: 7 } }],
  [50, 50],
  { operator: 'alice' },
)
draft.state // 'draft'

const live = await admin.activateExperiment({ name: 'paywall-2026' }, { operator: 'alice' })
live.state // 'live'
```

- **Locale overlays.** An arm may carry `locales`, a map from a locale tag to an overlay: only what
  differs from the arm's `data`, in the payload's own shape. The arms of an experiment must cover the
  same locales (`LOCALES_INCOMPLETE`), and the check applies whatever the state: on create, update,
  activate and swap alike.
- **Which handle checks payloads.** On an instance a payload that `createExperiment` or
  `updateExperiment` writes is checked against the default's shape or `validate` (`INVALID_PAYLOAD`,
  locale overlays merged over their base included). `chameleon.manage(name, options)` and the static
  `manage` do the same when you give them a `default`, a `validate` or both
  ([below](#check-payloads-on-a-handle-that-does-not-serve)). Without either, nothing is checked there.
  `activateExperiment` and `swapExperiment` check no payload on any handle, so a payload stored through a
  handle without a default can still be activated: a server then serves its default and logs
  `INVALID_PAYLOAD`. Every server checks a payload when it loads it.
- **The static `manage`** reads only that instance's document: no listing, no timer, no log line and
  no exposure warning, so another instance's broken document cannot stop it. It rejects with
  `StartupError` when that document cannot be read, and with `INVALID_NAME` for a bad name. An app that
  serves and manages in one process uses an instance or `chameleon.manage(name)`. Its options are
  `storage` (required; a missing one rejects with a `TypeError`), `default` and `validate` (optional,
  see below), `maxDocumentBytes` and `maxLocaleValues`
  (both as in `create`: a positive integer or a `RangeError` rejection; a stored document over a limit
  rejects with `INVALID_DOCUMENT` at open, and a write that would exceed it with `DOCUMENT_TOO_LARGE`). It
  logs nothing.
- **Which copy the listings read.** On an instance or `chameleon.manage(name)`, `getActiveExperiment()`
  and `getAllExperiments()` show what this process serves, and a write through any of them is served by
  `getVariation` at once. The static handle holds the document it last read or wrote.
- **Adapters without compare-and-set.** A write through an adapter that does not declare conditional
  writes rejects with `CONDITIONAL_WRITES_UNSUPPORTED`; the library never degrades to last write wins.
- **A lost race.** When another write landed first, the call rejects with `CONFLICT` and writes
  nothing: read again and retry. With `expectedVersion` the race can be older than the call: a
  document that changed after your `readExperiments()` is refused the same way.

### Check payloads on a handle that does not serve

A script or an admin tool has no instance, so give the handle what the application gives `getInstance`,
and a payload the application could not show is refused when it is written:

```ts
import { OpenChameleon, file } from 'openchameleon'

const admin = await OpenChameleon.manage('checkout', {
  storage: file({ dir: './experiments' }),
  default: { text: 'Give', color: 'green' }, // or validate, or both
})
// A payload that came from a form or a file, so TypeScript could not check it: it has no color.
const fromAForm = JSON.parse('{ "text": "Donate" }')
// Rejects with INVALID_PAYLOAD and writes nothing.
await admin.createExperiment(
  { name: 'button-2027' },
  { name: 'control', data: { text: 'Give', color: 'green' } },
  [{ name: 'donate', data: fromAForm }],
  [50, 50],
)
```

`default` and `validate` mean what they mean to `getInstance`, and fail the same way: a default that is
not plain JSON data or that fails its own `validate` is `INVALID_PAYLOAD`, a `validate` that is not a
function is a `TypeError`. A `default` that is given is judged even when it is `undefined`, as after a
lookup that found nothing, and is refused. `validate` may be given alone, since nothing is served from the
handle. The payload types follow the default or the `validate`; without either they are any JSON value,
unless you name a type (`manage<Button>(name)`), which types the calls and their results and checks
nothing. What is read back from the store is never checked, with a default or without.
`chameleon.manage(name, { default, validate })` is the same on a running server: it registers no
instance, and its default is not compared with the one `getInstance` was given. Keep the two the same,
or the handle accepts what the servers refuse.

### Notes on an experiment

A few short texts that travel with an experiment, for people and admin tools: what it should improve, who owns it, a
link. They are never used for serving: no variation, exposure, event or log line holds one, and no error message
quotes one.

```ts
import { OpenChameleon, file } from 'openchameleon'

const admin = await OpenChameleon.manage('paywall', { storage: file({ dir: './experiments' }) })
await admin.updateExperiment(
  { name: 'paywall-2026' },
  { notes: { goal: 'More trials started', owner: 'growth', link: 'https://example.com/plan' } },
  { operator: 'alice' },
)
const { experiments } = await admin.readExperiments()
experiments[0]?.notes?.owner // 'growth'
```

- Give them to `createExperiment` (`spec.notes`) or `updateExperiment` (`changes.notes`). An update **replaces all of
  them**; `{}` removes them. An experiment with none has no `notes` field.
- At most 20 notes. A key follows the name rule (1 to 64 of lowercase letters, digits, `_` and `-`, starting with a
  letter or digit). A value is 1 to 1,000 characters (a JavaScript string's length) and may hold line breaks, but no
  other control character. Anything else is `INVALID_NAME`, except the keys `constructor`, `prototype` and `__proto__`,
  which are `INVALID_PAYLOAD` as [everywhere](#payload-keys-that-are-refused). Nothing is written either way.
- Changing them is allowed in every state, archived included. It adds no revision and moves nobody, and it records a
  `notes` entry in the history (creating with notes records only the `create`). The same notes in another order change
  nothing.
- `continueFrom` copies the earlier experiment's seed and split and nothing else: not its label, and not its notes.
- They are stored as you write them, and everybody who can read the store can read them: put no password and no personal
  data there, and a team rather than a person as the owner.

**Before the first change of a note, be sure that you will not go back to 0.3.x: removing the notes does not undo it.
Move every server and every tool to 0.4.0 first.** A change of
notes is written into the experiment's history, and 0.3.x refuses a document with such an entry, after
`--clear-notes` too (measured with 0.3.1, which read it again only once that experiment was archived and deleted,
losing its history and seed). `create()` then fails for the whole process, not for that instance alone; a server
started with `createInBackground` serves defaults with `status().ready` false; and a running server keeps its last
good copy and gets no newer change. So restarts and new machines are hit too. Notes given at creation add no entry,
but any change made with 0.3.x drops the notes of every experiment in the document.

## The other `Chameleon` calls and `close`

- `chameleon.manage(name, options?)` is the management handle for an instance without `getVariation`,
  for code that manages but does not serve. A `default` or `validate` in `options` only checks what is
  written through it.
- `chameleon.getAllInstances()` is the name of every instance whose document this server holds, in alphabetical
  order, as of the last refresh: every one in the store, unless the `instances` option names some.
- `chameleon.getActiveInstances()` is the name of every one of them whose document has a live experiment,
  in alphabetical order.
- `chameleon.status()` says what this server holds: `ready`, `lastGoodRefreshAt` and each instance's
  `configVersion`. It is synchronous, reads memory only and never throws, also after `close`
  ([below](#what-this-server-holds-status)).
- `chameleon.refreshInstance(name)` reads one instance's document from the store now
  ([below](#read-one-instance-now-refreshinstance)).
- `chameleon.releaseInstance(name)` lets an instance go, with the `instances` option
  ([below](#hold-only-some-instances)).
- A `record()` of a peek still calls `onExposure` after `close()`, so record before you close your sender.
- `chameleon.close()` stops the refresh loop, clears the timer and resolves at once; it is safe to
  call twice. A refresh already running starts no further read, applies nothing, logs nothing and
  no listener is called after `close`. Calls made after `close` keep working on the last snapshot. The timers never keep the process
  alive (a `create()` still loading and waiting for `ready` do), but call `close` in scripts and tests so they exit cleanly.

### What this server holds: `status()`

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

chameleon.status()
// {
//   ready: true,
//   lastGoodRefreshAt: '2026-12-26T02:42:16.479Z',
//   instances: [{ name: 'paywall', configVersion: 'ca043e22251f57fd159008cef313a556b3726f343329a7c8cadfef93de01e8eb' }],
// }
```

- **`ready`**: true once everything the store lists has been loaded, the same rule by which `create()` resolves: the
  listing answered, and every document in it was read and accepted. From then on it stays true: a later bad document,
  failed read or outage changes nothing the server already serves. So one that starts while a document is broken is not
  ready until that document is repaired or removed; one that starts with a new store and no experiment yet is, and
  `STORE_EMPTY` says so in the log. Use it as a readiness probe. It
  says nothing about one particular instance: if one must be there, look for it in `instances`. Nor does it say that your
  code accepts the stored payloads: that is the `INVALID_PAYLOAD` line.
- **`lastGoodRefreshAt`**: when the last refresh that fully succeeded started (UTC), or `null` when none has. A
  refresh that could not read the store, listed nothing while documents are held, or refused or could not
  read a document does not move it. Alert on its age, at several times your refresh interval, and do not take
  servers out on it: one refused document stops it on every server at once while the other experiments stay
  current.
- **`instances`**: each instance whose document this server holds, by name, with the SHA-256 of that document (the `configVersion` of exposure
  events). Servers that report the same `configVersion` for an instance hold the same document. An experiment
  whose payload your code's check refuses (`INVALID_PAYLOAD`) is held and not served.

The [runtime's table](src/runtime/README.md#what-status-answers) says what it answers in every state.

### Read one instance now: `refreshInstance`

A server re-reads the store on its timer, so a change reaches it up to about 33 seconds later. That is fine for a page: a user sees
the default a little longer. For something sent once, such as an email, it is not. `refreshInstance` closes that gap for one instance:

```ts
import { file, OpenChameleon } from 'openchameleon'

const storage = file({ dir: './experiments' })
const chameleon = await OpenChameleon.create({ storage, onExposure: (event) => console.log(event) })

// whoever starts the test learns which version of the document has it
const admin = await OpenChameleon.manage('campaign-123', { storage })
const live = await admin.activateExperiment({ name: 'subject-test' })

// each server that is about to send makes sure that it holds that one
const held = await chameleon.refreshInstance('campaign-123', { configVersion: live.configVersion })
if (held.configVersion !== live.configVersion)
  throw new Error('another version is in the store now')
```

```text
Figure: one server and a test that starts between two refreshes (expected)

 refresh            test activated                                     refresh
 ───┬──────────────────────┬──────────────────────────────────────────────┬───►
    │                      │  getVariation: the default, no exposure      │  getVariation: the test
    │                      │
    │                      └─► refreshInstance: one read ─► getVariation: the test
```

- **One read of one document**, never a listing. It resolves to `{ configVersion }`: the version this server then holds, or `null` when the
  store has no document for the name, and the instance then serves its default.
- **With `configVersion`** nothing is read when that version is held already, so it can be called for every page of a list. Otherwise the
  document is read once, and what comes back can be another version still: compare, as above. **Every** change makes a new version, also a new
  label or a change to another experiment of the instance, so do not edit the instance while something is being sent.
- **Calls that wait at the same time share a read**, but none is answered from a read that began before it was made, unless that read brought the
  version it asks for. Such a read may have missed the change.
- **An older document never comes back.** A scheduled refresh that asked the store earlier, or a late answer to a write of this process, does not replace what was read.
- **When it fails** it rejects with a `StorageError` (`STORAGE_FAILED`): the store cannot be read, did not answer within 30 seconds, or
  holds a document that is refused. A call that has to wait for another one's read first can take a minute. What this server holds keeps serving. After `close()` it rejects with `CLOSED`, unless the version asked for is the one held.
- It raises `change` when it brought something new, once the server is ready, and never `refresh`. `lastGoodRefreshAt` does not move, since it says nothing about the
  other instances. On an object from `createInBackground` it works before the store could be listed.

### Hold only some instances

By default a server holds every instance in the store: one listing at each refresh, and a read of what changed. That is the simplest and, for an application's own
instances, the cheapest. It stops being so when a store collects thousands of instances of which a server needs a few, such as one for each campaign that was ever sent.
The `instances` option names the ones to hold:

```ts
import { file, OpenChameleon } from 'openchameleon'

const chameleon = await OpenChameleon.create({
  storage: file({ dir: './experiments' }),
  instances: [], // none yet; or names: ['checkout', 'search']
  onExposure: (event) => console.log(event),
})

await chameleon.refreshInstance('campaign-123') // read it now, and hold it from here on
const campaign = chameleon.getInstance('campaign-123', { default: { subject: 'News for you' } })
campaign.getVariation('user-1')

chameleon.releaseInstance('campaign-123') // the campaign is sent: forget it; its document stays in the store
```

```text
Figure: what a refresh reads (expected)

 without the option       list the store ─► read each document that is new or changed
 instances: ['a', 'b']    read a, if changed · read b, if changed            the store is never listed
```

- **What is held is what is refreshed**: the names given, those `refreshInstance` read, and those written through this object, a stop or a label included. `OpenChameleon.manage(name)` holds nothing, so
  it is the one to use where many instances are only managed.
- **Everything speaks about the instances asked for**: `create()` rejects for a fault in one of them only, `status().ready` and the events are about them, and `getAllInstances()` lists
  the ones held. A name that has no document does not hold up the start: `INSTANCE_NOT_FOUND` names it, and it is loaded once it exists.
- **An instance that is served but not held** gives its default, records nothing and is logged once as `INSTANCE_NOT_LOADED`. That is also how a mistyped name shows.
- **`refreshInstance` takes an instance on** only when the store has a document for it. When the store cannot be read, it rejects and nothing is held: call it again.
- **`releaseInstance` forgets everything about an instance** on this server: its document, its refreshes and what `getInstance` returned, which serves its default from
  then on and says so in the log once. Call it when nothing uses the instance any more, not after each request. To use it again, call `refreshInstance` and `getInstance` again. Without the option it throws a `TypeError`.
- **When every document held is missing at once**, the server keeps what it has and logs `STORE_EMPTY`, as with an emptied store: that is a wrong place, not a clean-up. It keeps them too when some are missing and none of the others could be read; the log then speaks of the read that failed.
- On Amazon S3 the servers still need `s3:ListBucket`: without it S3 answers "access denied" for a document that does not exist, and the start fails.

[What each choice costs](../../guide/limits-and-scale.md#all-instances-or-only-some) is in the guide.

## The file adapter: `file()`

`file({ dir })` is a storage adapter over one folder: each instance document is `<dir>/<name>.json`.
It is for local development, tests and a document shipped with a deploy, on one machine: Linux, macOS
or Windows. It is not for several servers: it relies on the operating system letting one process
create a file exclusively, which is not reliable on network file systems such as NFS. For anything
shared between machines use a bucket.

- **`dir` must already exist.** The adapter never creates it: with the folder missing (or not a
  folder), `create` and the static `manage` reject with `STORE_UNREACHABLE`, whose message says the
  folder may be missing (it names no path). Create it first, as the examples do.
- A relative `dir` is resolved once, when `file()` is called.
- Every write takes `<name>.json.lock`, checks the document's version, writes a temporary file and
  renames it over the document, so a reader sees the old file or the new one and two writers holding
  the same version cannot both win. A lock older than 10 seconds, left by a crashed writer, is broken.
- A version is the SHA-256 of the file's bytes, in lowercase hexadecimal.
- **It skips anything that is not a regular file, and says so.** A link named `<name>.json` is never
  followed: `list` returns its key in `skipped`, and reading one fails. At startup `create()` rejects with
  `INVALID_DOCUMENT` naming that instance. Later, and with `createInBackground`, the runtime logs
  `DOCUMENT_REFUSED` (level `error`) with the check `not-a-regular-file` on each refresh while it is
  there, at most once per instance per minute. A folder or a device with such a name is reported
  the same way. A skipped name is treated as absent: a copy already served for it is dropped and the
  defaults serve until a regular file is back. Mount or copy real files into `dir`.
- **An oversized file is refused on its own.** The listing never reads a file larger than
  `maxDocumentBytes`: it lists the version `oversize:<bytes>`, and the read that follows answers
  `tooLarge`. At a refresh only that instance is refused (`DOCUMENT_REFUSED`) and the rest keep serving;
  at startup `create()` rejects with `INVALID_DOCUMENT` naming that instance, instead of `STORE_UNREACHABLE`
  (with `createInBackground`, only that instance serves its default).
- Only regular files named `<name>.json` with a valid instance name are listed; other files,
  uppercase names, lock and temporary files and nested folders are skipped.

```ts
import { mkdirSync } from 'node:fs'
import { OpenChameleon, file } from 'openchameleon'

mkdirSync('./experiments', { recursive: true })

const chameleon = await OpenChameleon.create({ storage: file({ dir: './experiments' }) })
await chameleon.close()
```

There is no in-memory adapter: tests and scripts use `file()` on a temporary folder.

## `openchameleon/adapter-kit` and `openchameleon/testing`

**`openchameleon/adapter-kit`** is for writing a storage adapter. It exports the `IStorageAdapter`
interface (`read`, `write` and `list`, each returning a typed result, plus a `capabilities` object;
`list(prefix, { maxBytes? })` takes the same size limit as `read`, and its result may carry `skipped`,
the keys named like documents that the adapter will not serve, which the runtime logs as
`DOCUMENT_REFUSED`), its result types, the six failure kinds (`notFound`, `conflict`, `accessDenied`,
`unreachable`, `tooLarge`, `failed`), listed in the constant `STORAGE_FAILURE_KINDS`, with
`storageFailure(kind)` to build one, and the helpers `instanceKey`, `instanceNameFromKey`,
`normalizePrefix`, `probeKey` and `isValidName`. Someone writing a third-party adapter starts here:
implement `IStorageAdapter`, return the failure kinds instead of throwing, then run the conformance
suite from `openchameleon/testing` against it. Keys
are relative to the adapter's own root. An adapter that reads documents answers `failed` for a
`maxBytes` that is not a positive whole number (`list` also accepts none or `Infinity`), and an adapter
that wraps another passes `list`'s options through whole, or the size limit is silently dropped. Its
types resolve under `node16`, `nodenext` and `bundler` module resolution.

**`openchameleon/testing`** is the conformance suite every adapter must pass. `conformanceChecks(factory)`
returns a list of named checks, `{ name, run() }`, each against a fresh empty store the factory
makes. The factory returns `{ adapter, cleanup? }`; the optional `cleanup` (sync or async) is called
after each check, pass or fail, to remove whatever the factory created. You run them inside your own test runner, and the suite imports none. `probeStaleWrite(adapter)`
is the stale-write probe on its own. An adapter that passes is one the library can trust with
compare-and-set.

```ts
import { conformanceChecks } from 'openchameleon/testing'
import { file } from 'openchameleon'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const checks = conformanceChecks(() => ({
  adapter: file({ dir: mkdtempSync(join(tmpdir(), 'conformance-')) }),
}))

for (const check of checks) {
  await check.run() // rejects with a message naming the check when the adapter breaks the interface
}
```

## Exported types

Names only; each is exported as a type.

- `openchameleon`: `ArmInput`, `Chameleon`, `ChameleonErrorOptions`, `ChameleonEvent`, `ChameleonEvents`, `ChameleonListener`, `ConflictErrorCode`,
  `CreateExperimentOptions`, `CreateOptions`, `ErrorCode`, `ErrorInfo`, `Experiment`, `ExperimentArm`,
  `ExperimentChanges`, `ExperimentRef`, `ExperimentSpec`, `ExperimentState`, `ExperimentsRead`, `ExposureEvent`,
  `FileAdapterOptions`, `GetVariationOptions`, `HistoryEntry`, `Instance`, `InstanceOptions`,
  `JsonValue`, `LogCode`, `LogFields`, `LogLevel`, `Logger`, `ManageOptions`, `ManagementHandle`,
  `NotFoundErrorCode`, `PayloadCheckOptions`, `PeekedVariation`, `ReadyInfo`, `RefreshInfo`, `RuntimeStatus`, `StartupErrorCode`,
  `StorageErrorCode`, `Swapped`, `ValidationErrorCode`, `Variation`, `VariationKey`, `WriteOptions`.
- `openchameleon/adapter-kit`: `AdapterCapabilities`, `IStorageAdapter`, `ListEntry`, `ListOptions`,
  `ListResult`, `ListSucceeded`, `ReadFound`, `ReadOptions`, `ReadResult`, `ReadUnchanged`, `StorageFailure`,
  `StorageFailureKind`, `WriteResult`, `WriteSucceeded`.
- `openchameleon/testing`: `AdapterFactory`, `AdapterHarness`, `ConformanceCheck`,
  `StaleWriteProbeProblem`, `StaleWriteProbeResult`.

## Payload keys that are refused

The keys `__proto__`, `constructor` and `prototype` are refused at any depth, in a stored document, a
payload or a locale overlay, including their JSON-escaped spellings. A payload that has one is rejected
with `INVALID_PAYLOAD` when written, and a stored document that has one is refused when read. This is
the standard defence against prototype pollution. A payload must also be plain JSON data: no
`undefined`, functions or class instances.

## Errors

Every error the library raises is a `ChameleonError` with a stable `code`, and none of their messages
holds a user's id, a payload or a stored key. Branch on `code`, which keeps working when two copies of
the package are loaded and `instanceof` cannot match across them. `ChameleonError` is the base class;
the subclasses are `StartupError`, `ValidationError` (with its subclass `InvalidSplitTableError`),
`ConflictError`, `NotFoundError` and `StorageError`, all exported.

| Code                             | Class             | Raised when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | What you see                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORE_ACCESS_DENIED`            | `StartupError`    | `create` or the static `manage` is refused by the store (`createInBackground` serves defaults instead)                                                                                                                                                                                                                                                                                                                                                                                                     | `create` or `manage` rejects; check credentials and permissions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `STORE_UNREACHABLE`              | `StartupError`    | the store cannot be reached or failed, a pass over it timed out, or the adapter threw (the throw is the `cause`; `createInBackground` serves defaults instead)                                                                                                                                                                                                                                                                                                                                             | `create` or `manage` rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `UNKNOWN_FORMAT_VERSION`         | `StartupError`    | a document has another format version: written by a newer release, or by an earlier one (`createInBackground` does not reject)                                                                                                                                                                                                                                                                                                                                                                             | rejects, naming the instance and which it is; upgrade the library; a document from an earlier release: move it out of the store's folder and keep it, then create its experiments again (or import them again if they came from aws-chameleon)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `INVALID_DOCUMENT`               | `StartupError`    | a document is too large, not UTF-8, not JSON or breaks a rule, or a link or a folder has its name (`createInBackground` does not reject)                                                                                                                                                                                                                                                                                                                                                                   | rejects, naming the instance and the rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `NOT_READY`                      | `StartupError`    | `waitUntilReady` passed its `timeoutMs`; loading goes on                                                                                                                                                                                                                                                                                                                                                                                                                                                   | the promise rejects; after a timeout, loading goes on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CLOSED`                         | `StartupError`    | `waitUntilReady` was waiting when `close()` was called, or was called after it, and the experiments were never loaded; or `refreshInstance` was running or called after `close()` for a version not held. Do not try again                                                                                                                                                                                                                                                                                 | the promise rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `INVALID_NAME`                   | `ValidationError` | a name, label, unit, operator or locale breaks its rule: an instance, experiment, arm or `continueFrom` name breaks the name rule; a label has a control character; a note breaks its rule (more than 20, a key that breaks the name rule, a value that is empty, over 1,000 characters or has a control character other than a line break); a unit or operator is empty or has one; two arms of an experiment share a name; a locale tag is malformed, over 35 characters or repeated in another spelling | the call throws or rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `INVALID_PAYLOAD`                | `ValidationError` | a default or written payload is not plain JSON, has a forbidden key, or fails the shape check or `validate`                                                                                                                                                                                                                                                                                                                                                                                                | the call throws or rejects; a stored base payload that fails is logged and its experiment is not served; a stored locale overlay that fails is logged and that locale is ignored, the experiment still serving                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DOCUMENT_TOO_LARGE`             | `ValidationError` | a management read finds a document over `maxDocumentBytes`, or a write would make one or would pass `maxLocaleValues` (500,000 by default) payload values across its locales, or the store refuses the body for its size                                                                                                                                                                                                                                                                                   | the call rejects. A write that would grow the document past the limit: archive and delete experiments, or raise `maxDocumentBytes` in code (the CLI is capped at 1 MiB); where not even archiving fits, archive and delete with a `manage` handle with a larger one. A stored document already over the limit, which every management call reads first: only raising `maxDocumentBytes` helps, because deleting needs that read. A body the store refuses for its size, though within `maxDocumentBytes`: the store's own limit is lower; delete archived experiments, or raise the store's limit and keep `maxDocumentBytes` no higher than it. A write past `maxLocaleValues`: use fewer locales or smaller payloads, archive old experiments, or raise `maxLocaleValues` on every server and tool (the CLI is fixed at 500,000). A stored document already over it is `STORAGE_FAILED` on a management call, and only a higher limit helps |
| `INVALID_SPLIT_TABLE`            | `ValidationError` | the splits are not whole-number percentages, one per arm, adding to 100                                                                                                                                                                                                                                                                                                                                                                                                                                    | the call rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `DEFAULT_MISMATCH`               | `ValidationError` | `getInstance` is called again with the same name and a different default                                                                                                                                                                                                                                                                                                                                                                                                                                   | `getInstance` throws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `FORCE_UNRESOLVED`               | `ValidationError` | `getVariation` or `peekVariation` has a `force` that names no servable experiment or variation, or is malformed                                                                                                                                                                                                                                                                                                                                                                                            | `getVariation` throws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `EXPERIMENT_EXISTS`              | `ValidationError` | `createExperiment` names an experiment already in the instance                                                                                                                                                                                                                                                                                                                                                                                                                                             | the call rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ANOTHER_EXPERIMENT_LIVE`        | `ValidationError` | an activation while another experiment is live                                                                                                                                                                                                                                                                                                                                                                                                                                                             | the call rejects; deactivate or swap instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `INVALID_STATE`                  | `ValidationError` | the change is not allowed from the experiment's state (see the state diagram), or a swap with a wrong state or with itself                                                                                                                                                                                                                                                                                                                                                                                 | the call rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `LIVE_CHANGE_REFUSED`            | `ValidationError` | a change to splits or arm names of an experiment that is or was live, or of one made with `continueFrom`                                                                                                                                                                                                                                                                                                                                                                                                   | the call rejects; create a new experiment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `EXPERIMENT_IS_LIVE`             | `ValidationError` | an archive of the live experiment                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the call rejects; deactivate first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `NOT_ARCHIVED`                   | `ValidationError` | a delete of an experiment that is not archived                                                                                                                                                                                                                                                                                                                                                                                                                                                             | the call rejects; archive first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `CONTINUE_FROM_MISMATCH`         | `ValidationError` | `continueFrom` with another unit, other arm names or order than the earlier experiment, or with `splits` given                                                                                                                                                                                                                                                                                                                                                                                             | the call rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `LOCALES_INCOMPLETE`             | `ValidationError` | the arms of an experiment do not cover the same locales, in any state                                                                                                                                                                                                                                                                                                                                                                                                                                      | the call rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `CONFLICT`                       | `ConflictError`   | another write landed since this call read the document, or the document is no longer the `expectedVersion` the call named                                                                                                                                                                                                                                                                                                                                                                                  | the call rejects, nothing written; read again and retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `NOT_FOUND`                      | `NotFoundError`   | there is no experiment with that name, or no `continueFrom` or swap target (a missing document reads as an empty one)                                                                                                                                                                                                                                                                                                                                                                                      | the call rejects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `STORAGE_FAILED`                 | `StorageError`    | a read or write failed after startup, `refreshInstance` included, the adapter threw, or the stored document is invalid or of another format version                                                                                                                                                                                                                                                                                                                                                        | the call rejects (a throw is the `cause`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `CONDITIONAL_WRITES_UNSUPPORTED` | `StorageError`    | a management write through an adapter that does not declare compare-and-set                                                                                                                                                                                                                                                                                                                                                                                                                                | the call rejects before anything is read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Other things you can see:

- `create` and the static `manage` are asynchronous, so they reject (not throw) with a `TypeError` for
  a missing `storage`, and a `RangeError` for a `refreshIntervalMs`, `maxDocumentBytes` or `maxLocaleValues` that is not a
  positive integer or a `refreshIntervalMs` over 715,827,882; `createInBackground` throws the same at once. A time, seed or similar
  value that is malformed is a `RangeError`, a defect in the calling code, with no code.
- A management call given a name on its own where `{ name }` is expected rejects with a `TypeError`.
- `releaseInstance` without the `instances` option throws a `TypeError`, and `refreshInstance` rejects with one for a
  `configVersion` that is not a string.
- After the first load nothing is thrown for a store failure, a refused document or a bad stored payload:
  the library keeps serving the last good copy and writes the log lines below.
- `getVariation` throws only for `FORCE_UNRESOLVED`; a bad id, a bad locale and no live experiment
  give the default.

## Log lines and events

Every line is `logger.<level>(message, { code, ...fields })`; a `warn` or `error` line also reaches the
[`error` listeners](#events-on-and-off) with the same code and message, except `LISTENER_FAILED`, which
never does. No line and no listener argument carries a payload, a user's id, a stored key or document
text. A line is rate-limited to one per code and instance per 60 seconds, for the logger and the `error`
event alike. A logger that throws is ignored.

| Code                     | Level   | Written when                                                                                                                                                                     | Fields beside `code`                                                                                                                                       |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EXPOSURES_NOT_RECORDED` | `warn`  | the first load, with no `onExposure`                                                                                                                                             | none                                                                                                                                                       |
| `REFRESH_FAILED`         | `warn`  | the first store failure of a streak                                                                                                                                              | `error`                                                                                                                                                    |
| `CONFIG_STALE`           | `error` | the tenth refresh in a row that did not fully succeed, then hourly                                                                                                               | `ageMs` since the last refresh that fully succeeded started (since the library started, if none has), and `instances` when only some are refused or unread |
| `CONFIG_RECOVERED`       | `info`  | a refresh ends a streak that had a store failure or an emptied store                                                                                                             | `staleMs`: the time from the start of the last refresh that fully succeeded (or of the library) to this recovery                                           |
| `DOCUMENT_REFUSED`       | `error` | a refresh refused a document (size, JSON, a rule), or the listing skipped one (`not-a-regular-file`); a refused document keeps its old copy, a skipped name is treated as absent | `instance`, `check`, and for the size rule `maxDocumentBytes` and, when read, `sizeBytes`                                                                  |
| `STORE_EMPTY`            | `error` | a refresh found no document while some are held; `warn` when a server becomes ready with none                                                                                    | none                                                                                                                                                       |
| `INSTANCE_REMOVED`       | `warn`  | a held document is gone and others remain: its instance serves its default                                                                                                       | `instance`                                                                                                                                                 |
| `INSTANCE_NOT_FOUND`     | `info`  | a name with no document, asked for by `getInstance` or named in `instances`; once per name per process                                                                           | `instance`                                                                                                                                                 |
| `INVALID_PAYLOAD`        | `error` | a stored payload fails the check (its experiment is not served), or a merged locale does (that locale is ignored)                                                                | `instance`, `experiment`, `variation`                                                                                                                      |
| `INVALID_ID`             | `warn`  | `getVariation` or `peekVariation` got an id it cannot bucket                                                                                                                     | `instance`, `idType`                                                                                                                                       |
| `ON_EXPOSURE_FAILED`     | `error` | `onExposure` threw or rejected                                                                                                                                                   | `instance`, `errorName`, `errorCode` when it has one                                                                                                       |
| `LISTENER_FAILED`        | `error` | a listener of an event threw or rejected                                                                                                                                         | `event`, `errorName`, and for `error` `forCode`                                                                                                            |
| `NOT_READY`              | `warn`  | `getVariation` or `peekVariation` served a default before everything the store lists was loaded, on an object from `createInBackground`; once per object                         | none                                                                                                                                                       |
| `INSTANCE_NOT_LOADED`    | `warn`  | `getVariation` or `peekVariation` served a default for an instance the server does not hold, with the `instances` option; once per instance until it is let go                   | `instance`                                                                                                                                                 |

Lines for `getVariation`
(`INVALID_ID`, `ON_EXPOSURE_FAILED`, `NOT_READY`, `INSTANCE_NOT_LOADED`) are delivered in a microtask after it returns, so neither the
logger nor an `error` listener can delay a request. Listeners are called synchronously on the refresh
path and are never awaited.

A store outage of 12 minutes at the default interval gives one `REFRESH_FAILED` at the first failed
refresh, one `CONFIG_STALE` (`ageMs` about 300,000) at the tenth, and one `CONFIG_RECOVERED`
(`staleMs` about 720,000) at the first success, with every request served from the snapshot taken
before.

## Requirements and licence

Node.js 22 or later. Apache-2.0; see `LICENSE` and `NOTICE`.
