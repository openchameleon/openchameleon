# runtime

The part of the library that runs: it loads every instance's document from the store, keeps an
immutable snapshot in memory, re-reads the store on a timer, and keeps serving the last good copy
when the store or a document goes wrong. It writes the library's log lines and raises its events, the lines
under one rate limit. `getVariation` sits on top of it and reads an instance through `view()` and reports
through the same reporter; it also records each exposure through `onExposure` (see Exposure). The
same folder holds the management calls (`Management`): changes written to the store with
compare-and-set, through an instance, through `chameleon.manage(name)`, or through the static
`OpenChameleon.manage` that needs no runtime at all (see Management).

Status: built; living.

Where it sits: `src/core` (pure documents, history, shape check, overlay merge) is below it,
`src/storage` (the adapter interface and the file adapter) is beside it, and `src/api` (the public
`OpenChameleon.create`, `createInBackground` and `manage`) is above it.

```
src/runtime/
├── runtime.ts     Runtime: start and startInBackground, refresh loop, waitUntilReady, on/off, getInstance, manage, refreshInstance, releaseInstance, getAllInstances, getActiveInstances, status, close
├── events.ts      the typed listeners behind on/off: order, late ready, held errors, failing listeners
├── serve.ts       the request path of getVariation and peekVariation: id, assignment, locale, force; the one point an exposure comes from
├── exposure.ts    the onExposure sink: builds the event, calls the function, contains every failure
├── snapshot.ts    the snapshot types, and compileInstance: payload checks, locale merging and the prepared arms
├── pass.ts        one refresh pass: list the store, or read the instances asked for; what it found, applied by runtime.ts
├── documents.ts   readDocument and loadDocument: one adapter read mapped to found (ok) / unchanged / gone / refused / failed
├── management.ts  Management: the management calls (read, apply, compare-and-set write); openManagement, the static manage
├── payload-check.ts how a payload is judged (shape or validate): getInstance and the manage handles share it
├── experiment.ts  toExperiment: a stored experiment and its replayed view as the result a management call returns
├── shared-reads.ts reads of one instance, shared by the callers that wait at the same time
├── staleness.ts   the streak of refreshes that did not fully succeed, and which line each earns
├── reporter.ts    the one place a line leaves: logger, the error event, the rate limit, LISTENER_FAILED
├── clock.ts       Clock and Random, and the real clock (timers hold the process open only when asked)
└── types.ts       the public types: options, events, logger, the log codes and their levels
```

## Table of contents

- [Startup](#startup)
- [Loading in the background](#loading-in-the-background)
- [Events and waitUntilReady](#events-and-waituntilready)
- [An emptied store, a missing document, a refused or unread one](#an-emptied-store-a-missing-document-a-refused-or-unread-one)
- [One refresh](#one-refresh)
- [One instance now](#one-instance-now)
- [Only the instances asked for](#only-the-instances-asked-for)
- [The last good copy](#the-last-good-copy)
- [What `status()` answers](#what-status-answers)
- [The snapshot and what `getVariation` reads](#the-snapshot-and-what-getvariation-reads)
- [Payload checks and locales](#payload-checks-and-locales)
- [Memory](#memory)
- [Management](#management)
- [getVariation](#getvariation)
- [Exposure](#exposure)
- [Log lines](#log-lines)
- [The rate limit](#the-rate-limit)
- [Close](#close)
- [Time and randomness](#time-and-randomness)
- [Errors and what a caller sees](#errors-and-what-a-caller-sees)
- [Worked examples](#worked-examples)
- [Alerts](#alerts)

## Startup

```
 create(options)
   │  validate options (TypeError / RangeError)
   ▼
 list('')  ── one listing, every page, each key with its version
   │  failed? ──► StartupError: STORE_ACCESS_DENIED | STORE_UNREACHABLE
   ▼
 read every <instance>.json, 8 at a time   (parseDocument: size cap, UTF-8, JSON, every rule, replay)
   │  store failure? ──► StartupError: STORE_ACCESS_DENIED | STORE_UNREACHABLE
   │  document refused? ─► StartupError: UNKNOWN_FORMAT_VERSION (another format) | INVALID_DOCUMENT
   │  a listed name that is a link or a folder? ──► StartupError: INVALID_DOCUMENT
   ▼
 drop archived experiments, build the first snapshot
   │  no onExposure? ──► EXPOSURES_NOT_RECORDED (warn)
   │  no document listed? ──► STORE_EMPTY (warn)
   ▼
 ready: { instances: [{ name, configVersion }] }       kept for listeners added later
   ▼
 first timer set; create() resolves; then the held error events are delivered
```

With the `instances` option there is no listing: each named document is read instead
([Only the instances asked for](#only-the-instances-asked-for)).

A rejected `create()` leaves no timer and starts no refresh. Only files named `<instance>.json` with a
valid name are read; the adapter's listing already drops everything else, and the runtime drops what
slips through. The runtime's keys are relative to the adapter's root (`paywall.json`, and a listing of `''`): the
adapter owns its prefix, so the library never knows it and no log line or `error` event carries one.

## Loading in the background

`createInBackground(options)` checks the options, returns the object and only then, in a microtask,
starts the first pass. So the store is not called before the caller's next lines have run. The first
pass is a refresh like any other: nothing rejects, and the same deadline applies (three intervals,
never under 30 seconds).

```
 createInBackground(options)  ── invalid options throw here, as create rejects
   │  returns at once
   ▼  (one microtask later)
 first pass
   │
   ├─ the listing failed or did not answer ──► every instance serves its default · REFRESH_FAILED
   └─ the store was listed
        │  read and accepted ──► served
        │  refused ────────────► its default, DOCUMENT_REFUSED
        │  not read ───────────► its default, REFRESH_FAILED, read again at each refresh
        ▼
      ready, once, at the first pass that loaded everything listed (an empty store counts)
```

- What the request path reads for an instance that is not loaded is the empty view of an instance
  with no document: it answers the default passed to `getInstance`, no id is placed and no
  exposure can be recorded. `force` throws `FORCE_UNRESOLVED`.
- The first such default served before ready logs `NOT_READY` (warn), once per object, in a microtask
  after `getVariation` returns. The check sits on the path an instance with no live experiment takes,
  so a request for a live experiment pays nothing for it. An object from `create` never logs it.
- Until the store has been listed, a write through a management handle reaches the store and its copy
  is kept for `getActiveExperiment` and `getAllExperiments`, but it is not served and
  `getAllInstances`, `getActiveInstances` and `status()` list nothing.
- The staleness streak starts at this first pass, so `CONFIG_STALE` comes after nine more
  unsuccessful refreshes. `CONFIG_RECOVERED` follows the first fully successful one, if the streak
  had a store failure.
- A permission fault shows as `REFRESH_FAILED` with `error: 'accessDenied'`.
- `close()` during the first pass: no further read starts, nothing is applied or logged, and no
  listener is called.

Worked example, store down at 12:00:00 with a 30 s interval:

```
 12:00:00  createInBackground() returns; REFRESH_FAILED { error: 'unreachable' }; an error event
 12:00:01  getVariation('u1') is { data: default, variation: null }; NOT_READY, once
 12:00:30  refresh fails
 12:04:30  the 10th failure in the streak: CONFIG_STALE { ageMs: 270000 }
 12:05:00  the store answers: documents installed, CONFIG_RECOVERED { staleMs: 300000 },
           ready { instances: [{ name: 'paywall', configVersion: '9f1c…' }] };
           getVariation('u1') now assigns an arm and onExposure is called
```

## Events and waitUntilReady

`Events` (`events.ts`) holds the listeners. It is not Node's `EventEmitter`, which throws on an
`error` event nobody listens to. `on` and `off` return the object; an unknown event or a listener that
is not a function is a `TypeError`.

| Event     | Raised                                                                                    | Payload                                    |
| --------- | ----------------------------------------------------------------------------------------- | ------------------------------------------ |
| `ready`   | once, when `status().ready` turns true; a later listener is told in a microtask           | `{ instances: [{ name, configVersion }] }` |
| `change`  | once ready, after a refresh or `refreshInstance` that changed or removed something served | `{ changed, removed }`                     |
| `refresh` | after each pass that read what it had to, except the first listing that answers           | `{ changed, removed }`                     |
| `error`   | with each `warn` or `error` line, except `LISTENER_FAILED`                                | `{ code, level, instance?, message }`      |

- When one refresh raises both, `change` comes before `refresh`. A pass with a failed read raises
  `change` for what it applied and no `refresh`. A write made by this process is in neither list.
- Listeners are called in the order added; the same function added twice is called once. A listener
  may be async and is never awaited. A throw or a rejection is logged as `LISTENER_FAILED`, which
  never becomes an `error` event, so a failing `error` listener cannot feed itself. It is limited to one
  line per event per minute.
- `create` resolves only after its first pass, when nobody could be listening. The `error` events of
  that pass are held and delivered on the next tick after it resolves, so a listener added on the line
  after `await` gets them. The logger gets its lines at once.
- `close()` stops all of them, `ready` for a late listener included. No listener is called after it, also when
  another listener calls it in the middle of an event; nor is one that an earlier listener removed.
- A `ready` listener is let go of once it was told. Adding the same function again does not call it again,
  unless it was removed with `off` in between.
- What a listener gets is frozen, lists included: every listener is handed the same object.

`waitUntilReady({ timeoutMs })` gives each caller its own promise, which resolves when ready and
rejects with a `StartupError`: `NOT_READY` at the timeout, `CLOSED` when `close()` comes before
ready, and for every call after that. A call after `close()` rejects in a later turn of the event loop, so a program
that tries again in a loop still hears its signals and timers. A `timeoutMs` outside 1 to 2^31 - 1, or not an
integer, is a rejection with a `RangeError`. One function, `startupProblem`, says why a pass did
not load everything: `create` rejects with it, a background load is ready at the first pass without one, and a wait
that gives up carries it as its `cause`. The messages:

```
 not ready after 2000 ms: the store has not answered yet. Loading goes on
 not ready after 2000 ms: the document of instance 'paywall' is invalid: … Loading goes on
 not ready after 2000 ms: the store lists no instance document although this server holds some. Loading goes on
 close() was called before the experiments were loaded
```

**Whoever waits for ready keeps the process running.** The refresh timer is `unref`ed, so a server that waits
before it listens, with a store that is down, would otherwise end with code 0 and no message. One held
timer (`Clock.setTimeout` with `hold`) is therefore set while a `waitUntilReady` is pending or a `ready`
listener has not been told, and cleared when neither is left. The deadline of `create`'s own pass is held
too, since nothing else may be running yet. Otherwise nothing of the library holds the process.

```
 wait A (timeoutMs 2000)  ├──────────┤ rejects
 on('ready', …)             ├──────────────────────────┤ told
 process held             ├────────────────────────────┤ free: only unref'ed timers are left
```

## An emptied store, a missing document, a refused or unread one

A wrong bucket, prefix or folder lists cleanly and holds nothing, so an empty listing is never
silently believed by a server that holds documents. "Holds" means has loaded or written at least one
document; an instance document is a listed `<name>.json`. A name the listing reports in `skipped` (a
link, say) counts as something there only when it is the name of a held document: a listing of no
documents and an unrelated skipped name is still an empty one, and then only `STORE_EMPTY` is logged.

The guard covers only a listing with no document: a location that holds other `<name>.json` files drops every held
instance, with `INSTANCE_REMOVED` for each. When the last file of a store is deleted, the listing has no document, so
servers keep serving what they hold. To retire an experiment, deactivate it, wait until every server has refreshed
(about 33 seconds with the default interval), then delete the file.

Two live instances, `alpha` and `beta`. At startup, `beta` is the one at fault:

| The store answers  | `create`                                                | `createInBackground`                                                    |
| ------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------- |
| no document at all | resolves; `STORE_EMPTY` (warn); both default; `ready`   | the same                                                                |
| the listing fails  | rejects `STORE_UNREACHABLE` or `STORE_ACCESS_DENIED`    | `REFRESH_FAILED`; both default; `ready` once loaded                     |
| no `beta` document | resolves; `INSTANCE_NOT_FOUND` at `getInstance('beta')` | the same                                                                |
| `beta` refused     | rejects `INVALID_DOCUMENT` or `UNKNOWN_FORMAT_VERSION`  | `DOCUMENT_REFUSED`; `alpha` served, `beta` default; not ready           |
| `beta` a link      | rejects `INVALID_DOCUMENT`                              | `DOCUMENT_REFUSED`; `alpha` served, `beta` default; not ready           |
| `beta` unread      | rejects `STORE_UNREACHABLE` or `STORE_ACCESS_DENIED`    | `REFRESH_FAILED`; `alpha` served, `beta` default and retried; not ready |

A refresh of a server that holds both, however it was started:

| The store answers  | Logged                    | Served                      | Successful | `refresh` | `CONFIG_STALE` at the 10th |
| ------------------ | ------------------------- | --------------------------- | ---------- | --------- | -------------------------- |
| no document at all | `STORE_EMPTY` (error)     | both last copies            | no         | no        | the whole store            |
| the listing fails  | `REFRESH_FAILED`          | both last copies            | no         | no        | the whole store            |
| no `beta` document | `INSTANCE_REMOVED` `beta` | `alpha`; `beta` default     | yes        | yes       | none                       |
| `beta` refused     | `DOCUMENT_REFUSED` `beta` | both (`beta` its last copy) | no         | yes       | names `beta`               |
| `beta` unread      | `REFRESH_FAILED`          | both (`beta` its last copy) | no         | no        | names `beta`               |

- When the only held document is removed, the store lists none, so it is the first row: the copy
  keeps serving and `STORE_EMPTY` repeats until a document is back or the server restarts.
- When the documents return, `CONFIG_RECOVERED` follows as after any store failure.
- A server that never held a document (no experiment created yet) logs nothing on its refreshes.
- The same rule holds before ready: a server that loaded some documents and then sees an empty listing stays not
  ready. (A new server holds nothing, so for it the same store is an empty one, and it is ready.)
- `INSTANCE_NOT_FOUND` (info) is written once per name per process, when `getInstance` first asks for
  a name the last listing did not show, or at the first listing for names asked for before it. It is
  expected before an instance's first experiment exists, and is the only sign of a mistyped name.
- When the store was listed and only some documents are refused or unread, `CONFIG_STALE` carries
  `instances` and its message names them (the first ten, then a count): the others are current.

## One refresh

The interval is `refreshIntervalMs` (default 30,000 ms), at most 715,827,882 ms (about 8.3 days), a
third of the 2^31 - 1 ms that Node can hold in one timer: a pass's deadline is three intervals, and a
timer above the limit fires at once. A larger value makes `create` reject, and `createInBackground`
throw, with a `RangeError` that names the ceiling.

```
 timer (interval ± 10 %, a fresh draw each time)
   ▼
 list('')  ─────────────►  paywall.json "a1" · onboarding.json "b9" · checkout.json "d1"
 in memory:                 paywall "a1"      · onboarding "b7"       · search "c4"
   ▼
 read only what is new or changed:   onboarding (changed), checkout (new)      search is dropped (gone)
   ▼                                  │
 every read answered, or the deadline ├─ the listing failed or timed out: nothing is applied (see below)
 reached                              ├─ a read failed or had not answered by the deadline: that document
   ▼                                  │     keeps its last good copy; the others, and removals, are
 build the new snapshot whole:        │     applied; the refresh counts as failed
   entries + a fresh view for each    └─ a document refused (size, JSON, a rule): that document keeps its
   registered instance that changed        old copy; the others are applied; DOCUMENT_REFUSED is logged
   ▼
 one assignment swaps it in   ◄── a reader sees the old snapshot or the new, never a mix
   ▼
 log lines (refused documents, CONFIG_STALE / CONFIG_RECOVERED), then change and refresh ({ changed, removed })
   ▼
 next timer, timed from the end of this refresh (refreshes never overlap)
```

Each pass over the store (the listing and every read) is raced against a deadline on the injected
clock of three refresh intervals, never under 30 seconds. A deadline reached before the listing
answered fails the pass and applies nothing. After it, the pass is applied as far as it got: the
documents read are installed, instances the listing no longer shows are dropped, and each unanswered
read counts as failed, so its document keeps the last good copy and is named in `CONFIG_STALE` when
only some are at fault. On the first pass `create` rejects with `STORE_UNREACHABLE` either
way; at a refresh the pass is not successful (`REFRESH_FAILED`, no `refresh`) and the next refresh
is scheduled. An adapter answer that arrives after the deadline changes nothing, and the abandoned
pass starts no further reads. Reads run eight at a time, so eight that never answer hold back the
reads queued behind them. Anything unexpected thrown after the read, or by the clock or the
random source while scheduling, is caught: it counts as a failed refresh and scheduling is retried
after one interval on the real timer, so no rejection escapes and the loop does not stop.

A document refused at some version is remembered with the version of the bytes that were read (a good file read
while it was being written is therefore read again), or the listing's when the adapter stopped before reading: while the listing still shows
it, it is not downloaded again, yet each refresh still counts as not fully successful and repeats
`DOCUMENT_REFUSED` (rate-limited). A new version is read again.

A name the adapter's listing reports in `skipped` (the file adapter does for anything named like a
document that is not a regular file: a link, a folder, a device) is logged as `DOCUMENT_REFUSED`
(level `error`) with the check `not-a-regular-file`, on a first pass in the background and at each refresh while it is
there, at most once per instance per minute. At startup it counts as something that was not loaded: `create` rejects
with `INVALID_DOCUMENT`, and a background load is not ready. Later it is not a failed refresh: the listing succeeded, the
other instances are served and `refresh` fires. Unlike a refused document, which keeps its last
good copy, a skipped name is treated as absent: a copy served for it is dropped and its instance
serves the default until a regular file is back.

The diagram is the pass of a server that holds every instance. With the `instances` option a pass reads the
named documents and lists nothing ([Only the instances asked for](#only-the-instances-asked-for)).

A refresh where nothing changed is one `list` and no reads. An instance created after the server
started is new in the listing and is read at the next refresh. A document the listing no longer shows
(or whose read answers `notFound`) is dropped with `INSTANCE_REMOVED`, and its instance serves its
default again, unless the listing shows no document at all (see
[An emptied store](#an-emptied-store-a-missing-document-a-refused-or-unread-one)).

## One instance now

`refreshInstance(name, { configVersion })` reads one document outside the timer.

```
 refreshInstance(name, { configVersion })
   │  a bad name or a configVersion that is not text ──► INVALID_NAME, TypeError
   │  that version is held ──► resolves, no request
   │  closed ──► StartupError CLOSED, in a later turn of the event loop
   ▼
 a read of this instance is running?  ── no ──► start one
   │ yes: wait for it; did it bring the version asked for? ──► resolves
   │ no: one new read, shared by everybody who was waiting            (shared-reads.ts)
   ▼
 read <instance>.json with the held version as ifNoneMatch, given up after 30 seconds or at close()
   │  a pass or a write taught this server something else meanwhile ──► read again
   │  store failure, refused document ──► StorageError STORAGE_FAILED; what is held keeps serving; no log line
   │  unchanged ──► resolves with the version held
   │  not found ──► the instance is dropped: INSTANCE_REMOVED, change { removed }; resolves with null
   ▼
 the snapshot is replaced for this instance; change { changed } once ready; resolves with the new version
```

- Which answer is the newer one is decided by the rule [above](#management) (what can still be stale in memory). A pass that asked earlier and ends later changes nothing here, also when this read
  only confirmed what was held, or found that there is no document.
- A call that waited for another one's read and then needs one of its own can wait twice as long: up to a minute when the store does not answer.
- Before the first listing has answered, a document read this way is served and shown by `status()`; one that was only written here is not.
- The staleness streak, `lastGoodRefreshAt` and `refresh` are about whole passes, so it touches none of them.
- The timer of the read is held: the caller waits, and a program may have nothing else running.

## Only the instances asked for

With the `instances` option the runtime keeps a set of names, and a pass reads each of them instead of listing the store (`readAsked` in `pass.ts`; `readListed` is the other way). Everything after that is the same: what
came back is applied by the same code, with the same lines and events.

```
 the names given to create ─┐
 refreshInstance found one ─┼──► the set ──► each pass: read every one of them, 8 at a time,
 a write made here ─────────┘       ▲                   with the held version (or the refused one) as ifNoneMatch
                                    │
                    releaseInstance ┘ takes it out, with its document, its view and its registration
```

- **Unchanged** answers mean nothing changed, except for a document that was refused at that very version: it is refused still, and is not downloaded again.
- **Missing** documents are dropped one by one with `INSTANCE_REMOVED`. When held documents are missing and none of the others is seen to be there, the pass keeps them all: as an emptied store (`STORE_EMPTY`), or, when another one could not be read, as a failed read (`REFRESH_FAILED`), since that one may be there.
- **A pass and a change of the set** can overlap. What `refreshInstance` took on meanwhile stays, and what was let go is not brought back by the pass. A `refreshInstance` that is running when its instance is let
  go wins: its caller is about to use what it resolved to. So does a write that is still under way.
- **`getInstance` for a name that is not in the set** works, since the document may come later. Its first default logs `INSTANCE_NOT_LOADED`. The check sits on the path an instance with no live experiment takes, so a request for a live one pays
  nothing for it.
- **An instance that was let go** keeps answering through the object the application still has: always its own default, never the document of a later instance with the same name, whose default may have another shape. That is logged as
  `INSTANCE_NOT_LOADED` too, once, with the advice to call `getInstance` again.
- **One document that never answers** holds up a pass until its deadline, and with it the next refresh of the others, as in a pass that lists.
- With an empty set a pass asks the store for nothing and succeeds, so `create({ instances: [] })` says nothing about whether the store can be reached.

## The last good copy

```
 refresh N   ok        snapshot A  ──────────────────────────────►  serving A
 refresh N+1 store down  keep A, count 1:  REFRESH_FAILED (warn, once per streak)   serving A
 refresh N+2..N+9      keep A, count 2..9: nothing new                              serving A
 refresh N+10          keep A, count 10:   CONFIG_STALE (error), age = time since the last success began
 each hour after       keep A:             CONFIG_STALE again
 refresh N+k ok        snapshot B, count 0: CONFIG_RECOVERED (info, once), then refresh
```

A streak is a run of refreshes that did not fully succeed: the store failed (the listing or any
read), it listed no document although some are held, or a document was refused. Each counts toward `CONFIG_STALE` (10 refreshes, 5 minutes at the
default interval). A store failure earns `REFRESH_FAILED`; a store failure or an emptied store earns, when it ends, `CONFIG_RECOVERED`;
a streak that was only refused documents ends silently when they are repaired. Serving never stops.
A failed listing applies nothing. A failed or unanswered read applies every other document that was read and
accepted: the failing document keeps its last good copy, and the refresh counts as failed.

## What `status()` answers

`chameleon.status()` returns `{ ready, lastGoodRefreshAt, instances }`. It is synchronous, reads memory only,
never throws and works after `close()`. Nothing on the request path reads it or writes for it.

- `ready`: true from the first pass that loaded everything the store lists: the listing answered, every document in it
  was read and accepted, and none of its names was a link or a folder. `create` resolves by the same rule. So a server
  that starts while one document is broken is not ready until it is repaired or removed, and one that starts with a new
  store and no experiment yet is
  (`STORE_EMPTY` says so in the log). **It never turns `false` again**: a later bad document, failed read or outage
  changes nothing the server already serves, so it must not take every server out of a load balancer at once. It says nothing about one particular instance.
- `lastGoodRefreshAt`: when the last pass that fully succeeded **started**, in UTC ISO 8601, or `null` when
  none has. The start, not the end: what the pass read is at least that new, never newer than it says. It
  is the one time `CONFIG_STALE` measures its `ageMs` from, so a pass counts here exactly when it ends the
  staleness streak.
- `instances`: each instance whose document this server holds, with the `configVersion`
  (the SHA-256 of the document's bytes, the one exposure events carry), in alphabetical order.

| State of the server                                                                            | `ready`                                | `lastGoodRefreshAt`                                   | `instances`                                                                   |
| ---------------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| before the first listing answers (`createInBackground`), a write through this process included | `false`                                | `null`                                                | empty: everything serves its default                                          |
| a good start                                                                                   | `true`                                 | the start of that pass                                | every document                                                                |
| a new store with no document                                                                   | `true`                                 | the start of that pass                                | empty                                                                         |
| a first pass in the background that refused or could not read some documents                   | `false`, until a pass loads everything | `null`                                                | the documents that loaded; the others serve their defaults and are not listed |
| a first pass in the background that refused or could not read every document                   | `false`, the same                      | `null`                                                | empty                                                                         |
| a start in the background whose listing shows a link or a folder (`DOCUMENT_REFUSED`)          | `false`, until it is replaced or gone  | the start of that pass, and of each good one after it | the documents that loaded                                                     |
| a later refresh that fully succeeds                                                            | `true`                                 | the start of that pass                                | what that pass found                                                          |
| a refresh that could not list the store (`REFRESH_FAILED`, later `CONFIG_STALE`)               | unchanged                              | unchanged                                             | unchanged                                                                     |
| a refresh that read only some documents                                                        | unchanged                              | unchanged                                             | the read ones as they are now; an unread one at its last good `configVersion` |
| the first document of a new store cannot be read, or is refused                                | unchanged: `true`                      | unchanged                                             | without that one, which serves its default as before                          |
| a refused document that keeps its last good copy (`DOCUMENT_REFUSED`)                          | unchanged                              | unchanged                                             | that one at its last good `configVersion`; the others as they are now         |
| a name the listing skipped, a link or a folder (`DOCUMENT_REFUSED`)                            | unchanged                              | the start of that pass                                | without that one, even if it was served before                                |
| the store lists no document while some are held (`STORE_EMPTY`)                                | unchanged                              | unchanged                                             | unchanged                                                                     |
| one held document is gone and others remain (`INSTANCE_REMOVED`)                               | unchanged                              | the start of that pass                                | without that one                                                              |
| after `refreshInstance` brought a new version, or `releaseInstance`                            | unchanged                              | unchanged (neither is a refresh)                      | that instance at its new `configVersion`, or without it, at once              |
| after a write made by this process                                                             | unchanged until the next refresh       | unchanged (a write is not a refresh)                  | the written instance at its new `configVersion`, at once                      |
| after `close()`                                                                                | as before                              | unchanged, so its age only grows                      | as before; a write by this process still shows                                |

With the `instances` option, `ready` and `instances` are about the instances asked for only: `create({ instances: [] })`
is ready at once, with none.

A readiness probe reads `status().ready`. `instances` is for a page or an alert that needs one instance: as a
probe it would be false on every new store, and on every server at once when that document goes. An alert
on age reads `lastGoodRefreshAt` (`null` counts as old); it is no reason to take a server out, since one refused
document stops that time on every server at once while the other experiments stay current. After a change, it is
out when every server reports a `configVersion` for that instance other than the one before the change, all the
same, and none has logged `INVALID_PAYLOAD`; a server logs that only for an instance it has asked for with
`getInstance`.

## The snapshot and what `getVariation` reads

`Snapshot` is `{ entries, views }`, replaced whole. `entries` holds each instance's document without
its archived experiments, with its store version and its `configVersion` (SHA-256 of the bytes). A
`views` entry exists for each instance a caller has registered with `getInstance`: an `InstanceView`
with every experiment ready to serve (`servable` and its arms) and `active`, the live experiment.

What depends only on the document is made here, once, so a request does not make it again:

```
 per arm (control first)
   end             the bucket the arm's range ends before
   served          frozen { data, variation, experiment } with the base payload
   servedLocales   canonical tag ─► frozen result with that payload (the base result when the
                                    overlay changes nothing)
   keyPrefix       '["instance","experiment","variation",'
```

A result says nothing about an id, so it is shared per arm and language until the
instance's document changes; a forced view makes a new object. Results point at the payloads and copy none, and nothing is kept per
id. The number of results is the number of arms times their locales, which the document's limits
bound. `RuntimeInstance.view()` returns
the current view; an instance with no document returns a view with no experiments, and the default is
on the instance (`instance.default`, deep-frozen).

## Payload checks and locales

`getInstance(name, { default, validate })` freezes a copy of the default, then:

- **no `validate`**: a payload must have the default's shape (`core/shape.ts`): same JSON kinds all the
  way down; an object has every key the default has, each in the default's shape, and may have more
  keys (a default `{}` accepts any object); `null` matches only `null`; array elements match the default
  array's first element (an empty default array accepts any array); numbers, strings and booleans match
  on kind alone;
- **`validate`**: it alone decides, and must return exactly `true` (a throw, or any other value, is a
  failure); the default must pass it, or `getInstance` throws `INVALID_PAYLOAD` and registers nothing.

`chameleon.manage(name, options)` and the static `manage` build the same check (`payload-check.ts`) from
an optional `default` and `validate`, either of which may be given alone, and refuse the same bad ones
with the same errors, a `default` that is given as `undefined` included. Such a handle registers no instance, so nothing compares its default with
`getInstance`'s, and it checks only the payloads its own `createExperiment` and `updateExperiment` write.

Every payload of every experiment that is not archived is checked when `getInstance` first supplies
the default and whenever that instance's document is loaded. An experiment with a failing base payload
is not servable on that server (everyone gets the default, `variation: null`) and `INVALID_PAYLOAD`
names the instance, experiment and variation. A second `getInstance` with another `validate` is not a
mismatch: the first one stays.

Locale overlays are merged over each arm's base payload at load (`core/overlay.ts`: objects merge key
by key into new frozen objects with no prototype; arrays and plain values replace) and the result is
checked like any payload. A locale whose merged payload fails is dropped from every arm of that
experiment and logged; the experiment itself stays servable. Merged payloads are keyed by the canonical
tag (`es-mx` is held as `es-MX`).

## Memory

A server builds, checks and keeps one merged payload for each arm and locale of every experiment that
is not archived, so payload values multiplied by locales is what costs time and memory. Two rules
bound it: an overlay with no keys serves the arm's own payload object (at the top or nested, nothing
is copied), and the document check refuses a document with more than `maxLocaleValues`
(500,000 by default) payload values across its locales: every object member and array element of each arm's
payload, at any depth, times that arm's overlays that have keys (see `../core/README.md`). The bound
is per instance, and during a refresh the old and new snapshots of a changed instance exist together.

A refused document is logged as `DOCUMENT_REFUSED` with the check `mergedSize`, and a server that
holds an earlier copy keeps serving it. Management calls cannot change a document over the limit, so
the operator edits the file, or restores an earlier version of it: fewer locales or smaller
payloads.

## Management

The management calls (`createExperiment`, `updateExperiment`, `activateExperiment`,
`deactivateExperiment`, `swapExperiment`, `archiveExperiment`, `unarchiveExperiment`,
`deleteExperiment`, `getActiveExperiment`, `getAllExperiments`, `getAllArchivedExperiments`, `readExperiments`) live in
one class, `Management`, which three kinds of handle share: a `getInstance` instance (it extends the
class and adds `getVariation`), `chameleon.manage(name)`, and the static
`OpenChameleon.manage(name, { storage })`. The pure change functions of `src/core/lifecycle.ts` decide
what each call may do; this class only moves documents between the store and those functions.

```
 handle.activateExperiment({ name }, { operator })
   │  adapter cannot compare-and-set? ──► StorageError CONDITIONAL_WRITES_UNSUPPORTED  (nothing read)
   ▼
 read <instance>.json from the store           (never the in-memory copy, which may be an interval old)
   │  store failure / invalid or other-format document ──► StorageError STORAGE_FAILED
   │  document already over maxDocumentBytes ──► DOCUMENT_TOO_LARGE (raise maxDocumentBytes)
   │  no document yet ──► an empty document and "create only if missing"
   │  { expectedVersion } given and it is not the version just read ("stale"): a refusal below
   │  becomes ConflictError CONFLICT, as does a change that would write nothing
   ▼
 apply the change (pure)                        refusals: ValidationError / NotFoundError, store untouched
   │  payloads written are checked on an instance, and on a manage handle given a default or validate (INVALID_PAYLOAD)
   │  nothing changed (an update with equal values) ──► resolve now, no write
   ▼
 serialize (the same checks a read makes; DOCUMENT_TOO_LARGE past maxDocumentBytes)
   ▼
 write(key, bytes, version)                     lost the race ──► ConflictError CONFLICT: read again, retry
   │  version is `expectedVersion` when given, else the one just read; `null` is "create only if missing"
   │  the store refuses it for its size ──► DOCUMENT_TOO_LARGE (the store's limit is lower)
   │  store failure ──► StorageError STORAGE_FAILED
   ▼
 only now: the owner's in-memory copy is replaced      resolves to the new state (an Experiment)
```

- **Which copy the synchronous listings read.** A `getInstance` handle and `chameleon.manage(name)`
  read this runtime's snapshot, so `getActiveExperiment()` and `getAllExperiments()` show what the
  servers of this process serve; a write through any handle replaces that instance's entry at once,
  so `getVariation` serves the change before the next refresh (what can still be stale is described
  below). The static handle has no refresh: it holds the document it read when it opened and
  replaces it with every document it later reads or writes. The archived experiments are never in
  memory: `getAllArchivedExperiments()` reads the store.
- **What can still be stale in memory.** The store is asked and answers at different moments, and a version is a hash, which does not say
  which of two documents came first. So the runtime numbers the moments: each time it asks the store, and each time an answer comes. One rule
  decides everywhere (`#knownAfter`): an answer is taken only when it was **asked for after** the last thing this server learned about that
  instance had come. Then it is surely newer.

```
 held:     asked 3 ├──────┤ answered 6
 answer:                     asked 7 ├───┤       asked later: newer, taken
 answer:        asked 4 ├────────┤               overlaps: it cannot be told which is newer
                                                   a refresh pass      keeps what is held; the next pass settles it
                                                   refreshInstance     asks the store again
                                                   a write made here   asks the store again, before the call resolves,
                                                                       unless what is held is what it replaced
```

A write knows one thing more: which version it replaced. When that is the version held, the write is the newer one, whatever overlapped, and nothing is asked. (A write that created the document replaced none, which says nothing: it may have been deleted again.) The one
order this gets wrong, until the next refresh, is the replaced bytes coming back while the write is under way: somebody copies the old file back, or the write only added a draft that another
process archives and deletes at once.

Otherwise an older document never replaces a newer one. What can be behind is a change of another process that landed after this server last asked: it is served from
the next refresh. When a write's document cannot be installed in memory the call still resolves, since the write has landed, and the next refresh installs it. The static handle keeps the document
it last read or wrote, and drops the late answer of a write that a later one has followed.

- **The static `manage` reads one document.** Opening reads `<name>.json` and nothing else: no listing,
  no other instance, no timer (it uses the clock only for `now`), no log line and no exposure warning,
  so a refused document elsewhere cannot stop it. It rejects with `StartupError` when that document
  cannot be read, with the codes `create` uses. It accepts `maxDocumentBytes` and
  `maxLocaleValues` as `create` does.
- **Results.** Each write resolves to an `Experiment` built by `toExperiment`: the stored fields, the
  state and the five times found by replaying the history, the splits as the stored counts divided by 100, the overlays as stored, and the `configVersion` of the document read or written. The seed is left out. `swapExperiment` resolves to `{ from, to }`;
  `deleteExperiment` resolves to the experiment as it was, with the `configVersion` of the document without it.
- **The time of a change** is the clock's `now` when the call starts applying, as ISO 8601 in UTC; the
  operator is recorded as given.
- **One write per call.** A swap changes two experiments in one document and one write; archive,
  unarchive and delete are one write each.
- **Payloads are checked** only for the arms a call writes, so a label change never fails on an old payload.
  `activateExperiment` and `swapExperiment` write none and check none, so a payload stored without a check can
  be activated; a server then serves its default and logs `INVALID_PAYLOAD`. A
  label can be replaced, even by an empty string, but not removed.
- **Notes** (`updateExperiment`'s `notes`) replace all the notes, `{}` removes them, and a change is a `notes`
  history entry with no new revision. They are in the management results only: the request path never reads them,
  and no exposure, event or log line holds one. The rules are in the [core README](../core/README.md).
- **No deadline.** Unlike a refresh pass, a call waits for the adapter: a store that never answers leaves the
  promise pending, because a timer would break "starts no timer".
- **`readExperiments` is one read** of the store, so its version belongs to exactly the experiments returned; a
  missing document reads as `{ version: null, configVersion: null, experiments: [] }`.
- **An adapter that answers `unchanged` to a read that sent no version** breaks the adapter rules: opening
  rejects with `STORE_UNREACHABLE` and a later call with `STORAGE_FAILED`, never treating it as an empty document.

```ts
const admin = await OpenChameleon.manage('paywall', { storage: file({ dir: './experiments' }) })
const draft = await admin.createExperiment(
  { name: 'paywall-2026', label: 'Paywall test' },
  { name: 'control', data: { layout: 'classic', trialDays: 7 } },
  [{ name: 'slideshow', data: { layout: 'slideshow', trialDays: 7 } }],
  [50, 50],
  { operator: 'sk' },
)
draft.state // 'draft'
await admin.activateExperiment({ name: 'paywall-2026' }, { operator: 'sk' }) // state 'live'
await admin.updateExperiment({ name: 'paywall-2026' }, { label: 'Paywall, second run' }) // no new revision
```

## getVariation

`instance.getVariation(id, { locale, force })` is synchronous and in memory: it reads the instance's
current view once and does no I/O. It never returns `null`, and never throws except for a `force` that
does not resolve.

```
 getVariation(id, options)
   │
   ├─ options.force given? ── yes ─► find the experiment (live, stopped or draft) ─► its variation ─►
   │                                  not found / not servable / no such variation ─► throw FORCE_UNRESOLVED
   │                                  found ─► pick the locale payload ─► { ..., forced: true }
   │                                  (the id is not read; no log line; never an exposure)
   │ no
   ├─ a live, servable experiment? ── no ─► id valid? ── no ─► log INVALID_ID
   │                                                    └──────► default, variation null, experiment null
   │ yes
   ├─ placeId(seed, id): the id rule and the bucket, once
   │     invalid ─► log INVALID_ID ─► default, nulls
   │     assigned to the first arm whose end is above the bucket ─► the one place an assignment is made
   │                           ─► the arm's prepared result for the locale ─► context.expose ─► return it
   ▼
 pick by locale: canonical request tag exact ─► language alone ─► the arm's base
```

What each case returns and logs:

| Case                                                          | `data`                | `variation`, `experiment` | Logs                                     |
| ------------------------------------------------------------- | --------------------- | ------------------------- | ---------------------------------------- |
| user assigned to an arm                                       | that arm's payload    | the arm, the experiment   | nothing                                  |
| no live experiment, or the live one failed the instance check | the default           | `null`, `null`            | nothing (`INVALID_PAYLOAD` came at load) |
| invalid id                                                    | the default           | `null`, `null`            | `INVALID_ID`, field `idType`             |
| `force` that resolves                                         | the forced arm's data | the arm, the experiment   | nothing; result has `forced: true`       |
| `force` that does not resolve                                 | throws                |                           | nothing                                  |

`data` is the stored, already deep-frozen payload (or `instance.default`), so changing it throws in
strict mode and cannot change what the next request gets; the result object is frozen too. Its type
is the default's type made read-only at every depth. `123` and `"123"` give the same arm (the core
turns a safe integer into its decimal digits first). `DeepReadonly` is not exported by name; it is reachable through `Variation`.

**Locales.** An absent locale, `null`, a non-string or an ill-formed tag means no locale, with no log
line (there is no log code for it, and a request's locale is not a stored value). Otherwise the tag is
put in canonical form (`_` read as `-`, then `Intl.getCanonicalLocales`), the form the merged overlays
are keyed by, and matched in this order. Stored tags are read the same way, so `en_US` in a request or in
a document is `en-US`:

```
 stored overlays on both arms: es-MX, es, fr
 request "es-mx" ─► canonical "es-MX" ─► exact match: the es-MX payload
 request "es-AR" ─► no es-AR ─► language "es" ─► the es payload
 request "fr-CA" ─► no fr-CA ─► language "fr" ─► the fr payload
 request "de-DE" ─► no de-DE, no de ─► the arm's base payload
```

The language alone is the tag's first subtag; a request for `es` does not match a stored `es-MX`, and nothing in
between is tried: a request for `zh-Hant-TW` does not match a stored `zh-Hant`.

**Force.** `force: { experiment, variation }` serves that arm (the control counts as an arm) of that
experiment in any state the snapshot holds: live, stopped or draft. The id is not read, so a bad id
with a force is not an `INVALID_ID`. A locale in the same call still applies. It throws a
`ValidationError` with code `FORCE_UNRESOLVED`, with a message that names no experiment, variation, id
or payload, when: the experiment is not on this instance (an archived experiment is not held), the
variation is not in it, the experiment is not servable on this server because a payload failed the
instance check, or `force` is not an object with two string names (a JavaScript caller's mistake;
`force: null` included). It never falls back to bucketing. A result that was not forced has no
`forced` key.

**Invalid ids.** Anything `normalizeId` refuses: not a string or safe integer, empty, a lone
surrogate, over 256 UTF-8 bytes. The line is `INVALID_ID` at level `warn`, fields `instance` and
`idType` (`string`, `number`, `object`, `null`, `array`, ...), never the id; it is limited to one per
instance per minute, for the logger and the `error` event together. An id is checked even when nothing is
live, so a broken caller shows before an experiment launches.

**When a request-path line is written.** The rate limit is decided inside the call; the logger and
`error` listeners run in one microtask after `getVariation` returns, so neither can delay a request. Lines
from the refresh path stay synchronous.

```
 getVariation('')
   ├─ rate limit: written? ── no ─► nothing queued
   │                          yes
   ├─ queueMicrotask(logger + error event)  (a throw in either is caught)
   ▼
 returns the default            ··· later, same tick ···►   INVALID_ID reaches logger and listeners
```

### What a call costs

`getVariation` reads memory only. What depends on the document alone is prepared when it is loaded,
so a call does only what depends on the id and the options:

```
 at load, per arm                          per call
 check the payloads, merge the overlays    place the id: check, hash and bucket it
 the bucket the arm's range ends before    take the first arm whose end is above the bucket
 the frozen result, one per language       canonicalize a requested locale, look its result up
 the exposure key's prefix                 add the id to the prefix, build the event, call onExposure
```

An ASCII id is checked, hashed and bucketed in one pass. Any other id is checked, then encoded and
hashed; a long id whose non-ASCII character comes late is read twice.

The measured rate of each kind of call, on 1 and 250 instances, is in the bench table in the
[package README](../../README.md#how-fast-it-is), which `pnpm bench` writes. A locale is the slowest
case: canonicalizing the requested tag costs more than the rest of the call (likely
`Intl.getCanonicalLocales`, not profiled).

## Exposure

`onExposure` is the function a team passes to `create`. **Called when a user is put in a variation and
shown it. Send it to your analytics.** The library sends nothing anywhere itself.

An id put in an arm records one exposure, unless the code asked to look first; then the exposure is
recorded by the function, or sent from the data, that came with the answer.

```
 getVariation(id, options)
   ├─ force given ───────────────────────────────────────► forced view         no exposure
   ├─ no live, servable experiment ──────────────────────► default             no exposure
   ├─ invalid id ────────────────────────────────────────► default, INVALID_ID no exposure
   └─ assign: arm A
        │  serveAssigned (the one place an id is put in an arm)
        ├─ build the result { data, variation, experiment }
        ├─ onExposure(event)      synchronous, once, after the result is built
        │     throw / rejection ─► caught ─► ON_EXPOSURE_FAILED, delivered after the call returns
        ▼
      return the result            (the library never awaits onExposure and keeps no queue)
```

### Look now, record later

`peekVariation(id, options)` is the same `serve`, called with a context whose `expose` holds the facts of the
assignment instead of recording them. So the view, the log lines and `FORCE_UNRESOLVED` cannot differ from
`getVariation`'s, and `getVariation` pays nothing for it.

```
Figure: one request path, two endings (expected)

 getVariation(id)  ─► serve ─► serveAssigned ─► context.expose = record now ─► onExposure
 peekVariation(id) ─► serve ─► serveAssigned ─► context.expose = hold ─► build the event, freeze it
                                                        └─► { view, exposure, record }
                                                 later: record() ─► onExposure(copy, stamped now)
```

- `exposure` is built at the peek, with the time of the peek, and is there also without an `onExposure`. It is
  frozen, plain JSON data, and `null` for the default, a forced view and an invalid id.
- `record()` hands `onExposure` a fresh copy of it, stamped with the time of the recording. So it records the
  experiment, arm, revision and `configVersion` of the peek, whatever happened to the experiment since. It works
  once for each peek, does nothing without an exposure or an `onExposure`, and never throws.
- The result object is new for each call and frozen.
- A clock that cannot make a timestamp at the peek gives `exposure: null` and an `ON_EXPOSURE_FAILED` line; the
  view is unaffected.
- A user who is peeked and never recorded, by this or any other call, is not in the result, and recording must not depend on the arm.

The event has eleven fields and nothing else (never the payload, the locale or anything about the user):

```ts
{
  schemaVersion: 1,
  instance: 'paywall',
  experiment: 'paywall-2026',
  variation: 'slideshow',
  unit: 'user',                       // what the experiment's ids identify
  unitId: 'user-42',                  // the normalized id: 42 and '42' both give '42'
  revision: 1,                        // the experiment's revision the user was served
  configVersion: '9b74c9897bac...',   // SHA-256 of the instance document's bytes that decided it
  algorithmVersion: 2,
  timestamp: '2026-11-26T00:00:01.234Z', // the injected clock, ISO 8601 UTC with milliseconds
  exposureKey: '["paywall","paywall-2026","slideshow","user-42"]',
}
```

`exposureKey` is `JSON.stringify([instance, experiment, variation, unitId])`: the same for every repeat
of one exposure, with no revision, `configVersion` or time, so a payload fix is not a new exposure.
The event plus the document at its `configVersion` reproduces the assignment. The object is fresh on
every call and is not frozen, so a sink that adds a field to it (an SDK often does) does not fail.

The text before the id is written once per arm; the id is added between quotes when it needs no
escaping, and through `JSON.stringify` when it holds a quote, a backslash, a control character or a
surrogate. Either way the key is byte for byte that `JSON.stringify` of the four parts.

**Failures.** A synchronous throw is caught. A returned promise (any thenable) gets a rejection handler and
nothing is held afterwards; a thenable whose `then` throws or returns a rejecting promise is covered, and so is a
clock that cannot make a timestamp. Each is written as
`ON_EXPOSURE_FAILED` through the request-path delivery: the rate limit is decided at once (one line per
instance per minute, shared with the `error` event) and both run in a microtask after
`getVariation` returns. The line carries the instance, the error's name and its `code` when it has a
string one (cut at 64 characters), never its message (which can hold the event). The name is the thrown
value's type when it has no string `name`. Nothing reaches the caller of `getVariation`.

**Repeats, and no retry.** `onExposure` is called once for each `getVariation` that puts an id in an arm, and
once for each `record()` of a peek that did,
so a user gives one call per request; every repeat of one exposure has the same `exposureKey`. A call
that fails is logged and not made again. The library does not
de-duplicate, so its memory never grows with the number of users; the usage guide's recipe
[Drop repeated exposures](../../../../guide/usage.md#drop-repeated-exposures) shows an app how to
drop repeats.

**When `onExposure` is missing** (absent, `null` or any value that is not a function), one `EXPOSURES_NOT_RECORDED` warning is written after the first pass, to the
logger or to the console when there is none, and to the `error` event; nothing is recorded.

| Rule | Test (`tests/runtime/exposure.test.ts`)                                                                                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1   | `E1`: a property test over random states, ids and options against an independent oracle                                                                                                                                                     |
| E2   | `E2`: one test each for nothing live, not served, invalid id, forced view, an unresolved force                                                                                                                                              |
| E3   | `E3`: a property test over repeated calls; the key survives a payload fix (new revision and `configVersion`)                                                                                                                                |
| E4   | `E4`: a throw, a rejection, hostile thenables, a throwing logger; the message is asserted absent from every output                                                                                                                          |
| E5   | `E5`: the console warning with no logger, the logger when given, no warning when `onExposure` is set                                                                                                                                        |
| E6   | `E6`: every case of the published `tests/conformance/assignment-vectors.json` is served through `getVariation`; the arm and bucket are rebuilt from the event and the stored bytes at `configVersion` with the reference in `tests/helpers` |
| E7   | `E7`: see below                                                                                                                                                                                                                             |

**How E7 is measured.** For the duration of a batch the test wraps `Map.prototype.set`, `Set.prototype.add`
and `Array.prototype.push` and notes every receiver. After two batches of 50,000 distinct ids it asserts
that no collection touched in both batches changed size and that the largest collection touched is under
1,000 entries. A control runs the same detector against a sink that remembers every key and must see it
grow. The wrapped check is exact but sees only those three types. No heap snapshot gates anything,
because heap sizes are not deterministic.

A second E7 check does not depend on collection types: two batches of 100,000 distinct 76-character
ids, a full garbage collection after each (the test turns `--expose-gc` on at run time with
`v8.setFlagsFromString` and `vm.runInNewContext('gc')`, so no flag or config is needed), and
`heapUsed` may grow between the ends of the two batches by less than 1 MiB. Measured over 10 runs:
the library changed by about -13 KB every run (spread under 100 bytes); a control sink that keeps
every id in a plain object grew by 15.9 MB (15,891,984 to 15,892,080 bytes), 15 times the cap.
A plain-object memo and a growing string, each planted in the sink once, both fail it.

## Log lines

The level of each code is in `LOG_LEVELS` (`types.ts`). Every line is `logger.<level>(message,
{ code, ... })`; a `warn` or `error` line also raises the `error` event with the same code and message.

| Code                     | Level | Written when                                                                               | Fields beside `code`                                                                                                                                                              |
| ------------------------ | ----- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EXPOSURES_NOT_RECORDED` | warn  | the first pass, `onExposure` missing                                                       | none                                                                                                                                                                              |
| `REFRESH_FAILED`         | warn  | first store failure of a streak                                                            | `error` (the failure kind)                                                                                                                                                        |
| `CONFIG_STALE`           | error | the 10th refresh of a streak, then each hour                                               | `ageMs` since the last refresh that fully succeeded started, `instances` when only some                                                                                           |
| `CONFIG_RECOVERED`       | info  | the refresh that ends a store failure or emptied store                                     | `staleMs`, from the same start as `ageMs` to the recovery                                                                                                                         |
| `DOCUMENT_REFUSED`       | error | a refresh refused a document, or the listing skipped one                                   | `instance`, `check` (the rule, or `not-a-regular-file` for a skipped link, folder or device), and for the size rule `maxDocumentBytes` and, when the bytes were read, `sizeBytes` |
| `STORE_EMPTY`            | error | no document found while some are held; warn when ready with none                           | none                                                                                                                                                                              |
| `INSTANCE_REMOVED`       | warn  | a held document is gone and others remain                                                  | `instance`                                                                                                                                                                        |
| `INSTANCE_NOT_FOUND`     | info  | a name with no document, asked for by `getInstance` or named in `instances`; once per name | `instance`                                                                                                                                                                        |
| `INVALID_PAYLOAD`        | error | a stored payload or a merged locale fails the check                                        | `instance`, `experiment`, `variation`                                                                                                                                             |
| `INVALID_ID`             | warn  | `getVariation` or `peekVariation` got an id it cannot bucket                               | `instance`, `idType`                                                                                                                                                              |
| `ON_EXPOSURE_FAILED`     | error | `onExposure` threw or rejected                                                             | `instance`, `errorName`, `errorCode` when it has one (never the error's message)                                                                                                  |
| `LISTENER_FAILED`        | error | a listener of an event threw or rejected                                                   | `event`, `errorName`, and for `error` `forCode`                                                                                                                                   |
| `NOT_READY`              | warn  | a default served before ready (`createInBackground`)                                       | none                                                                                                                                                                              |
| `INSTANCE_NOT_LOADED`    | warn  | a default served for an instance not held (`instances` option), once until it is let go    | `instance`                                                                                                                                                                        |

`ON_EXPOSURE_FAILED` is written by the exposure path (see Exposure). Who is called with what is in
[Events and waitUntilReady](#events-and-waituntilready). A logger that throws is ignored. No line and no
event carries a payload, an id, a stored key or document text; the document problems come from the core
and name only structural paths.

## The rate limit

`Reporter` keeps the time of the last line written for each (code, instance) pair, the instance being
empty for whole-store lines. A line inside 60 seconds of the last one for its pair is dropped for the
logger and for the `error` event alike, so the two always agree. Every code is limited, `LISTENER_FAILED` and
`CONFIG_RECOVERED` included. `LISTENER_FAILED` has one allowance for each event. The map
is pruned of expired pairs once it passes 1,024.

```
 DOCUMENT_REFUSED for "paywall" at t = 30 s   written (logger + error)
                                 t = 60 s     dropped (30 s since the last)
                                 t = 90 s     written (60 s since the last)
```

## Close

`close()` sets a flag, clears the pending timer and resolves at once; it is safe to call twice. It does not wait for
a refresh already running: that one's store calls in flight may finish after `close()` has resolved; it starts no
further read, applies nothing, writes no line and sets no timer. A `refreshInstance` read under way is given up
at once and rejects with `CLOSED`. No listener is called after `close()`, and a
`waitUntilReady` still waiting is rejected. Calls after `close()` keep working
on the last snapshot (`getInstance`, `getAllInstances`); only the refreshing stops. A request-path line
already queued when `close()` is called is still delivered in its microtask. The real clock's
timers are `unref`ed, so a refresh never keeps a process alive; only a `create` that is still loading, a pending
`waitUntilReady` and a `ready` listener not yet told do.

## Time and randomness

`Runtime.start` and `Runtime.startInBackground(options, { clock, random })` are the internal factories
the tests use; the public `OpenChameleon` calls pass neither and gets the real clock and `Math.random`. `Clock` is `now`,
`setTimeout`, `clearTimeout`. The jitter is `interval * (0.9 + 0.2 * random())`, so each wait is within
10 % of the interval.

## Errors and what a caller sees

| Where                                          | What                                                                                                                                                    | A caller sees                                                                                                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`                                       | no `storage`, a non-integer or non-positive `refreshIntervalMs`, `maxDocumentBytes` or `maxLocaleValues`, or a `refreshIntervalMs` above 715,827,882 ms | `TypeError` or `RangeError`; `createInBackground` throws it                                                                                                                                                                            |
| `create`                                       | listing or a read answers `accessDenied`                                                                                                                | `StartupError` `STORE_ACCESS_DENIED` (`createInBackground` serves defaults)                                                                                                                                                            |
| `create`                                       | listing or a read answers `unreachable` or `failed`, or the adapter throws                                                                              | `StartupError` `STORE_UNREACHABLE` (the throw is the `cause`) (`createInBackground` serves defaults)                                                                                                                                   |
| `create`                                       | a document with another `formatVersion`                                                                                                                 | `StartupError` `UNKNOWN_FORMAT_VERSION`, naming the instance (not thrown by `createInBackground`)                                                                                                                                      |
| `create`                                       | a document that is too large, not UTF-8, not JSON or breaks a rule, or a listed name that is a link or a folder                                         | `StartupError` `INVALID_DOCUMENT`, naming the instance and the rule (not thrown by `createInBackground`)                                                                                                                               |
| `waitUntilReady`                               | the timeout passed; or `close()` before ready                                                                                                           | `StartupError` `NOT_READY`; or `CLOSED`                                                                                                                                                                                                |
| `waitUntilReady`                               | a `timeoutMs` that is not an integer from 1 to 2^31 - 1                                                                                                 | a rejection with a `RangeError`                                                                                                                                                                                                        |
| `on`, `off`                                    | an unknown event, or a listener that is not a function                                                                                                  | `TypeError`                                                                                                                                                                                                                            |
| `refreshInstance`                              | a name that breaks the grammar; a `configVersion` that is not a string                                                                                  | `ValidationError` `INVALID_NAME`; `TypeError`                                                                                                                                                                                          |
| `refreshInstance`                              | the store fails or does not answer in time, or the document is refused                                                                                  | `StorageError` `STORAGE_FAILED`; what is held keeps serving                                                                                                                                                                            |
| `refreshInstance`                              | `close()` was called, and the version asked for is not the one held                                                                                     | `StartupError` `CLOSED`                                                                                                                                                                                                                |
| `create`                                       | `instances` is not an array; a name in it breaks the grammar                                                                                            | `TypeError`; `ValidationError` `INVALID_NAME`                                                                                                                                                                                          |
| `releaseInstance`                              | no `instances` option; a name that breaks the grammar                                                                                                   | `TypeError`; `ValidationError` `INVALID_NAME`                                                                                                                                                                                          |
| `getInstance`                                  | a name that breaks the grammar                                                                                                                          | `ValidationError` `INVALID_NAME`                                                                                                                                                                                                       |
| `getInstance`                                  | a default that is not plain JSON data (undefined, a function, a class instance)                                                                         | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| `getInstance`                                  | the same name with a different default                                                                                                                  | `ValidationError` `DEFAULT_MISMATCH`                                                                                                                                                                                                   |
| `getInstance`                                  | a default that fails its own `validate`                                                                                                                 | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| `getInstance`                                  | a `validate` that is not a function                                                                                                                     | `TypeError`                                                                                                                                                                                                                            |
| refresh                                        | store failure, refused document, bad payload                                                                                                            | nothing thrown: log lines and events above                                                                                                                                                                                             |
| `manage` (static)                              | no `storage`, a non-positive `maxDocumentBytes` or `maxLocaleValues`                                                                                    | `TypeError` or `RangeError`                                                                                                                                                                                                            |
| `manage` (static)                              | a name that breaks the grammar                                                                                                                          | `ValidationError` `INVALID_NAME`, before anything is read                                                                                                                                                                              |
| `manage` (static)                              | the store refuses or cannot be reached; an other-format or invalid document                                                                             | `StartupError` `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE`, `UNKNOWN_FORMAT_VERSION`, `INVALID_DOCUMENT`                                                                                                                                |
| `chameleon.manage`                             | a name that breaks the grammar                                                                                                                          | `ValidationError` `INVALID_NAME`                                                                                                                                                                                                       |
| `manage` (either)                              | a `default` that is not plain JSON data (`undefined` too) or fails its `validate`                                                                       | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| `manage` (either)                              | a `validate` that is not a function                                                                                                                     | `TypeError`                                                                                                                                                                                                                            |
| a write                                        | the experiment name passed on its own instead of `{ name }`                                                                                             | `TypeError`                                                                                                                                                                                                                            |
| a write                                        | the adapter declares no compare-and-set                                                                                                                 | `StorageError` `CONDITIONAL_WRITES_UNSUPPORTED`, nothing read or written                                                                                                                                                               |
| a write                                        | another write landed since the read (a lost compare-and-set)                                                                                            | `ConflictError` `CONFLICT`: read again and retry                                                                                                                                                                                       |
| a write                                        | the call named an `expectedVersion` and the stored document is no longer that version                                                                   | `ConflictError` `CONFLICT`, nothing written: read again with `readExperiments` and decide                                                                                                                                              |
| a write                                        | the change breaks a lifecycle rule or a field rule                                                                                                      | `ValidationError`: `EXPERIMENT_EXISTS`, `ANOTHER_EXPERIMENT_LIVE`, `INVALID_STATE`, `LIVE_CHANGE_REFUSED`, `EXPERIMENT_IS_LIVE`, `NOT_ARCHIVED`, `CONTINUE_FROM_MISMATCH`, `LOCALES_INCOMPLETE`, `INVALID_SPLIT_TABLE`, `INVALID_NAME` |
| a write                                        | a payload fails the instance's shape or `validate` (an instance, or a `manage` handle given either), or has a forbidden key or is not plain data        | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| a write                                        | the document would pass `maxDocumentBytes`, or pass `maxLocaleValues` payload values across locales, or the store answers `tooLarge`                    | `ValidationError` `DOCUMENT_TOO_LARGE`                                                                                                                                                                                                 |
| a write or a read                              | the experiment, the `continueFrom` experiment or the instance's document is missing                                                                     | `NotFoundError` `NOT_FOUND`                                                                                                                                                                                                            |
| a write or a read                              | the store fails, the adapter throws, or the stored document is invalid or of another format                                                             | `StorageError` `STORAGE_FAILED` (a throw is the `cause`)                                                                                                                                                                               |
| `getAllArchivedExperiments`, `readExperiments` | the same read failures as a write                                                                                                                       | a rejected promise with `STORAGE_FAILED` or `DOCUMENT_TOO_LARGE`                                                                                                                                                                       |
| `getVariation`, `peekVariation`                | a `force` that names no servable experiment or variation, or is not well formed                                                                         | `ValidationError` `FORCE_UNRESOLVED`                                                                                                                                                                                                   |
| `getVariation`, `peekVariation`                | a bad id, a bad locale, no live experiment                                                                                                              | nothing thrown: the default, and `INVALID_ID` for a bad id                                                                                                                                                                             |

## Worked examples

A management call on an instance, then served at once:

```ts
const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })
await paywall.createExperiment(
  { name: 'paywall-2026' },
  { name: 'control', data: { layout: 'classic', trialDays: 7 } },
  [{ name: 'slideshow', data: { layout: 'slideshow', trialDays: 7 } }],
  [50, 50],
)
await paywall.activateExperiment({ name: 'paywall-2026' })
paywall.getVariation('user-1').experiment // 'paywall-2026', before any refresh
```

```ts
const chameleon = await OpenChameleon.create({
  storage: file({ dir: './experiments' }),
  onExposure: (e) => analytics.track('exposure', e),
})
chameleon.on('error', ({ code, instance }) => alerts.send(code, instance ?? 'the store'))
const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })
chameleon.getAllInstances() // ['paywall'] once paywall.json exists
await chameleon.close()
```

A store outage of 12 minutes at the default interval: one `REFRESH_FAILED` at the first failed
refresh, one `CONFIG_STALE` (`ageMs` about 300,000) at the 10th, `CONFIG_RECOVERED` (`staleMs` about
720,000) at the first success, and every request served the whole time from the snapshot taken before.

## Alerts

Management logs nothing and raises no event: a management call raises a typed error to its caller, so
what to watch lives in the calling code (a script, the CLI, an admin job). Watch `CONFLICT` (another
writer is changing the same instance, so reading again and retrying is the usual answer) and
`STORAGE_FAILED` (the store could not be read or written, or holds an invalid or newer document).

Alert at least on `DOCUMENT_REFUSED`, `STORE_EMPTY` and `CONFIG_STALE`; `INSTANCE_REMOVED` says a deployed instance lost its document; `REFRESH_FAILED` is the early warning and
`INVALID_PAYLOAD` says a stored payload is refused: its experiment is not served, or one locale is ignored.
With the `instances` option, `INSTANCE_NOT_LOADED` says the application asked an instance the server does not hold.
A team can also alert when the `refresh` event goes quiet.
