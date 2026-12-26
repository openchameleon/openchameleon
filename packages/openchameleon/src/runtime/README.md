# runtime

The part of the library that runs: it loads every instance's document from the store, keeps an
immutable snapshot in memory, re-reads the store on a timer, and keeps serving the last good copy
when the store or a document goes wrong. It writes the library's log lines and calls its hooks, under
one rate limit. `getVariation` sits on top of it and reads an instance through `view()` and reports
through the same reporter; it also records each exposure through `onExposure` (see Exposure). The
same folder holds the management calls (`Management`): changes written to the store with
compare-and-set, through an instance, through `chameleon.manage(name)`, or through the static
`OpenChameleon.manage` that needs no runtime at all (see Management).

Status: built; living.

Where it sits: `src/core` (pure documents, history, shape check, overlay merge) is below it,
`src/storage` (the adapter interface and the file adapter) is beside it, and `src/api` (the public
`OpenChameleon.create` and `OpenChameleon.manage`) is above it.

```
src/runtime/
├── runtime.ts     Runtime: start (create), refresh loop, getInstance, manage, getAllInstances, getActiveInstances, status, close
├── serve.ts       getVariation's request path: id, assignment, locale, force; the one point that records an exposure
├── exposure.ts    the onExposure sink: builds the event, calls the function, contains every failure
├── snapshot.ts    the snapshot types, and compileInstance: payload checks, locale merging and the prepared arms
├── documents.ts   readDocument and loadDocument: one adapter read mapped to found (ok) / unchanged / gone / refused / failed
├── management.ts  Management: the management calls (read, apply, compare-and-set write); openManagement, the static manage
├── experiment.ts  toExperiment: a stored experiment and its replayed view as the result a management call returns
├── staleness.ts   the streak of refreshes that did not fully succeed, and which line each earns
├── reporter.ts    the one place a line leaves: logger, onError, the rate limit, hook safety
├── clock.ts       Clock and Random, and the real clock (timers that never hold the process open)
└── types.ts       the public types: options, hooks, logger, the log codes and their levels
```

## Table of contents

- [Startup](#startup)
- [Starting while the store is down](#starting-while-the-store-is-down)
- [An emptied store, a missing document, a refused or unread one](#an-emptied-store-a-missing-document-a-refused-or-unread-one)
- [One refresh](#one-refresh)
- [The last good copy](#the-last-good-copy)
- [What `status()` answers](#what-status-answers)
- [The snapshot and what `getVariation` reads](#the-snapshot-and-what-getvariation-reads)
- [Payload checks and locales](#payload-checks-and-locales)
- [Memory](#memory)
- [Management](#management)
- [getVariation](#getvariation)
- [Exposure](#exposure)
- [Log lines and hooks](#log-lines-and-hooks)
- [The rate limit](#the-rate-limit)
- [Close](#close)
- [Time and randomness](#time-and-randomness)
- [Errors and what a caller sees](#errors-and-what-a-caller-sees)
- [Worked examples](#worked-examples)
- [Choices where the specs are silent](#choices-where-the-specs-are-silent)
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
   ▼
 drop archived experiments, build the first snapshot
   │  no onExposure? ──► EXPOSURES_NOT_RECORDED (warn)
   │  no document listed? ──► STORE_EMPTY (warn)
   ▼
 onStart({ instances: [{ name, configVersion }] })     not awaited; a throw becomes HOOK_FAILED
   ▼
 first timer set; create() resolves
```

A rejected `create()` leaves no timer and starts no refresh. Only files named `<instance>.json` with a
valid name are read; the adapter's listing already drops everything else, and the runtime drops what
slips through. The runtime's keys are relative to the adapter's root (`paywall.json`, and a listing of `''`): the
adapter owns its prefix, so the library never knows it and no log line or `onError` payload carries one.

## Starting while the store is down

`startup: 'serve-defaults'` changes what the first pass does with a failure; `startup` absent or
`'fail-fast'` (the default) is the Startup flow above and rejects on any store failure or refused
document. Under `serve-defaults`, `create` serves what it can.

```
 create({ startup: 'serve-defaults' })
   ▼
 first pass, bounded at 5 s (or the pass deadline if shorter)
   │
   ├─ the listing failed or did not answer ──► every instance serves its default
   │                                           REFRESH_FAILED · no onStart yet
   └─ the store was listed (the start)
        │  read and accepted ──► served
        │  refused ────────────► its default, DOCUMENT_REFUSED
        │  not read ───────────► its default, REFRESH_FAILED, read again at each refresh
        ▼
      onStart with the instances that loaded ──► create resolves
```

- `onStart` is called once, at the first listing of the store that answers: inside `create`, or at
  a later refresh if `create` could not list it. It names the instances loaded at that moment,
  possibly none. An instance that loads later appears in `onRefresh`'s `changed`, if the refresh
  that read it read every document it needed.
- What the request path reads for an instance that is not loaded is the empty view of an instance
  with no document: it answers the default passed to `getInstance`, no id is placed and no
  exposure can be recorded. `force` throws `FORCE_UNRESOLVED`.
- Until the store has been listed, a write through a management handle reaches the store and its copy
  is kept for the synchronous listings, but is not served.
- The bound applies to this first pass only. When it expires after the listing answered, what was
  read by then is served and the rest counts as unread; reads still in flight are ignored. A hung
  store still lets `create` resolve within 5 s. Without the option the first pass keeps the full
  deadline and `create` rejects.
- The staleness streak starts at this first pass, so `CONFIG_STALE` comes after nine more
  unsuccessful refreshes. `CONFIG_RECOVERED` follows the first fully successful one, if the streak
  had a store failure.

Worked example, store down at 12:00:00 with a 30 s interval:

```
 12:00:00  create() resolves; REFRESH_FAILED { error: 'unreachable' }; onError called
 12:00:30  refresh fails; every getVariation('u1') is { data: default, variation: null }
 12:04:30  the 10th failure in the streak: CONFIG_STALE { ageMs: 270000 }
 12:05:00  the store answers: documents installed, CONFIG_RECOVERED { staleMs: 300000 },
           onStart({ instances: [{ name: 'paywall', configVersion: '9f1c…' }] });
           getVariation('u1') now assigns an arm and onExposure is called
```

## An emptied store, a missing document, a refused or unread one

A wrong bucket, prefix or folder lists cleanly and holds nothing, so an empty listing is never
silently believed by a server that holds documents. "Holds" means has loaded or written at least one
document; an instance document is a listed `<name>.json`. A name the listing reports in `skipped` (a
link, say) counts as something there only when it is the name of a held document: a listing of no
documents and an unrelated skipped name is still an empty one, and then only `STORE_EMPTY` is logged.

A store whose last file is deleted therefore keeps serving what servers hold. To retire an
experiment, deactivate it, wait until every server has refreshed (about 33 seconds with the default
interval), then delete the file.

Two live instances, `alpha` and `beta`. At startup, `beta` is the one at fault:

| The store answers  | `fail-fast` (default)                                   | `serve-defaults`                                                         |
| ------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------ |
| no document at all | resolves; `STORE_EMPTY` (warn); both default; `onStart` | the same                                                                 |
| the listing fails  | rejects `STORE_UNREACHABLE` or `STORE_ACCESS_DENIED`    | resolves; `REFRESH_FAILED`; both default; `onStart` at the first listing |
| no `beta` document | resolves; `INSTANCE_NOT_FOUND` at `getInstance('beta')` | the same                                                                 |
| `beta` refused     | rejects `INVALID_DOCUMENT` or `UNKNOWN_FORMAT_VERSION`  | resolves; `DOCUMENT_REFUSED`; `alpha` served, `beta` default             |
| `beta` unread      | rejects `STORE_UNREACHABLE` or `STORE_ACCESS_DENIED`    | resolves; `REFRESH_FAILED`; `alpha` served, `beta` default and retried   |

A refresh of a server that holds both, the same under either option:

| The store answers  | Logged                    | Served                      | Successful | `onRefresh` | `CONFIG_STALE` at the 10th |
| ------------------ | ------------------------- | --------------------------- | ---------- | ----------- | -------------------------- |
| no document at all | `STORE_EMPTY` (error)     | both last copies            | no         | no          | the whole store            |
| the listing fails  | `REFRESH_FAILED`          | both last copies            | no         | no          | the whole store            |
| no `beta` document | `INSTANCE_REMOVED` `beta` | `alpha`; `beta` default     | yes        | yes         | none                       |
| `beta` refused     | `DOCUMENT_REFUSED` `beta` | both (`beta` its last copy) | no         | yes         | names `beta`               |
| `beta` unread      | `REFRESH_FAILED`          | both (`beta` its last copy) | no         | no          | names `beta`               |

- When the only held document is removed, the store lists none, so it is the first row: the copy
  keeps serving and `STORE_EMPTY` repeats until a document is back or the server restarts.
- When the documents return, `CONFIG_RECOVERED` follows as after any store failure.
- A server that never held a document (no experiment created yet) logs nothing on its refreshes.
- `INSTANCE_NOT_FOUND` (info) is written once per name per process, when `getInstance` first asks for
  a name the last listing did not show, or at the first listing for names asked for before it. It is
  expected before an instance's first experiment exists, and is the only sign of a mistyped name.
- When the store was listed and only some documents are refused or unread, `CONFIG_STALE` carries
  `instances` and its message names them (the first ten, then a count): the others are current.

## One refresh

The interval is `refreshIntervalMs` (default 30,000 ms), at most 715,827,882 ms (about 8.3 days), a
third of the 2^31 - 1 ms that Node can hold in one timer: a pass's deadline is three intervals, and a
timer above the limit fires at once. A larger value makes `create` reject with a `RangeError` that
names the ceiling.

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
 log lines (refused documents, CONFIG_STALE / CONFIG_RECOVERED), then onRefresh({ changed, removed })
   ▼
 next timer, timed from the end of this refresh (refreshes never overlap)
```

Each pass over the store (the listing and every read) is raced against a deadline on the injected
clock of three refresh intervals, never under 30 seconds. A deadline reached before the listing
answered fails the pass and applies nothing. After it, the pass is applied as far as it got: the
documents read are installed, instances the listing no longer shows are dropped, and each unanswered
read counts as failed, so its document keeps the last good copy and is named in `CONFIG_STALE` when
only some are at fault. At startup a `fail-fast` `create` rejects with `STORE_UNREACHABLE` either
way; at a refresh the pass is not successful (`REFRESH_FAILED`, no `onRefresh`) and the next refresh
is scheduled. An adapter answer that arrives after the deadline changes nothing, and the abandoned
pass starts no further reads. Reads run eight at a time, so eight that never answer hold back the
reads queued behind them. Anything unexpected thrown after the read, or by the clock or the
random source while scheduling, is caught: it counts as a failed refresh and scheduling is retried
after one interval on the real timer, so no rejection escapes and the loop does not stop.

A document refused at some version is remembered with that version: while the listing still shows
it, it is not downloaded again, yet each refresh still counts as not fully successful and repeats
`DOCUMENT_REFUSED` (rate-limited). A new version is read again.

A name the adapter's listing reports in `skipped` (the file adapter does for anything named like a
document that is not a regular file: a link, a folder, a device) is logged as `DOCUMENT_REFUSED`
(level `error`) with the check `not-a-regular-file`, at startup and at each refresh while it is
there, at most once per instance per minute. It is not a failed refresh: the listing succeeded, the
other instances are served and `onRefresh` fires. Unlike a refused document, which keeps its last
good copy, a skipped name is treated as absent: a copy served for it is dropped and its instance
serves the default until a regular file is back.

A refresh where nothing changed is one `list` and no reads. An instance created after the server
started is new in the listing and is read at the next refresh. A document the listing no longer shows
(or whose read answers `notFound`) is dropped with `INSTANCE_REMOVED`, and its instance serves its
default again, unless the listing shows no document at all (see
[An emptied store](#an-emptied-store-a-missing-document-a-refused-or-unread-one)).

## The last good copy

```
 refresh N   ok        snapshot A  ──────────────────────────────►  serving A
 refresh N+1 store down  keep A, count 1:  REFRESH_FAILED (warn, once per streak)   serving A
 refresh N+2..N+9      keep A, count 2..9: nothing new                              serving A
 refresh N+10          keep A, count 10:   CONFIG_STALE (error), age = time since the last success began
 each hour after       keep A:             CONFIG_STALE again
 refresh N+k ok        snapshot B, count 0: CONFIG_RECOVERED (info, once), then onRefresh
```

A streak is a run of refreshes that did not fully succeed: the store failed (the listing or any
read), it listed no document although some are held, or a document was refused. Both count toward `CONFIG_STALE` (10 refreshes, 5 minutes at the
default interval). A store failure earns `REFRESH_FAILED`; a store failure or an emptied store earns, when it ends, `CONFIG_RECOVERED`;
a streak that was only refused documents ends silently when they are repaired. Serving never stops.
A failed listing applies nothing. A failed or unanswered read applies every other document that was read and
accepted: the failing document keeps its last good copy, and the refresh counts as failed.

## What `status()` answers

`chameleon.status()` returns `{ ready, lastGoodRefreshAt, instances }`. It is synchronous, reads memory only,
never throws and works after `close()`. Nothing on the request path reads it or writes for it.

- `ready`: true once a listing of the store has answered and at least one of the documents it showed was
  loaded, or it showed none. So a server that starts with a store it may list but not read, or whose every
  document it refuses, is not ready, and one that starts with a new store and no experiment yet is
  (`STORE_EMPTY` says so in the log). **It never turns `false` again**: a later bad document, failed read or outage
  changes nothing the server already serves, so it must not take every server out of a load balancer at once. It says nothing about one particular instance.
- `lastGoodRefreshAt`: when the last pass that fully succeeded **started**, in UTC ISO 8601, or `null` when
  none has. The start, not the end: what the pass read is at least that new, never newer than it says. It
  is the one time `CONFIG_STALE` measures its `ageMs` from, so a pass counts here exactly when it ends the
  staleness streak.
- `instances`: each instance whose document this server holds, with the `configVersion`
  (the SHA-256 of the document's bytes, the one exposure events carry), in alphabetical order.

| State of the server                                                                        | `ready`                                                 | `lastGoodRefreshAt`                                   | `instances`                                                                   |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| before the first listing answers (`serve-defaults`), a write through this process included | `false`                                                 | `null`                                                | empty: everything serves its default                                          |
| a good start                                                                               | `true`                                                  | the start of that pass                                | every document                                                                |
| a new store with no document                                                               | `true`                                                  | the start of that pass                                | empty                                                                         |
| a start that refused or could not read some documents (`serve-defaults`)                   | `true`                                                  | `null`                                                | the documents that loaded; the others serve their defaults and are not listed |
| a start that refused or could not read every document (`serve-defaults`)                   | `false`                                                 | `null`                                                | empty                                                                         |
| a start whose listing shows only links or folders (`DOCUMENT_REFUSED`)                     | `false`, until a document is loaded                     | the start of that pass, and of each good one after it | empty                                                                         |
| a later refresh that fully succeeds                                                        | `true`                                                  | the start of that pass                                | what that pass found                                                          |
| a refresh that could not list the store (`REFRESH_FAILED`, later `CONFIG_STALE`)           | unchanged                                               | unchanged                                             | unchanged                                                                     |
| a refresh that read only some documents                                                    | unchanged; `true` from the first listed document loaded | unchanged                                             | the read ones as they are now; an unread one at its last good `configVersion` |
| the first document of a new store cannot be read, or is refused                            | unchanged: `true`                                       | unchanged                                             | without that one, which serves its default as before                          |
| a refused document that keeps its last good copy (`DOCUMENT_REFUSED`)                      | unchanged                                               | unchanged                                             | that one at its last good `configVersion`; the others as they are now         |
| a name the listing skipped, a link or a folder (`DOCUMENT_REFUSED`)                        | unchanged                                               | the start of that pass                                | without that one, even if it was served before                                |
| the store lists no document while some are held (`STORE_EMPTY`)                            | unchanged                                               | unchanged                                             | unchanged                                                                     |
| one held document is gone and others remain (`INSTANCE_REMOVED`)                           | unchanged                                               | the start of that pass                                | without that one                                                              |
| after a write made by this process                                                         | unchanged until the next refresh                        | unchanged (a write is not a refresh)                  | the written instance at its new `configVersion`, at once                      |
| after `close()`                                                                            | as before                                               | unchanged, so its age only grows                      | as before; a write by this process still shows                                |

A readiness probe reads `status().ready`. `instances` is for a page or an alert that needs one instance: as a
probe it would be false on every new store, and on every server at once when that document goes. An alert
on age reads `lastGoodRefreshAt` (`null` counts as old); it is no reason to take a server out, since one refused
document stops that time on every server at once while the other experiments stay current. After a change, it is
out when every server reports a `configVersion` for that instance other than the one before the change, all the
same, and none has logged `INVALID_PAYLOAD`.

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

Every payload of every experiment that is not archived is checked when `getInstance` first supplies
the default and whenever that instance's document is loaded. An experiment with a failing base payload
is not servable on that server (everyone gets the default, `variation: null`) and `INVALID_PAYLOAD`
names the instance, experiment and variation.

Locale overlays are merged over each arm's base payload at load (`core/overlay.ts`: objects merge key
by key into new frozen objects with no prototype; arrays and plain values replace) and the result is
checked like any payload. A locale whose merged payload fails is dropped from every arm of that
experiment and logged; the experiment itself stays servable. Merged payloads are keyed by the canonical
tag (`es-mx` is held as `es-MX`).

## Memory

A server builds, checks and keeps one merged payload for each arm and locale of every experiment that
is not archived, so payload values multiplied by locales is what costs time and memory. Two rules
bound it: an overlay with no keys serves the arm's own payload object (at the top or nested, nothing
is copied), and the document check refuses a document with more than `MAX_LOCALE_PAYLOAD_VALUES`
(500,000) payload values across its locales: every object member and array element of each arm's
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
   │  payloads written are checked on a getInstance handle (INVALID_PAYLOAD); not on a manage handle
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
- **What can still be stale in memory.** A refresh pass takes the entries when it starts, before it
  lists the store, and installs what it read when it finishes. A write that lands in between
  replaces an entry the pass started from, so the finish keeps that entry and drops the pass's
  reading of it, for every instance the write touched (an instance the write created included);
  instances the write did not touch are updated as usual. Two writes to one instance made by this
  process are ordered by the order their reads came back: each later write read the document its
  predecessor wrote, so its read came back after the predecessor's, and a result that arrives after
  a later write's result is dropped. What can still be behind: a write made by another process lands
  in the store after this process's pass has read that instance, and this process serves the older
  document until the next refresh, at most one interval plus the time a pass takes; and if
  installing a landed write in memory ever throws, the call still resolves (its write landed) and
  the next refresh installs the document, at most one interval later. One narrow case can also put
  an older document back in memory: a write lands but its call then fails, so nothing is remembered;
  a refresh installs the newer document; then an earlier write's late result arrives and replaces
  it, until the next refresh. The refresh keeps no read order of what it installs, so it cannot tell
  that result is older. The store is never affected by any of this: it is only ever written by a
  call's own compare-and-set. The static handle replaces its copy with every document it reads and
  with each write in the same read order, so an older write result never replaces a newer one; a
  read is a point-in-time view and replaces the copy as it arrives.
- **The static `manage` reads one document.** Opening reads `<name>.json` and nothing else: no listing,
  no other instance, no timer (it uses the clock only for `now`), no log line and no exposure warning,
  so a refused document elsewhere cannot stop it. It rejects with `StartupError` when that document
  cannot be read, with the codes `create` uses.
- **Results.** Each write resolves to an `Experiment` built by `toExperiment`: the stored fields, the
  state and the five times found by replaying the history, the splits as the percentages the caller
  gave, the overlays as stored. The seed is left out. `swapExperiment` resolves to `{ from, to }`;
  `deleteExperiment` resolves to the experiment as it was.
- **The time of a change** is the clock's `now` when the call starts applying, as ISO 8601 in UTC; the
  operator is recorded as given.
- **One write per call.** A swap changes two experiments in one document and one write; archive,
  unarchive and delete are one write each.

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
   │     unassigned (no range holds the bucket) ─► default, nulls
   │     assigned to the first arm whose end is above the bucket ─► the one place an assignment is made
   │                           ─► the arm's prepared result for the locale ─► exposure ─► return it
   ▼
 pick by locale: canonical request tag exact ─► language alone ─► the arm's base
```

What each case returns and logs:

| Case                                                          | `data`                | `variation`, `experiment` | Logs                                        |
| ------------------------------------------------------------- | --------------------- | ------------------------- | ------------------------------------------- |
| user assigned to an arm                                       | that arm's payload    | the arm, the experiment   | nothing                                     |
| user in no range (a split under 100 %)                        | the default           | `null`, `null`            | nothing                                     |
| no live experiment, or the live one failed the instance check | the default           | `null`, `null`            | nothing (`INVALID_PAYLOAD` was logged once) |
| invalid id                                                    | the default           | `null`, `null`            | `INVALID_ID`, field `idType`                |
| `force` that resolves                                         | the forced arm's data | the arm, the experiment   | nothing; result has `forced: true`          |
| `force` that does not resolve                                 | throws                |                           | nothing                                     |

`data` is the stored, already deep-frozen payload (or `instance.default`), so changing it throws in
strict mode and cannot change what the next request gets; the result object is frozen too. Its type
is the default's type made read-only at every depth. `123` and `"123"` give the same arm (the core
turns a safe integer into its decimal digits first).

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

The language alone is the tag's first subtag; a request for `es` does not match a stored `es-MX`.

**Force.** `force: { experiment, variation }` serves that arm (the control counts as an arm) of that
experiment in any state the snapshot holds: live, stopped or draft. The id is not read, so a bad id
with a force is not an `INVALID_ID`. A locale in the same call still applies. It throws a
`ValidationError` with code `FORCE_UNRESOLVED`, with a message that names no experiment, variation, id
or payload, when: the experiment is not on this instance (an archived experiment is not held), the
variation is not in it, the experiment is not servable on this server because a payload failed the
instance check, or `force` is not an object with two string names (a JavaScript caller's mistake;
`force: null` included). It never falls back to bucketing.

**Invalid ids.** Anything `normalizeId` refuses: not a string or safe integer, empty, a lone
surrogate, over 256 UTF-8 bytes. The line is `INVALID_ID` at level `warn`, fields `instance` and
`idType` (`string`, `number`, `object`, `null`, `array`, ...), never the id; it is limited to one per
instance per minute, for the logger and `onError` together. An id is checked even when nothing is
live, so a broken caller shows before an experiment launches.

**When a request-path line is written.** The rate limit is decided inside the call; the logger and
`onError` run in one microtask after `getVariation` returns, so neither can delay a request. Lines
from the refresh path stay synchronous.

```
 getVariation('')
   ├─ rate limit: written? ── no ─► nothing queued
   │                          yes
   ├─ queueMicrotask(logger + onError)      (a throw in either is caught; HOOK_FAILED as before)
   ▼
 returns the default            ··· later, same tick ···►   INVALID_ID reaches logger and onError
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

```
 getVariation(id, options)
   ├─ force given ───────────────────────────────────────► forced view         no exposure
   ├─ no live, servable experiment ──────────────────────► default             no exposure
   ├─ invalid id ────────────────────────────────────────► default, INVALID_ID no exposure
   ├─ no range holds the bucket (not in v1) ─────────────► default             no exposure
   └─ assign: arm A
        │  serveAssigned (the one place an id is put in an arm)
        ├─ build the result { data, variation, experiment }
        ├─ onExposure(event)      synchronous, once, after the result is built
        │     throw / rejection ─► caught ─► ON_EXPOSURE_FAILED, delivered after the call returns
        ▼
      return the result            (the library never awaits onExposure and keeps no queue)
```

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

**Failures.** A synchronous throw is caught. A returned promise (any thenable) gets a rejection handler
and nothing is held afterwards, including a thenable whose `then` throws, one whose `then` returns a
rejecting promise, and a timestamp that cannot be made from a broken clock. Each is written as
`ON_EXPOSURE_FAILED` through the request-path delivery: the rate limit is decided at once (one line per
instance per minute, shared with `onError`) and the logger and `onError` run in a microtask after
`getVariation` returns. The line carries the instance, the error's name and its `code` when it has a
string one, never its message (which can hold the event). Nothing reaches the caller of `getVariation`.

**Repeats, and no retry.** `onExposure` is called once for each `getVariation` that puts an id in an arm,
so a user gives one call per request; every repeat of one exposure has the same `exposureKey`. A call
that fails is logged and not made again. The library does not
de-duplicate, so its memory never grows with the number of users; the usage guide's recipe
[Drop repeated exposures](../../../../guide/usage.md#drop-repeated-exposures) shows an app how to
drop repeats.

**When `onExposure` is missing** (absent, `null` or any value that is not a function), one `EXPOSURES_NOT_RECORDED` warning is written at startup, to the
logger or to the console when there is none, and to `onError`; nothing is recorded.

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

## Log lines and hooks

The level of each code is in `LOG_LEVELS` (`types.ts`). Every line is `logger.<level>(message,
{ code, ... })`; a `warn` or `error` line also calls `onError` with the same code and message.

| Code                     | Level | Written when                                             | Fields beside `code`                                                                                                                                                              |
| ------------------------ | ----- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EXPOSURES_NOT_RECORDED` | warn  | startup, `onExposure` missing                            | none                                                                                                                                                                              |
| `REFRESH_FAILED`         | warn  | first store failure of a streak                          | `error` (the failure kind)                                                                                                                                                        |
| `CONFIG_STALE`           | error | the 10th refresh of a streak, then each hour             | `ageMs` since the last refresh that fully succeeded started, `instances` when only some                                                                                           |
| `CONFIG_RECOVERED`       | info  | the refresh that ends a store failure or emptied store   | `staleMs`, from the same start as `ageMs` to the recovery                                                                                                                         |
| `DOCUMENT_REFUSED`       | error | a refresh refused a document, or the listing skipped one | `instance`, `check` (the rule, or `not-a-regular-file` for a skipped link, folder or device), and for the size rule `maxDocumentBytes` and, when the bytes were read, `sizeBytes` |
| `STORE_EMPTY`            | error | no document listed while some are held; warn at a start  | none                                                                                                                                                                              |
| `INSTANCE_REMOVED`       | warn  | a held document is gone and others remain                | `instance`                                                                                                                                                                        |
| `INSTANCE_NOT_FOUND`     | info  | `getInstance` of a name with no document, once per name  | `instance`                                                                                                                                                                        |
| `INVALID_PAYLOAD`        | error | a stored payload or a merged locale fails the check      | `instance`, `experiment`, `variation`                                                                                                                                             |
| `INVALID_ID`             | warn  | `getVariation` got an id it cannot bucket                | `instance`, `idType`                                                                                                                                                              |
| `ON_EXPOSURE_FAILED`     | error | `onExposure` threw or rejected                           | `instance`, `errorName`, `errorCode` when it has one (never the error's message)                                                                                                  |
| `HOOK_FAILED`            | error | `onStart`, `onRefresh` or `onError` threw or rejected    | `hook`, `errorName`, and for `onError` `forCode`                                                                                                                                  |

`ON_EXPOSURE_FAILED` is written by the exposure path (see Exposure). Hook arguments: `onStart({ instances })` (once; at the first listing of the store that answers), `onRefresh({ changed, removed })` (after every
successful refresh, even when nothing changed, and also when a document was refused, because the store
was read cleanly; not after a refresh whose listing or a read failed or listed nothing while documents are held, so the first `onRefresh` after
`REFRESH_FAILED` or `CONFIG_STALE` means the store is reachable again),
`onError({ code, level, instance?, message })`. A hook is called synchronously on the refresh
path, and in a microtask after `getVariation` returns on the request path; it is never awaited; a throw or a rejection is caught and logged as `HOOK_FAILED`, which never calls `onError`, so a
failing `onError` cannot loop. A logger that throws is ignored. No line and no hook argument carries a
payload, an id, a stored key or document text; the document problems come from the core and name only
structural paths.

## The rate limit

`Reporter` keeps the time of the last line written for each (code, instance) pair, the instance being
empty for whole-store lines. A line inside 60 seconds of the last one for its pair is dropped for the
logger and for `onError` alike, so the two always agree. Every code is limited, `HOOK_FAILED` and
`CONFIG_RECOVERED` included, and different hooks share one `HOOK_FAILED` allowance per minute. The map
is pruned of expired pairs once it passes 1,024.

```
 DOCUMENT_REFUSED for "paywall" at t = 30 s   written (logger + onError)
                                 t = 60 s     dropped (30 s since the last)
                                 t = 90 s     written (60 s since the last)
```

## Close

`close()` sets a flag, clears the pending timer and resolves at once; it is safe to call twice. `close()` does not wait for an in-flight refresh: its adapter calls may still finish after `close()` has
resolved, and their result is discarded. A
refresh that was already running when `close()` was called finishes its store calls but applies nothing,
writes no line, calls no hook and sets no timer, so no timer is left. Calls after `close()` keep working
on the last snapshot (`getInstance`, `getAllInstances`); only the refreshing stops. A request-path line
already queued when `close()` is called is still delivered in its microtask. The real clock's
timers are `unref`ed, so a pending refresh never keeps a process alive.

## Time and randomness

`Runtime.start(options, { clock, random })` is the internal factory the tests use; the public
`OpenChameleon.create` passes neither and gets the real clock and `Math.random`. `Clock` is `now`,
`setTimeout`, `clearTimeout`. The jitter is `interval * (0.9 + 0.2 * random())`, so each wait is within
10 % of the interval.

## Errors and what a caller sees

| Where                       | What                                                                                                                                                                                   | A caller sees                                                                                                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`                    | no `storage`, a non-integer or non-positive `refreshIntervalMs` or `maxDocumentBytes`, or a `refreshIntervalMs` above 715,827,882 ms, or a `startup` that is not one of its two values | `TypeError` or `RangeError`                                                                                                                                                                                                            |
| `create`                    | listing or a read answers `accessDenied`                                                                                                                                               | `StartupError` `STORE_ACCESS_DENIED` (resolves instead under `startup: 'serve-defaults'`)                                                                                                                                              |
| `create`                    | listing or a read answers `unreachable` or `failed`, or the adapter throws                                                                                                             | `StartupError` `STORE_UNREACHABLE` (the throw is the `cause`) (resolves instead under `startup: 'serve-defaults'`)                                                                                                                     |
| `create`                    | a document with another `formatVersion`                                                                                                                                                | `StartupError` `UNKNOWN_FORMAT_VERSION`, naming the instance (resolves under `serve-defaults`)                                                                                                                                         |
| `create`                    | a document that is too large, not UTF-8, not JSON or breaks a rule                                                                                                                     | `StartupError` `INVALID_DOCUMENT`, naming the instance and the rule (resolves under `serve-defaults`)                                                                                                                                  |
| `getInstance`               | a name that breaks the grammar                                                                                                                                                         | `ValidationError` `INVALID_NAME`                                                                                                                                                                                                       |
| `getInstance`               | a default that is not plain JSON data (undefined, a function, a class instance)                                                                                                        | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| `getInstance`               | the same name with a different default                                                                                                                                                 | `ValidationError` `DEFAULT_MISMATCH`                                                                                                                                                                                                   |
| `getInstance`               | a default that fails its own `validate`                                                                                                                                                | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| refresh                     | store failure, refused document, bad payload                                                                                                                                           | nothing thrown: log lines and hooks above                                                                                                                                                                                              |
| `manage` (static)           | no `storage`, a non-positive `maxDocumentBytes`                                                                                                                                        | `TypeError` or `RangeError`                                                                                                                                                                                                            |
| `manage` (static)           | a name that breaks the grammar                                                                                                                                                         | `ValidationError` `INVALID_NAME`, before anything is read                                                                                                                                                                              |
| `manage` (static)           | the store refuses or cannot be reached; an other-format or invalid document                                                                                                            | `StartupError` `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE`, `UNKNOWN_FORMAT_VERSION`, `INVALID_DOCUMENT`                                                                                                                                |
| `chameleon.manage`          | a name that breaks the grammar                                                                                                                                                         | `ValidationError` `INVALID_NAME`                                                                                                                                                                                                       |
| a write                     | the adapter declares no compare-and-set                                                                                                                                                | `StorageError` `CONDITIONAL_WRITES_UNSUPPORTED`, nothing read or written                                                                                                                                                               |
| a write                     | another write landed since the read (a lost compare-and-set)                                                                                                                           | `ConflictError` `CONFLICT`: read again and retry                                                                                                                                                                                       |
| a write                     | the call named an `expectedVersion` and the stored document is no longer that version                                                                                                  | `ConflictError` `CONFLICT`, nothing written: read again with `readExperiments` and decide                                                                                                                                              |
| a write                     | the change breaks a lifecycle rule or a field rule                                                                                                                                     | `ValidationError`: `EXPERIMENT_EXISTS`, `ANOTHER_EXPERIMENT_LIVE`, `INVALID_STATE`, `LIVE_CHANGE_REFUSED`, `EXPERIMENT_IS_LIVE`, `NOT_ARCHIVED`, `CONTINUE_FROM_MISMATCH`, `LOCALES_INCOMPLETE`, `INVALID_SPLIT_TABLE`, `INVALID_NAME` |
| a write                     | a payload fails the instance's shape or `validate` (a `getInstance` handle), or has a forbidden key or is not plain data                                                               | `ValidationError` `INVALID_PAYLOAD`                                                                                                                                                                                                    |
| a write                     | the document would pass `maxDocumentBytes`, or pass 500,000 payload values across locales, or the store answers `tooLarge`                                                             | `ValidationError` `DOCUMENT_TOO_LARGE`                                                                                                                                                                                                 |
| a write or a read           | the experiment, the `continueFrom` experiment or the instance's document is missing                                                                                                    | `NotFoundError` `NOT_FOUND`                                                                                                                                                                                                            |
| a write or a read           | the store fails, the adapter throws, or the stored document is invalid or of another format                                                                                            | `StorageError` `STORAGE_FAILED` (a throw is the `cause`)                                                                                                                                                                               |
| `getAllArchivedExperiments` | the same read failures as a write                                                                                                                                                      | a rejected promise with `STORAGE_FAILED` or `DOCUMENT_TOO_LARGE`                                                                                                                                                                       |
| `readExperiments`           | the same read failures as a write                                                                                                                                                      | a rejected promise with `STORAGE_FAILED` or `DOCUMENT_TOO_LARGE`                                                                                                                                                                       |
| `getVariation`              | a `force` that names no servable experiment or variation, or is not well formed                                                                                                        | `ValidationError` `FORCE_UNRESOLVED`                                                                                                                                                                                                   |
| `getVariation`              | a bad id, a bad locale, no live experiment                                                                                                                                             | nothing thrown: the default, and `INVALID_ID` for a bad id                                                                                                                                                                             |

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
  onError: ({ code, instance }) => alerts.send(code, instance ?? 'the store'),
})
const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })
chameleon.getAllInstances() // ['paywall'] once paywall.json exists
await chameleon.close()
```

A store outage of 12 minutes at the default interval: one `REFRESH_FAILED` at the first failed
refresh, one `CONFIG_STALE` (`ageMs` about 300,000) at the 10th, `CONFIG_RECOVERED` (`staleMs` about
720,000) at the first success, and every request served the whole time from the snapshot taken before.

## Choices where the specs are silent

- **Shape check**: defined above (required keys, extra keys allowed).
- **Jitter**: plus or minus 10 % of the interval, drawn fresh for each wait.
- **A streak counts refreshes, not wall time**: `CONFIG_STALE` fires on the 10th failed or refused
  refresh; the hourly repeat is measured from the last stale line.
- **A refused document counts as not successful** for staleness, but the refresh still calls
  `onRefresh` (the store was read cleanly) and applies the other documents.
- **A failed read applies the rest**: each document is replaced whole, the failing one keeps its last good copy, and the refresh counts as failed.
- **A pass has a deadline**: three intervals, never under 30 seconds, on the injected clock.
- **`failed` at startup** maps to `STORE_UNREACHABLE` (the startup codes have no `STORAGE_FAILED`).
- **`startup: 'serve-defaults'` absorbs every failure to read the store or a document**, refused documents included, one instance at a time; only invalid options still reject. A permission fault shows as `REFRESH_FAILED` with `error: 'accessDenied'`.
- **A name the listing skips is not an empty store**: if every document turns into a link, each instance drops to its default with `DOCUMENT_REFUSED`, which is loud already.
- **A listed document that is gone by the time it is read** is skipped.
- **INVALID_PAYLOAD is logged when a document is loaded or an instance registered**, not again at
  every refresh that finds it unchanged.
- **`getAllInstances` and `getActiveInstances` return names**, sorted; active means a live experiment
  in the stored document, servable or not.
- **`validate` differing between two `getInstance` calls** is not a mismatch: the first one stays.
- **After `close`**, `getInstance`, `getVariation` and the listings keep working on the last snapshot.
- **`getVariation` result**: a frozen object `{ data, variation, experiment }`, shared per arm and language until the next
  refresh. A forced view makes a new one, with `forced: true` (the key is absent otherwise); `data` is typed `DeepReadonly` of the default.
- **A request-path line is delivered in a microtask**, with the rate limit decided at once, so a muted line is dropped before the microtask is scheduled.
- **A force ignores the id**; a locale still applies to it.
- **What cannot be forced**: an experiment not on the instance (archived ones are not held), one that
  failed the instance check on this server, a missing variation, a malformed `force` (including `null`).
- **An ill-formed or non-string locale** means no locale and logs nothing.
- **`INVALID_ID` is checked when nothing is live too**, and carries only `idType` (no reason).
- **Language fallback** uses the first subtag only; it does not try intermediate subtags (`zh-Hant`
  for `zh-Hant-TW`).
- **The result, options and event types**: `Variation`, `GetVariationOptions` and `ExposureEvent` are
  exported by name from the main entry (`export type`). `DeepReadonly` is not; it is reachable through
  `Variation`.
- **The exposure event is not frozen**: it is a fresh object per call, and a sink may add to it.
- **`unitId` is normalized once more in `serveAssigned`** (only when `onExposure` is set), because the
  assignment does not hand back the id it used.
- **A thenable's own returned promise is handled too**, so a hostile `then` cannot raise an unhandled
  rejection.
- **`ON_EXPOSURE_FAILED` fields**: `errorName` (the type name when the thrown value is not an object
  with a string `name`) and `errorCode` (only a string `code`, cut at 64 characters).

- **Management results**: an `Experiment` carries no seed; its `splits` are percentages (the stored
  bucket counts divided by 100); `swapExperiment` resolves to `{ from, to }`; `deleteExperiment`
  resolves to the experiment as it was; an update that changes nothing resolves to the current state
  and writes nothing.
- **An invalid or other-format stored document on a management read** is `STORAGE_FAILED` with a message that
  says why, because the error table has no code for it after startup; nothing is written over it.
- **A document too large to read** is `DOCUMENT_TOO_LARGE` on a management read, as on a write. On
  a read the message says only to raise `maxDocumentBytes`: every call reads first, so deleting
  archived experiments cannot help; on a write that would grow the document past the limit it also
  offers deleting archived experiments. When the store itself refuses a write for its size, though
  the document is within `maxDocumentBytes` (the library never sends more), the message says the
  store's own limit (or a proxy's) is lower and offers deleting archived experiments or raising the
  store's limit; raising `maxDocumentBytes` cannot help there.
- **An adapter that answers `unchanged` to a read that sent no version** breaks the adapter rules; the
  static `manage` rejects with `STORE_UNREACHABLE` and a later call with `STORAGE_FAILED`, never
  treating it as an empty document.
- **`CONDITIONAL_WRITES_UNSUPPORTED` is raised before any read**, on every write, so nothing is read
  from or written to an adapter that cannot compare-and-set.
- **The static `manage` opens with the startup codes**, since it is that handle's startup; the call
  errors after it are the management ones.
- **`logger` on the static `manage`** is accepted and unused: management raises typed errors and logs
  nothing. `maxDocumentBytes` is accepted as in `create`.
- **No deadline on a management call**: unlike a refresh pass, a call waits for the adapter; a store
  that never answers leaves the promise pending. A timer would break "starts no timer".
- **A refresh in flight while a write lands** never replaces the written entry (see "What can still
  be stale in memory"); a write made by another process stays unseen until the next refresh.
- **Installing a landed write in memory never rejects the call**: a failure there is caught and the
  next refresh installs the document. No log code exists for it.
- **A label cannot be removed**, only replaced (an empty string is allowed): `updateExperiment` with no
  `label` leaves it as it is.
- **Payloads are checked only where the instance has a rule**: on a `getInstance` handle, for the arms a
  call writes (an update checks the arms it names, so a label change never fails on an old payload);
  never on a `manage` handle.
- **`expectedVersion` is one more condition on the same write, not a second mechanism.** The version a
  call names replaces the one it just read as the write's `ifMatch` (`null` is a write with no
  `ifMatch`: create only if missing), so the store alone decides whether the document is still that
  version, and a stale version is refused by the same compare-and-set that refuses any lost race.
  Two cases never reach the write and are decided by comparing the version read with the one named:
  a change that would write nothing, and a change the newer document refuses (a `ValidationError` or
  `NotFoundError` about a document the caller never saw). Both report `CONFLICT`, so a stale version
  always answers the same way. The call does not skip the doomed write when it knows the version is
  stale; the store's refusal costs one request and keeps one source of truth.
- **`readExperiments` is one read.** It returns the document's version and every experiment in every
  state from the same read (so the version belongs to exactly the experiments returned), and like a
  write it reads the store, never the in-memory copy. A missing document reads as `{ version: null,
experiments: [] }`.
- **No retry on `CONFLICT`**: the call rejects and the caller decides, because another writer's
  change may have altered the document so that the change no longer makes sense; the library never
  re-applies a change it did not read the document for.

## Alerts

Management logs nothing and calls no hook: a management call raises a typed error to its caller, so
what to watch lives in the calling code (a script, the CLI, an admin job). Watch `CONFLICT` (another
writer is changing the same instance, so reading again and retrying is the usual answer) and
`STORAGE_FAILED` (the store could not be read or written, or holds an invalid or newer document).

Alert at least on `DOCUMENT_REFUSED`, `STORE_EMPTY` and `CONFIG_STALE`; `INSTANCE_REMOVED` says a deployed instance lost its document; `REFRESH_FAILED` is the early warning and
`INVALID_PAYLOAD` says an experiment is dark on every server. A team can also alert when `onRefresh`
goes quiet.
