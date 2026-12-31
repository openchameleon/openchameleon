# core

The pure heart of the library: no I/O, no clock, no randomness and no cloud SDK. Anything that
touches the outside world is injected, so everything here is deterministic and testable alone. Two gates
enforce it. `lint:arch` (rule `core-imports-only-core`) fails the build if a file here imports anything outside
`src/core/`: a Node builtin (with or without `node:`), an npm package such as a cloud SDK (type-only imports
included, installed or not), an unresolvable module, or another folder. `lint` (ESLint) fails the build if a file
here uses a global that reads time, makes randomness or does I/O without an import: `Date` (any value use, so
`Date()`, `new Date()` and `Date.now` called, aliased or passed), `Math.random` (any member use), `process`,
`crypto`, `performance`, `console`, `AbortSignal`, `fetch`, `setTimeout`, `setInterval`, `setImmediate`,
`queueMicrotask`, `globalThis` and `global`. `Intl` stays allowed. Not caught: computed access
(`Math['random']`), destructured or aliased globals beyond those listed, environment globals not listed
(`import.meta`, `navigator`, `self`, `window`, `WebSocket`, `Buffer`, `TextEncoder`, `structuredClone`), `new Intl.DateTimeFormat().format()`
with no argument (it reads the clock), a dynamic `import()` or `require` of a non-literal, and
`/// <reference types>`; deliberate evasion is out of scope.

Status: built; living.

## Table of contents

- [What it holds today](#what-it-holds-today)
- [Conformance vectors](#conformance-vectors)
- [Split tables](#split-tables)
- [The hash and the seed](#the-hash-and-the-seed)
- [From an id to an arm](#from-an-id-to-an-arm)
- [The document](#the-document)
- [The lifecycle](#the-lifecycle)
- [Errors](#errors)
- [Payload shape and locale overlays](#payload-shape-and-locale-overlays)

## What it holds today

```
src/core/
├── types.ts    shared types: VariationKey, SplitRange, SplitTable
├── splits.ts   N_BUCKETS, percentagesToCounts, countsToPercentages, assertValidCounts, countsToRanges
├── hash.ts     murmur3_32 over bytes, murmur3_32Ascii over an ASCII string
├── bucket.ts   normalizeId, bucketFor, placeId: from an id and a seed to a bucket
├── exposure-key.ts  exposureKeyPrefix, exposureKey: the text that is the same for every repeat
├── names.ts    the name grammar, the label, note and locale-tag checks
├── json.ts     freezeJson and stringifyJson: iterative checked copy and compact writer for JSON
├── document.ts document format 2: parseDocument, serializeDocument, the document types
├── history.ts  the history entries, the transition table, replayHistory, replayDocument
├── lifecycle.ts the changes: createExperiment, activateExperiment, updateExperiment, ...
├── shape.ts    matchesShape: does a payload have the shape of the instance's default
├── overlay.ts  mergeOverlay: a locale overlay merged over an arm's base payload
└── errors.ts   ChameleonError, its subclasses and the table of stable codes
```

## Conformance vectors

`tests/conformance/` holds the published expected assignments (`assignment-vectors.json`), the
generator that writes it, and a TypeScript runner for JavaScript implementations (other languages follow the steps in the
file's README and may read `reference.py`, a standalone Python implementation that checks the file on
every `pnpm check`). This code passes every case and refuses every invalid id; the file's own README says how to run it in another language and how to
regenerate it (`pnpm run vectors:write`).

## Split tables

A caller states a split as whole-number percentages, control first. The library stores and scans
bucket counts, so no percentage is ever rounded.

```
 percentages (control first)      [50, 50]            [0, 100]           [33, 33, 34]
        │  percentagesToCounts    each x 100
        ▼
 counts, sum = 10,000             [5000, 5000]        [0, 10000]         [3300, 3300, 3400]
        │  countsToRanges         running total
        ▼
 half-open [start, end)           [0,5000) [5000,10000)
                                                      [0,0) [0,10000)    [0,3300) [3300,6600) [6600,10000)
        │  the request path       first range containing the bucket
        ▼
 the arm for that bucket
```

- `[50, 50]` gives exactly 5,000 buckets to each arm: bucket 4999 is control, bucket 5000 is the
  treatment.
- `[0, 100]` gives the control an empty range, so every bucket goes to the second arm. A 0% arm is
  valid, and a table that gives one arm everything is valid.
- `[33, 33, 34]` gives 3,300 / 3,300 / 3,400 buckets.

`assertValidCounts` checks counts that were stored: one non-negative safe integer per arm, at least
two arms, summing to exactly 10,000. In this version the ranges cover every bucket, so every id is
assigned.

### What is refused

Each of these throws `InvalidSplitTableError` (code `INVALID_SPLIT_TABLE`) with a message naming the
rule, never a replacement table:

| Input                                      | Refused because                        |
| ------------------------------------------ | -------------------------------------- |
| fewer than two arms                        | a split needs at least two arms        |
| `50.5`, `NaN`, `Infinity`, a non-number    | percentages are whole numbers          |
| a negative, such as `[150, -50]`           | an arm cannot have a negative share    |
| a value above 100                          | an arm cannot exceed 100%              |
| percentages not summing to 100             | the table must account for all traffic |
| counts not summing to 10,000 (stored form) | the ranges must cover every bucket     |
| one count per variation missing            | counts and variations must line up     |

An invalid table is never replaced with an equal split or anything else.

## The hash and the seed

An id becomes a bucket in four steps. Nothing is random and nothing is read from the outside, so the
same seed and id give the same bucket in every process, on every machine, forever.

```
 id (string or number)                      seed (0 to 4,294,967,295)
        │                                          │
        ▼  normalizeId                             │
 the exact string to hash,                         │
 or a refusal (nothing is thrown)                  │
        │                                          │
        └──────────────┬───────────────────────────┘
                       ▼  murmur3_32(UTF-8 bytes of the id, seed)
                digest, an unsigned 32-bit integer
                       │
                       ▼  floor(digest × 10,000 / 2^32)
                bucket in [0, 10000)
```

`placeId(seed, id)` runs those steps once and gives the hashed string with its bucket; the request path
uses it. An ASCII string (or a safe integer's digits) of 1 to 256 characters
passes the id rule by itself and its character codes are its UTF-8 bytes, so it takes one pass that
encodes and allocates nothing for the hash:

```
 id ── ASCII, 1 to 256 units? ── yes ─► murmur3_32Ascii(text, seed) ─► scale
        │ no, or another character met part way (-1)
        ▼
        normalizeId ─► TextEncoder ─► murmur3_32(bytes, seed) ─► scale        the definition of the rule
```

Property tests hold the two paths equal for ASCII, mixed and non-ASCII ids of 1 to 300 units.

Worked example (derived: computed by this code). Seed 2903771455:

| id          | digest (unsigned)         | bucket |
| ----------- | ------------------------- | ------ |
| `"user-42"` | 2128225779 (`0x7eda25f3`) | 4955   |
| `123`       | 2046922256 (`0x7a018e10`) | 4765   |

A digest of 2^31 or more is read as unsigned, never as a negative number. The number `123` and the
string `"123"` are the same id and land in the same bucket. The product `digest × 10,000` is below
2^46, so double precision holds it exactly and the result is that of `(digest × 10000) >> 32` in
64-bit integers.

### What counts as an id

`normalizeId` returns `{ ok: true, id }` or `{ ok: false, reason }`. It never throws: a bad id on
the request path is refused quietly and the caller decides what to serve and log.

- A string is used exactly as given: no trimming, no case folding, no Unicode normalization.
  `"Ab"` and `"ab"` are different ids, as are a letter with a combining accent and the same letter
  precomposed.
- A safe integer (`Number.isSafeInteger`) becomes its decimal digits: `123` is `"123"`, `-7` is `"-7"`, and `-0` is `"0"` (it shares `0`'s bucket).
- Any other number (`1.5`, `NaN`, `Infinity`, an integer past 2^53) is refused (`UNSAFE_NUMBER`), and
  so is any other type, such as `null`, a boolean, a bigint or an object (`NOT_A_STRING_OR_NUMBER`).
- An empty string is refused (`EMPTY`).
- A string with a lone UTF-16 surrogate is refused (`NOT_WELL_FORMED`): it has no UTF-8 form, so two
  implementations could not agree on its bytes. A correctly paired surrogate, such as an emoji, is
  fine.
- An id longer than 256 UTF-8 bytes (not characters) is refused (`TOO_LONG`). A string of more than
  256 UTF-16 units is over that in bytes, so it is refused without being scanned, as `TOO_LONG` even
  if it also holds a lone surrogate.

### The seed

`bucketFor` requires the seed to be a whole number from 0 to 4,294,967,295 (`-0` is not one) and
throws a `RangeError` otherwise; `isSeed` is that check, shared with the document reader. The library
draws seeds and checks them when it reads a document, so a bad one reaching the hash is a bug in the
library, not something a caller handles.

A seed must be random and is never counted or derived from another: some pairs of seeds one bit apart
give assignments that are measurably linked on short ids (3 of the 32 pairs around one seed, in a
ten-by-ten table of buckets over a million ids; none of 32 random pairs), so a sequence of seeds could
tie experiments together. The [assignment specification](../../../../guide/assignment.md#the-seed)
has the measurement.

### Checked against

`murmur3_32` is checked against the reference test vectors published by independent MurmurHash3
ports (empty input, every tail length from 1 to 3 bytes, multi-byte UTF-8, seeds other than 0) and
against SMHasher's verification value for the x86 32-bit function, `0xB0F57EE3`.

## From an id to an arm

The request path (`../runtime/serve.ts`) places the id with `placeId`, then takes the first arm whose
range, built from the stored counts with `countsToRanges`, holds the bucket. A bad id is refused and
nothing is bucketed. Stored counts cover every bucket, so every usable id gets an arm. `ALGORITHM_VERSION`, in `bucket.ts`, is
2: a stored document that names another is refused when it is read.

Worked example (derived: computed by this code). Seed 2903771455, counts `[5000, 5000]` (control,
then `treatment`): `user-42` has bucket 4955, so it is in `control`.

### Uniformity and independence

Both are checked with a Pearson chi-square test at significance 0.001 over 100,000 fixed ids, so a
result never varies between runs. The checks, their inputs and the measured statistics are in the
[conformance vectors' README](../../tests/conformance/README.md#the-uniformity-tolerance).

An experiment that reused another's seed would put every id in the same arm of both (statistic
100,000), which is why each experiment draws its own.

## The document

`document.ts` reads and writes one instance's stored document (format 2). It is pure: bytes in,
a frozen document or a problem out, and the other way round. Reading and writing the store, and the
`configVersion` hash, live outside the core (see `../storage/README.md`).

```
 stored bytes (untrusted)
   │ parseDocument(bytes, { maxDocumentBytes })
   ▼
 1. length > maxDocumentBytes ───────────────────► { ok: false, problem: size }   nothing decoded
 2. UTF-8 decode, fatal on a bad byte ───────────► problem: encoding
 3. JSON.parse ──────────────────────────────────► problem: json
 4. another formatVersion ───────────────────────► problem: formatVersion
 5. freezeJson: explicit-stack copy into frozen, prototype-less objects
      forbidden key (__proto__, constructor, prototype) at any depth ─► problem: forbiddenKey
 6. validate every field of format 2, then replay the histories (below) ──► problem: <the rule>, path
   ▼
 { ok: true, document }   deep-frozen; unknown fields dropped

 StoredDocument
   │ serializeDocument(document, { maxDocumentBytes })
   ▼
 validate with the same rules (a refusal throws ValidationError)
   │ fields in the format's order, compact, optional fields omitted, payloads as given
   ▼ UTF-8 bytes > maxDocumentBytes ─────────────► ValidationError DOCUMENT_TOO_LARGE
 bytes
```

Reading never throws for bad bytes: it returns `{ ok: false, problem }`. A `problem` is
`{ rule, path, message }`; `path` is made of array indexes and the document's own field names
(`experiments[2].splits`) and neither it nor `message` ever holds text from the document, so a
problem can be logged without leaking a payload, a name or a key. The runtime maps a problem to
`StartupError('INVALID_DOCUMENT')` at startup (or `UNKNOWN_FORMAT_VERSION` for rule `formatVersion`)
and to a refresh log line after that.

### The rules this layer checks, and what the caller sees

| Rule (`problem.rule`) | Refused when                                                                                                                                                                                                                                                                                                                                                         | On write                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `size`                | the bytes exceed `maxDocumentBytes` (default 1,048,576); checked first                                                                                                                                                                                                                                                                                               | `DOCUMENT_TOO_LARGE`      |
| `encoding`            | the bytes are not valid UTF-8                                                                                                                                                                                                                                                                                                                                        | not reachable             |
| `json`                | the text is not JSON (a byte order mark and trailing text included), or a value is not plain JSON data                                                                                                                                                                                                                                                               | `INVALID_PAYLOAD`         |
| `forbiddenKey`        | `__proto__`, `constructor` or `prototype` is a key anywhere: documents, payloads, overlays, unknown fields, JSON-escaped spellings included                                                                                                                                                                                                                          | `INVALID_PAYLOAD`         |
| `formatVersion`       | `formatVersion` is not 2: newer, or written by an earlier release                                                                                                                                                                                                                                                                                                    | not reachable             |
| `structure`           | an object, array or required field has the wrong type or is missing; `formatVersion` is not a positive integer                                                                                                                                                                                                                                                       | `RangeError`              |
| `name`                | an experiment name, a variation name (control included) or `continueFrom` does not match `^[a-z0-9][a-z0-9_-]{0,63}$`                                                                                                                                                                                                                                                | `INVALID_NAME`            |
| `label`               | a label has a control character (U+0000 to U+001F, U+007F, U+0080 to U+009F); the empty label is allowed                                                                                                                                                                                                                                                             | `INVALID_NAME`            |
| `notes`               | not an object of at most 20 entries, each a key that follows the name rule and a value of 1 to 1,000 characters (a string's length) with no control character other than a line feed or carriage return; an empty object is accepted and dropped; the keys `constructor`, `prototype` and `__proto__` are refused before this, by `forbiddenKey` (`INVALID_PAYLOAD`) | `INVALID_NAME`            |
| `unit`, `operator`    | not a non-empty string without control characters                                                                                                                                                                                                                                                                                                                    | `INVALID_NAME`            |
| `locale`              | a locale tag has more than 35 characters or is not well-formed (with `_` read as `-`, `Intl.getCanonicalLocales` throws or does not return exactly one tag), or two tags of one arm are the same tag canonically (`es-mx`, `es_MX` and `es-MX`)                                                                                                                      | `INVALID_NAME`            |
| `duplicateExperiment` | two experiments share a name                                                                                                                                                                                                                                                                                                                                         | `EXPERIMENT_EXISTS`       |
| `duplicateArm`        | two arms of one experiment share a name (control included)                                                                                                                                                                                                                                                                                                           | `INVALID_NAME`            |
| `seed`                | not a whole number from 0 to 4,294,967,295; nothing is coerced or wrapped                                                                                                                                                                                                                                                                                            | `RangeError`              |
| `algorithmVersion`    | not 2                                                                                                                                                                                                                                                                                                                                                                | `RangeError`              |
| `mergedSize`          | more than `maxLocaleValues` (500,000 by default) payload values across the locales (below)                                                                                                                                                                                                                                                                           | `DOCUMENT_TOO_LARGE`      |
| `splits`              | not an array of one non-negative integer per arm (control first) summing to exactly 10,000, using `assertValidCounts`                                                                                                                                                                                                                                                | `INVALID_SPLIT_TABLE`     |
| `history`             | an entry is not an object; `change` is not one of the nine kinds; `at` is not `YYYY-MM-DDTHH:mm:ss.sssZ` naming a real time; `revision` is not a positive safe integer; `with` is missing or invalid on a `swap`, or present on any other change; or the history does not replay (see [The lifecycle](#the-lifecycle))                                               | `RangeError`              |
| `liveExperiments`     | more than one experiment is live after replaying every history                                                                                                                                                                                                                                                                                                       | `ANOTHER_EXPERIMENT_LIVE` |
| `liveLocales`         | an experiment that is live has arms that do not cover the same locales (compared by canonical tag)                                                                                                                                                                                                                                                                   | `LOCALES_INCOMPLETE`      |

A `notes` field of another shape, which no release has written, is refused.

A caller's mistake on write throws a `ValidationError` with the code above, and the message names the
rule, never the value. The rules shown as `RangeError` can only be broken by a defect in the
library's own code, so they are not one of the 22 error codes (the same choice as a bad seed reaching
the hash). Locale tags are stored and written exactly as given; only the comparison canonicalizes.

**The merged size.** A server merges every locale overlay over its arm's payload, checks it and keeps
the result, so payload values times locales is what its load time and memory grow with, and this limit
bounds both. For every experiment that is not archived, each arm's payload values are multiplied by the number of
its overlays that have at least one key, and the products are summed; over
`maxLocaleValues` (500,000 by default) the document is refused, on read and on write. Every change
`lifecycle.ts` makes takes the limit, so a write is held to the same one as a read. A payload value
is a member of an object or an element of an array, at any depth. The values inside the overlays are
not counted: each is in the document once, so `maxDocumentBytes` bounds them. An overlay of `{}` is
not counted either, because nothing is copied for it. Example: two arms of 1,000 keys with 250
locales each is exactly 500,000; one more locale is refused. A stored document over the limit is
refused like any other bad document, so management calls cannot change it either: raise
`maxLocaleValues` on every server and tool, edit the file, or restore an earlier version of it.

No limit is set on experiments, variations, keys or depth as such. Depth is safe
because `freezeJson` and `stringifyJson` walk with an explicit stack; a payload nested 100,000 levels
is read and written in the tests.

### Worked example (derived: computed by this code)

```
 compact line (the format's example) ──parseDocument──► { ok: true, document }
 document ──serializeDocument──► the same bytes, byte for byte

 {"formatVersion":2,"experiments":[{"name":"Bad/Name",...}]}
   ──parseDocument──► { ok: false, problem: { rule: 'name', path: 'experiments[0].name',
                        message: 'an experiment name breaks the name grammar' } }
```

### Stable bytes, and what a rewrite drops

The writer's output is canonical: reading it and writing it again gives identical bytes. Text that
another writer produced is read, but is written back in canonical form (an escaped `\u00e9` becomes
`é`, `1.0` becomes `1`, key order inside the format's own objects becomes the format's order;
payload and overlay key order is kept, as JavaScript enumerates it, integer-like keys first). Fields
a reader does not know are ignored on read and so are **not written back**: rewriting a
document with a newer library's extra fields loses them.

### Names, labels and locale tags

`names.ts` exports the checks the rest of the library reuses: `isValidName` and `assertValidName`
(throws `INVALID_NAME` without the value), `isTextWithoutControls`, `isNonEmptyText` and
`isNoteText` (with `MAX_NOTES`, 20, and `MAX_NOTE_LENGTH`, 1,000), `canonicalLocale`, which reads an underscore as a hyphen, so `en_US` is the tag `en-US`. Instance names are not in the document; adapters use `isValidName` for them.

## The lifecycle

`history.ts` and `lifecycle.ts` are pure, like the rest of the core: no I/O and no clock. Every
change takes its time (`at`, an ISO 8601 UTC string with milliseconds) and an optional `operator`
from the caller, and the seed of a new experiment is drawn by the caller. A change returns a new
frozen document; the one it was given is never modified. `viewOf` gives the derived view of one
stored experiment, `replayHistory` and `replayDocument` the same from a bare history.

```
 history entries (stored)                         the derived view (never stored)
 create · activate · deactivate · swap ·   ──►    state · revision · createdAt · updatedAt ·
 update · label · notes · archive ·        replay activatedAt · deactivatedAt · archivedAt
 unarchive

 changes (lifecycle.ts)                           one table, read by both
 createExperiment ... deleteExperiment  ──► TRANSITIONS[state][change] ◄── replayHistory
                      │ applyChange: next state, or throws the refusal's code
                      ▼
          the new document is checked with the rules of a read (assertValidDocument)
```

### The states

```
 createExperiment ──► draft ──activate──► live ──deactivate──► stopped
                        │                  ▲                     │  │
                        │                  └──── activate ───────┘  │
                        └── archive ──► archived ◄── archive ───────┘
                                          │ unarchive ──► stopped
                                          │ delete ──► gone
 swap: the live one goes to stopped, a draft or stopped one goes to live (`swapExperiment`). update, label and notes never change the state.
```

### The transition table

One cell for each (state, change): the next state, or the code the refusal carries. This is
`TRANSITIONS`; replay and every change function read it, and a test walks all 36 pairs.

| from \ change | activate        | deactivate      | swap            | update          | label    | notes    | archive              | unarchive       | delete         |
| ------------- | --------------- | --------------- | --------------- | --------------- | -------- | -------- | -------------------- | --------------- | -------------- |
| `draft`       | live            | `INVALID_STATE` | live            | draft           | draft    | draft    | archived             | `INVALID_STATE` | `NOT_ARCHIVED` |
| `live`        | `INVALID_STATE` | stopped         | stopped         | live            | live     | live     | `EXPERIMENT_IS_LIVE` | `INVALID_STATE` | `NOT_ARCHIVED` |
| `stopped`     | live            | `INVALID_STATE` | live            | stopped         | stopped  | stopped  | archived             | `INVALID_STATE` | `NOT_ARCHIVED` |
| `archived`    | `INVALID_STATE` | `INVALID_STATE` | `INVALID_STATE` | `INVALID_STATE` | archived | archived | `INVALID_STATE`      | stopped         | gone           |

The table does not know the document, so three more refusals are checked by the callers: a name that
is not in the document (`NOT_FOUND`, a `NotFoundError`), another experiment already live when one
is activated (`ANOTHER_EXPERIMENT_LIVE`), and arms that do not cover the same locales
(`LOCALES_INCOMPLETE`).

### What each change does

| Function                                     | From                                                     | Result                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createExperiment(doc, input, meta)`         | no experiment of that name, in any state                 | a draft at revision 1 with one `create` entry, unit `user` unless given, splits from whole-number percentages; with `continueFrom`, the earlier experiment's seed and counts (see below)                                                                                                                                                      |
| `activateExperiment(doc, name, meta)`        | draft, stopped                                           | live, when no other experiment is live and the arms cover the same locales                                                                                                                                                                                                                                                                    |
| `swapExperiment(doc, from, to, meta)`        | `from` live, `to` draft or stopped                       | one new document: `from` stopped and `to` live, each with a `swap` entry naming the other (same time, same operator), no revision change                                                                                                                                                                                                      |
| `deactivateExperiment`                       | live                                                     | stopped                                                                                                                                                                                                                                                                                                                                       |
| `archiveExperiment`                          | draft, stopped                                           | archived                                                                                                                                                                                                                                                                                                                                      |
| `unarchiveExperiment`                        | archived                                                 | stopped                                                                                                                                                                                                                                                                                                                                       |
| `deleteExperiment(doc, name)`                | archived                                                 | the experiment and its history are removed; the name can be used again                                                                                                                                                                                                                                                                        |
| `updateExperiment(doc, name, changes, meta)` | draft, live, stopped (a label or notes alone: any state) | payloads and overlays (`control`, `variations` matched by name): an `update` entry, revision plus one; a label change: a `label` entry, same revision; a notes change (all notes replaced, `{}` removes them): a `notes` entry, same revision, in that order when several change; no change of value: the same document back, nothing written |

What a revision may change, by state:

| State, and how it was made          | Payloads and overlays | Split table | Arm set and arm names | Label | Notes |
| ----------------------------------- | --------------------- | ----------- | --------------------- | ----- | ----- |
| draft never live, no `continueFrom` | yes                   | yes         | yes                   | yes   | yes   |
| draft made with `continueFrom`      | yes                   | refused     | refused               | yes   | yes   |
| live or stopped                     | yes                   | refused     | refused               | yes   | yes   |
| archived                            | refused               | refused     | refused               | yes   | yes   |

Refused means `LIVE_CHANGE_REFUSED` for a live or stopped experiment and for a draft made with
`continueFrom`, and `INVALID_STATE` for an archived one. On a draft that has never been live, giving
`splits` makes `variations` the whole new list of variations; without `splits`, `variations` are
matched by name and a name the experiment does not have is refused (`INVALID_SPLIT_TABLE`, the new arm
has no share). A split table the same as the stored one is not a change.

### How a history replays

The first entry is a `create` at revision 1. Every other entry must be allowed by the table from the
state so far and carry the revision that follows: an
`update` adds one, no other entry changes the revision (so a `label` or `notes` entry that does is a problem).
`replayDocument` replays each experiment on its own and refuses a `swap` that names its own
experiment. It does not check a swap against the other experiment: a swap writes an entry to both in
one document, but the partner may since have been deleted or its name reused, so a read never asks
the entries to pair up. A swap entry replays from its own side through the table, and the usual
document rules (one live experiment, locales) still run after replay.

Entries replay in the order they are stored. Their times are kept as each writer gave them, so two
operators whose clocks differ by a few seconds never have a change refused for its time; the derived
`updatedAt` is the last entry's time.

| Time        | State after | Revision | Entry        |
| ----------- | ----------- | -------- | ------------ |
| 03-01 10:00 | draft       | 1        | `create`     |
| 03-02 09:00 | live        | 1        | `activate`   |
| 03-03 09:00 | live        | 2        | `update`     |
| 03-04 09:00 | live        | 2        | `label`      |
| 03-04 10:00 | live        | 2        | `notes`      |
| 03-05 09:00 | stopped     | 2        | `deactivate` |

That history replays to state stopped, revision 2, `createdAt` 03-01, `updatedAt` 03-05,
`activatedAt` 03-02, `deactivatedAt` 03-05 and `archivedAt` null (derived: the same history is a test).
`archivedAt` is set only while archived. A swap counts as `deactivatedAt` for the experiment it stops
and as `activatedAt` for the one it starts.

A problem from a history that does not replay is `{ rule: 'history', path, message }` with a path
such as `experiments[1].history[3].revision`, and the message names the rule, never a value.

### What a caller sees

| Refusal                                                                    | Raised as                                                         |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| a name that is not in the document                                         | `NotFoundError`, `NOT_FOUND`                                      |
| create with a name in use                                                  | `ValidationError`, `EXPERIMENT_EXISTS`                            |
| a change the table refuses                                                 | `ValidationError`, the table's code                               |
| activate while another experiment is live                                  | `ValidationError`, `ANOTHER_EXPERIMENT_LIVE`                      |
| arms not covering the same locales (create, update, activate)              | `ValidationError`, `LOCALES_INCOMPLETE`                           |
| a split table, an arm or a control name change that moves users            | `ValidationError`, `LIVE_CHANGE_REFUSED`                          |
| continue with another unit, other arm names or order, or with splits given | `ValidationError`, `CONTINUE_FROM_MISMATCH`                       |
| continue from, or swap with, a name not in the document                    | `NotFoundError`, `NOT_FOUND`                                      |
| swap when the first is not live, or the second is archived or the same one | `ValidationError`, `INVALID_STATE`                                |
| swap to an experiment whose arms do not cover the same locales             | `ValidationError`, `LOCALES_INCOMPLETE`                           |
| a bad split table, name, label, operator or payload                        | `ValidationError`, the document rule's code (see the table above) |
| a malformed time or seed, or a seed given with `continueFrom`              | `RangeError`: a defect in the caller of the library, with no code |

`createExperiment` does not check a payload against the instance's default shape; that is the
caller's check where the default is known. A missing seed, when nothing is continued, is a
`RangeError` like any malformed seed.

### Continuing from an earlier experiment

`createExperiment(doc, { ...input, continueFrom: 'paywall-2025' }, meta)` takes no seed and no
splits: the new draft copies the named experiment's seed and stored counts and records
`continueFrom`. The counts are copied as stored, so a split that whole percentages cannot express
(5001 and 4999) carries over unchanged. The earlier experiment is one in the same document, in any
state (archived too). The unit (`user` when none is given) and the arm names (control first, in
order) must match exactly; payloads may differ. A unit that differs is refused because the carried
split would bucket a different kind of id; the message names both units. A stored document is not
re-checked on read.

```
 paywall-2025  seed 2903771455  [5000, 5000]     'alice' hashes to bucket 2634: control
 paywall-2026  seed 2903771455  [5000, 5000]     both copied, so bucket 2634 and control again
                                                 (derived)
 (a fresh seed, say 17, would put 'alice' in bucket 8092: the slideshow)
```

Another unit, other arm names or order, or splits given at all, are refused with
`CONTINUE_FROM_MISMATCH`; a seed passed together with `continueFrom` is a `RangeError`; an earlier
experiment that is not in the document is `NOT_FOUND`.

### Swapping one experiment for another

`swapExperiment(doc, from, to, meta)` returns one new document in which `from` (live) is stopped and
`to` (draft or stopped) is live. Both record a `swap` entry that names the other, with the same time
and operator; no revision changes. `to` must pass every check an activation makes except "another
experiment is live", so its arms must cover the same locales.

```
 two changes:   [A live]  ──deactivate──►  [nothing live: users get the default]  ──activate──►  [B live]
 one swap:      [A live]  ───────────────────────── swapExperiment ───────────────────────────►  [B live]
                            there is no document between the two
```

Both sides use the transition table, so a replay of the new histories agrees with the change. Refusals: either name not in
the document is `NOT_FOUND`; `from` not live, or `to` archived or the same experiment, is
`INVALID_STATE`; `to`'s arms not covering the same locales is `LOCALES_INCOMPLETE`. A write that
loses a race (`CONFLICT`) belongs to the write path, not to this function.

A name that took part in a swap may be deleted and created again: the old entries are not read against the new experiment.

## Errors

Every error extends `ChameleonError`, which carries a stable `code`. The class says what kind of
failure it is; the code says exactly which one.

```
Error
└── ChameleonError                       code: ErrorCode
    ├── StartupError                     STORE_UNREACHABLE, STORE_ACCESS_DENIED,
    │                                    UNKNOWN_FORMAT_VERSION, INVALID_DOCUMENT, NOT_READY, CLOSED
    ├── ValidationError                  INVALID_NAME, INVALID_PAYLOAD, DOCUMENT_TOO_LARGE,
    │   │                                INVALID_SPLIT_TABLE, DEFAULT_MISMATCH, FORCE_UNRESOLVED,
    │   │                                EXPERIMENT_EXISTS, ANOTHER_EXPERIMENT_LIVE, INVALID_STATE,
    │   │                                LIVE_CHANGE_REFUSED, EXPERIMENT_IS_LIVE, NOT_ARCHIVED,
    │   │                                CONTINUE_FROM_MISMATCH, LOCALES_INCOMPLETE
    │   └── InvalidSplitTableError       always INVALID_SPLIT_TABLE; a bad split
    ├── ConflictError                    CONFLICT
    ├── NotFoundError                    NOT_FOUND
    └── StorageError                     STORAGE_FAILED, CONDITIONAL_WRITES_UNSUPPORTED
```

`ERROR_CODES` in `errors.ts` is the single source of the table; the code types are derived from it.
Each class's constructor accepts only its own codes, checked by the compiler (`InvalidSplitTableError` takes no code: it is always `INVALID_SPLIT_TABLE`). The second argument
takes an optional `cause`, kept on the error as `error.cause`.

The table lists every code. The core raises the validation and lookup codes; the others (the startup codes, `CONFLICT`,
`STORAGE_FAILED`, `CONDITIONAL_WRITES_UNSUPPORTED`, `DEFAULT_MISMATCH` and `FORCE_UNRESOLVED`) are raised by the
[runtime](../runtime/README.md) and the storage adapters.

### Catching an error

Catch by class for the kind of failure, then branch on `code` for the exact one. Branch on `code`
rather than `instanceof` when two copies of the package may be loaded, since a class from one copy
does not match the other's.

```ts
import { ChameleonError, file, OpenChameleon, ValidationError } from 'openchameleon'

const admin = await OpenChameleon.manage('paywall', { storage: file({ dir: './experiments' }) })

try {
  const control = { name: 'control', data: { layout: 'classic' } }
  const slideshow = { name: 'slideshow', data: { layout: 'slideshow' } }
  await admin.createExperiment({ name: 'paywall-2026' }, control, [slideshow], [60, 60])
} catch (error) {
  if (error instanceof ValidationError) {
    // refused input: show it to the person who made the change
    console.warn(error.code, error.message) // INVALID_SPLIT_TABLE
  } else if (error instanceof ChameleonError && error.code === 'STORE_UNREACHABLE') {
    // retry later
  } else {
    throw error
  }
}
```

### Messages never carry ids or payloads

An error message is written to logs and terminals, so it never includes a user's id, a payload or a
key. It names the rule that was broken and, where useful, configuration the operator wrote
themselves (an experiment name, a variation name, a bound), never data about an end user.

## Payload shape and locale overlays

- `matchesShape(default, payload)`: same JSON kinds all the way down; an object has every key the
  default has, each value in the default's shape, and may have more keys, so a payload can gain a field
  before the code that reads it ships (a default `{}` accepts any object); `null` matches only `null`;
  every element of an array has the shape of the default array's first element (an empty default array
  accepts any array); numbers, strings and booleans match on kind alone. The runtime applies it when an
  instance has no `validate`.
- `mergeOverlay(base, overlay)`: objects merge key by key into new frozen objects with no prototype;
  arrays and plain values in the overlay replace the base's whole; only own keys are copied. Both walk
  with an explicit stack, so no depth overflows them.
