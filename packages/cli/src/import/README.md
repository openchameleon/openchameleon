# import

The code behind `openchameleon import`: it reads an `aws-chameleon` bucket, converts its experiments, builds the
new documents with the library and, when asked, writes them. The command itself is `src/commands/import.ts`; this
folder is everything it uses. Its one promise: **no user changes arm**, or nothing is written.

Status: built; living. It is a one-time command that reads the old layout so a team does not retype its experiments.
The library itself never reads old data, and nothing here is reachable from it.

## Table of contents

- [How the pieces connect](#how-the-pieces-connect)
- [The old layout, as read from the published 2.0.4 code](#the-old-layout-as-read-from-the-published-204-code)
- [The files](#the-files)
- [Key rules and conversion rules](#key-rules-and-conversion-rules)
- [How a document is built](#how-a-document-is-built)
- [What it stores and where](#what-it-stores-and-where)
- [A worked example](#a-worked-example)
- [Errors a user can see](#errors-a-user-can-see)
- [Alerts](#alerts)
- [Tests](#tests)

## How the pieces connect

```text
 flags ─► checkFlags ─► --defaults file (readJson)
   │
   ├─ --from-bucket ─► sourceOfBucket ─► @openchameleon/s3 s3Reader (ListObjectsV2 + GetObject only) ─┐
   └─ --from-dir ───► sourceOfDirectory (regular files only, never a symlink) ───────────────────────┤  OldSource
                                                                                                      │  { list, read }  no write
 readOldStore(source) ◄───────────────────────────────────────────────────────────────────────────────┘
   │  <folder>/index.json (+ archive.json) ─► readOldInstance ─► OldInstance { seed, experiments, unreadable }
   ▼
 PLAN, for every instance, before any write (--skip leaves one out):
   convertInstance ─► names, arms, overlays, planHistory, oldCounts + the instance seed
   buildDocument ───► the library on a throwaway store; seed, counts and times put in; opened again
   checkPayloads ───► (live) every arm, base and stored locales: old served payload = new?
   ─► blockers: a live experiment that cannot be carried
 CHECK (--check-ids): checkIds ─► old arithmetic (old-assign) against the real getVariation, id by id
   │
 --apply, no blocker, check passed?
   ├─ no  ─► nothing written
   └─ yes ─► target.write(key, bytes, version | create-only) per instance ─► conflict: plan again (3 times)
             then, with --check-ids, check again against the stored documents
   ▼
 Report ─► reportText / --json ;  --map ─► mapJson + mapCsv (never overwrites)
```

## How the old library assigned

Read in the extracted `aws-chameleon@2.0.4` source, and compared by running its own bucketing function:

```text
 position = floor(murmur3_x86_32(UTF-8 id, hashSeed) / 2^32 * 10000)
 table used when splits[0] is truthy and there is one entry per arm, else an equal split
 the first arm (control first) whose running bound is >= position        (inclusive)
```

No stored `hashSeed` means 1 (the function's default). An id that is not a string hashes as the empty string, so
every number got one arm. A locale was served from `translatedVariationsMap[arm][locale]`, matched as exact text; a
falsy payload was served as nothing, so the app used its default.

## The old layout, as read from the published 2.0.4 code

Verified in the extracted `aws-chameleon@2.0.4` source (public npm code, read only, never run):

```text
 <bucket>/index.json                                  the bucket's own index: { activeInstances: [...] }   not read
 <bucket>/<instance>/index.json                       main index of one instance (read)
 <bucket>/<instance>/archive.json                     { instanceName, experiments: { 'name-id': record } } (read when present)
 <bucket>/<instance>/<name>-<id>/<variation>-<id>.json   one payload per arm; repeats the index                not read

 index.json = { instanceName, activeExperiment: 'name-id' | null, template, hashSeed, skipTemplateValidation,
                experiments: { 'name-id': record } }
 record     = { name, id, control: { name, id, data, url }, variations: [ ... ], splits: [percentages],
                variationsMap, translationsMap, translatedVariationsMap,
                createdAt, activatedAt, archivedAt          milliseconds since the epoch, or null
                activatedDeactivatedAtMap: { startMs: endMs | null },  archivedUnarchivedAtMap: { startMs: endMs | null } }
 translationsMap = { 'armName-armId': { default: { path: text }, <locale>: { path: text | [text] } } }
```

An experiment is live when the index's `activeExperiment` names it, archived when it is filed in `archive.json`, and
otherwise a draft (never activated) or stopped. `getVariation` served from the index, never from the variation files.

## The files

| File              | Does                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `source.ts`       | `OldSource` (`list`, `read`, no write), `sourceOfDirectory` (a local copy), the size limit (32 MiB per old file)   |
| `s3-source.ts`    | `sourceOfBucket`: the same over `s3Reader` from `@openchameleon/s3`, failures mapped to the CLI's store codes      |
| `read-old.ts`     | `readOldStore`: finds the `<folder>/index.json` files, reads them and `archive.json`, notes what could not be read |
| `old-format.ts`   | `readOldInstance`: the old files as `OldInstance` (seed, served translations, records), every field checked        |
| `keys.ts`         | `toKey` and `uniqueKey`: the one key rule                                                                          |
| `translations.ts` | `parsePath` and `pathsToOverlay`: an old path map to an overlay                                                    |
| `history-plan.ts` | `planHistory`: the entries and times of an imported experiment's history, and what was not carried                 |
| `counts.ts`       | `oldCounts`: the bucket counts that hold the old bounds, or why none are certain to; `shares`                      |
| `convert.ts`      | `convertInstance`: names, arms, seed, counts, overlays and history for every experiment of an instance             |
| `equal-splits.ts` | the placeholder percentages `createExperiment` is given before the old counts replace them                         |
| `build.ts`        | `buildDocument`: the library on a throwaway store, the old values put in, the bytes opened again with the library  |
| `old-assign.ts`   | the old library's assignment, with its own MurmurHash3: the checking side shares no code with the new library      |
| `verify.ts`       | `checkPayloads` and `checkIds`: old against the real `getVariation`, on a copy of the document                     |
| `silent.ts`       | a logger that says nothing, for libraries opened on throwaway copies                                               |
| `report.ts`       | the report types, `reportText`, `mapJson`, `mapCsv`                                                                |

## Key rules and conversion rules

- **Key rule (`toKey`).** `normalize('NFKD')`, drop combining marks, lower-case, replace each run of anything outside
  `a-z 0-9 _ -` with `-`, drop leading characters that are not a letter or digit, cut at 64, drop trailing hyphens;
  nothing left is `x`. The result is always checked with the library's own `isValidName`.
- **Collisions (`uniqueKey`).** The first name to ask keeps the plain key; later ones get `-2`, `-3`... (the plain key
  is cut to leave room, so a key never passes 64 characters). Instances ask in folder order, experiments in the order of
  their old `name-id` strings, arms in their old order, so one bucket always gives one answer.
- **Seed.** The instance's `hashSeed`, copied to every experiment; 1 when absent; refused when it is not a whole
  number from 0 to 4,294,967,295. It is read, never recomputed from the name.
- **Counts.** `oldCounts` follows the old floating-point running bound: an arm's run ends at
  `min(9999, floor(bound)) + 1`, never before the previous end, and its count is the difference.

```text
 [50,50]    bounds 5000, 10000     ends 5001, 10000         counts 5001/4999
 [33,33,34] bounds 3300, 6600, ... ends 3301, 6601, 10000   counts 3301/3300/3399
 [50,40]    bounds 5000, 9000      ends 5001, 9001          999 positions had no arm: refused
```

- **Overlays.** Objects down to the first array stay objects, the first array is taken whole from a clone of the payload
  with the translations applied. A path is walked through own properties only, never `__proto__`, `constructor` or
  `prototype`. A path that does not resolve, a value that is not text or an array of text, and a tag that is not a
  well-formed locale are counted and left out. Missing locales are filled with `{}` so the arms cover the same set.
  Tags are stored canonical (`en-us` becomes `en-US`; two tags for one locale keep the first). **Serving is not identical
  to the old library's:** it matched the requested locale string to a stored tag exactly (`es-MX` with only `es` stored
  got the base payload); the new library compares canonical tags and falls back from a region to its language
  (`es-MX` gets the `es` overlay). The library is not changed for this; `convertInstance` adds a note per instance
  listing the tags that are not canonical or have no region.
- **History.** `create` at `createdAt`; per live span `activate`/`deactivate`; per archived span `archive`/`unarchive`;
  events sorted by time (ties in the order added), each checked against the lifecycle's state table and dropped with a
  note when it does not fit; a span left open on an experiment that is not live (or not archived) is dropped. The one
  the index names live ends **live**: when its times do not say so, an `activate` at `activatedAt`, or at the import
  time, is added. One that was not live never ends live. One filed in `archive.json` ends archived. A change dated after
  the import is not carried. A draft that was archived and unarchived arrives stopped, which the lifecycle makes of an
  unarchived experiment, and says so. Times the format cannot hold (not a finite number, before 1970, after year 9999)
  are not carried.
- **Nothing by halves.** A blocker is a live experiment that cannot be carried: seed, table, unreadable record or index,
  no default, a refusal by the library, a payload that would differ, a different experiment under its name, or another
  live experiment in the target instance. With one, nothing is written. A stopped, draft or archived experiment that
  cannot be carried is reported and left out.
- **Safe to run again.** An experiment the target holds exactly as planned (times that are the import's own aside) is
  `alreadyImported`.

## How a document is built

```text
 existing bytes (from the target)?  ──► OpenChameleon.manage(...) on a scratch copy: invalid = the instance is skipped
 fresh scratch store ──► OpenChameleon.create({ storage }) ──► getInstance(name, { default })
   createExperiment(...) for each, the live one first   ──► names, locales, size, payloads against the default
   activate / deactivate / archive / unarchive, the live one last
 read the scratch document ──► put in: seed, counts, each history entry's `at`
 per experiment: absent from the target ─► append ; identical ─► alreadyImported ; different ─► exists
 OpenChameleon.manage(...) on the finished bytes ──► must open, and each new experiment must read back as planned
```

The library's public calls cannot say a seed, counts or a past time, so they are put into the document and the
library opens the finished bytes, applying every rule again. No way to choose a seed was added to the library.

## What it stores and where

Nothing on its own. It reads the old store, the `--defaults` file, the `--check-ids` file (streamed; no id is kept or
printed) and the target's documents, writes `<prefix><instance>.json` to the target only with `--apply`, and
`<path>.json` and `<path>.csv` to the local disk only with `--map`: both are created empty with the exclusive flag
before anything is read, so an existing file is never overwritten, and a run that ends without a report removes them.
The old store is never changed: `OldSource` has no write and a test checks the calls the client saw.

## A worked example

An old instance `paywall` holds `Paywall Test (2020)` (id 1587, live, arms `Control` 1588 and `Big Button` 1589, an `es`
translation of the control, `splits: [50, 50]`, `hashSeed: 17`) and `--defaults` gives `paywall` a default.

```text
 key rule:   'Paywall Test (2020)' ─► 'paywall-test-2020'   label 'Paywall Test (2020)'   arms 'control', 'big-button'
 seed:       17          counts 5001/4999  (50.01/49.99 %)
 overlays:   control.locales.es = { headline: { title: ... }, cta: [ ... ] }   big-button.locales.es = {}
 history:    create@old createdAt, activate@old activatedAt                                        ─► state live
 check:      100000 ids, 0 in another arm, 0 payloads different; known: arm control es-<a region>
```

## Errors a user can see

| Where                                                                                                | What the user sees                                                                                                                                                                  | Exit               |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| both or neither of the source flags                                                                  | `USAGE`: give the old store with exactly one of --from-bucket or --from-dir                                                                                                         | 64                 |
| `--from-dir` with a bucket-only flag                                                                 | `USAGE`: --from-prefix, --from-region and --from-endpoint go with --from-bucket, not --from-dir                                                                                     | 64                 |
| `--from-endpoint` unusable                                                                           | `USAGE`, from the config module's endpoint rules (no value repeated)                                                                                                                | 64                 |
| a flag of `import` on another command                                                                | `USAGE`: --apply is only for import (and so on for each)                                                                                                                            | 64                 |
| `--map` file exists, or its folder is not there                                                      | `USAGE`: the map never overwrites (or: cannot create the map file), before anything is read                                                                                         | 64                 |
| `--defaults` unreadable                                                                              | `USAGE`: cannot read the file                                                                                                                                                       | 64                 |
| `--defaults` not JSON / not an object                                                                | `INVALID_FILE`                                                                                                                                                                      | 1                  |
| the old store refuses, cannot be reached or listed                                                   | `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE` or `STORAGE_FAILED`, the message saying "old store"                                                                                      | 4                  |
| the target cannot be read                                                                            | the same codes, for the target                                                                                                                                                      | 4                  |
| the target refuses a write                                                                           | the report with `failed` and `notAttempted`; `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE`, `STORAGE_FAILED` (4), `DOCUMENT_TOO_LARGE` (1)                                             | 4 or 1             |
| a write that keeps losing to another writer                                                          | the report with `CONFLICT`                                                                                                                                                          | 2                  |
| anything skipped, refused or failed under `--apply`                                                  | the report's statuses; the run itself completed                                                                                                                                     | 1                  |
| a live experiment that cannot be carried (dry run or not)                                            | the report's `blockers`, each with what to do; nothing written                                                                                                                      | 1                  |
| `--check-ids` differs or holds no id                                                                 | the report's `check`; nothing written by that run                                                                                                                                   | 1                  |
| `--check-ids` file not there                                                                         | `USAGE`, before anything is read                                                                                                                                                    | 64                 |
| per item (report only)                                                                               | `NO_DEFAULT`, `INVALID_PAYLOAD`, `INDEX_UNREADABLE`, `EXPERIMENT_UNREADABLE`, `EXPERIMENT_EXISTS`, the library's `INVALID_DOCUMENT`, `DOCUMENT_TOO_LARGE`, `INVALID_SPLIT_TABLE`... | 0 or 1             |
| a store problem reading the target, or a defect, partway through                                     | the report with that instance `failed` and the rest `notAttempted`; the map is still written                                                                                        | 4 (1 for a defect) |
| a defect (the history the library wrote is not the planned one, the finished bytes do not read back) | `UNEXPECTED`                                                                                                                                                                        | 1                  |

## Alerts

None. The command runs when a person or a job runs it. A script should treat exit 2 as retry and exit 1 after
`--apply` as "read the report".

## Tests

`tests/import/*.test.ts` (one file per piece; `counts.test.ts` compares the counts with an independent copy of the old
loop for every 2- and 3-arm table and equal splits of 2 to 100 arms), `tests/commands/import.test.ts` (the command
through the mocked S3 client with fixtures written in the 2.0.4 format) and `tests/commands/import-keeps-users.test.ts`
(old-format stores imported, then thousands of ids compared between the old arithmetic and the real `getVariation`,
with a control that must find differences; blockers; `--skip`; reruns; `--check-ids`).
`packages/s3/tests/s3-reader.test.ts` covers the reader.
