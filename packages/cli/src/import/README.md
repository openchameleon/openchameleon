# import

The code behind `openchameleon import`: it reads an `aws-chameleon` bucket, converts its experiments, builds the
new documents with the library and, when asked, writes them. The command itself is `src/commands/import.ts`; this
folder is everything it uses.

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
   │  <folder>/index.json (+ archive.json) ─► readOldInstance ─► OldInstance { experiments, unreadable, template facts }
   ▼
 for each instance, in folder order:
   uniqueKey(folder) ─► new instance name
   convertInstance ─► ConvertedExperiment[]   (names, arms, splits, overlays, planHistory)
   no default in --defaults? ──► skipped, NO_DEFAULT (the experiments are listed with their intended names)
   buildAndWrite:
     readExisting(target, name) ─► the document the target holds, if any
     buildDocument ──► the library on a throwaway store ──► bytes   (see "How a document is built")
     --apply? ─► target.write(key, bytes, existing version | create-only) ─► conflict: build again (3 times)
   ▼
 Report ─► reportText / --json ;  --map ─► mapJson + mapCsv (never overwrites)
```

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
A first split of `0` made the old bucketing fall back to an equal split (its test is on the truthiness of
`splits[0]`), and so did a split list that did not match the arm count. Moving an experiment never preserves who
was in which arm: the old assignment used an instance seed, the new one a random seed per experiment.

## The files

| File              | Does                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source.ts`       | `OldSource` (`list`, `read`, no write), `sourceOfDirectory` (a local copy), the size limit (32 MiB per old file) and `OldFileTooLarge`                                    |
| `s3-source.ts`    | `sourceOfBucket`: the same over `s3Reader` from `@openchameleon/s3`, with its failure kinds mapped to `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE` and `STORAGE_FAILED`     |
| `read-old.ts`     | `readOldStore`: finds the `<folder>/index.json` files, reads and parses them and `archive.json`, and notes what could not be read                                         |
| `old-format.ts`   | `readOldInstance`: the parsed old files as `OldInstance`, defensively (every field checked, a record that is not the old format becomes `unreadable` with a fixed reason) |
| `keys.ts`         | `toKey` and `uniqueKey`: the one key rule                                                                                                                                 |
| `translations.ts` | `parsePath` and `pathsToOverlay`: an old path map to an overlay                                                                                                           |
| `history-plan.ts` | `planHistory`: the entries and times an imported experiment's history gets, and what was not carried                                                                      |
| `convert.ts`      | `convertInstance`: names, arms, splits, overlays and history for every experiment of an instance                                                                          |
| `build.ts`        | `buildDocument`: the library on a throwaway store, the old times put in, the bytes opened again with the library                                                          |
| `report.ts`       | the report types, `reportText`, `mapJson`, `mapCsv`                                                                                                                       |

## Key rules and conversion rules

- **Key rule (`toKey`).** `normalize('NFKD')`, drop combining marks, lower-case, replace each run of anything outside
  `a-z 0-9 _ -` with `-`, drop leading characters that are not a letter or digit, cut at 64, drop trailing hyphens;
  nothing left is `x`. The result is always checked with the library's own `isValidName`.
- **Collisions (`uniqueKey`).** The first name to ask keeps the plain key; later ones get `-2`, `-3`... (the plain key
  is cut to leave room, so a key never passes 64 characters). Instances ask in folder order, experiments in the order of
  their old `name-id` strings, arms in their old order, so one bucket always gives one answer.
- **Splits.** Kept when they are whole numbers, one per arm, summing to 100, and the first is not `0`; otherwise the
  equal split (`floor(100 / n)` each, the extra points to the first arms) with a warning. Splits that are whole
  numbers summing to 100 but with a percentage below 0 or above 100 (such as `[150, -50]`, which the old library
  accepted and served by its running total) get the equal split too, and the warning says how the old library
  actually served them (simulated with its own bucketing arithmetic).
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
  events sorted by time (ties in the order they were added), each checked against the lifecycle's state table and
  dropped with a note when it does not fit; a span left open on an experiment that is not live (or not archived) is
  dropped; an experiment still live ends with a `deactivate` at the import time, made by the import; one filed in
  `archive.json` ends archived. A change dated after the import time is not carried (it would put a deactivate before
  an activate), and a creation time after it is replaced by the import time. A draft that was archived and
  unarchived arrives stopped, which the lifecycle makes of an unarchived experiment, and says so. Times the format cannot hold (not a finite number, before 1970, after year 9999) are
  not carried.

## How a document is built

```text
 existing bytes (from the target)?  ──► OpenChameleon.manage(...) on a scratch copy: invalid = the instance is skipped;
                                        its experiment names are the ones that may not be used again
 fresh scratch store ──► OpenChameleon.create({ storage }) ──► getInstance(name, { default })
   for each converted experiment (in order):
     name taken?                      ──► outcome 'exists'
     createExperiment(...)            ──► the library checks names, splits, locales, size, and every payload
                                          (overlays merged) against the default; a refusal = outcome 'skipped' + its code
     activate / deactivate / archive / unarchive per the plan   (the library refuses nothing it should not)
 read the scratch document ──► replace each history entry's `at` with the planned time (entry for entry; a mismatch
                               of count or kind is a defect and throws)
 existing? ──► append the new experiments after the existing ones
 OpenChameleon.manage(...) on the finished bytes ──► must open, and each new experiment must read back in its
                                                      planned state with the planned creation time
```

The new experiments are built apart from the existing document so that a live experiment the target already has cannot
block the activations that make the imported history, and appended afterwards; the library then opens the whole
thing. No library API was added or changed for this.

## What it stores and where

Nothing on its own. It reads the old store (the `--from-*` flags), the `--defaults` file and the target's existing
documents, writes `<prefix><instance>.json` objects to the target only with `--apply`, and `<path>.json` and
`<path>.csv` to the local disk only with `--map`: both are created empty with the exclusive flag before anything is
read, so an existing file is never overwritten and a missing folder fails before any store call; a run that ends
without a report removes them again. The import never changes or deletes an object it reads from the old store: `OldSource` has no write, `s3Reader` sends
only list and get, and a test checks the calls the fake client saw. It writes only through the target store, which can
be the same bucket as the old one under another prefix: the keys it writes are `<prefix><instance>.json`, a shape the
old layout never used, and each is written create-only or against the version just read.

## A worked example

An old instance `paywall` holds `Paywall Test (2020)` (id 1587, live, arms `Control` 1588 and `Big Button` 1589, an `es`
translation of the control, `splits: [50, 50]`) and `--defaults` gives `paywall` a default.

```text
 key rule:   'Paywall Test (2020)' ─► 'paywall-test-2020'   label 'Paywall Test (2020)'   arms 'control', 'big-button'
 overlays:   control.locales.es = { headline: { title: ... }, cta: [ ... ] }   big-button.locales.es = {}
 history:    create@old createdAt, activate@old activatedAt, deactivate@import time (by the import)   ─► state stopped
 map row:    "experiment","paywall","1587","Paywall Test (2020)","","","Paywall Test (2020)-1587","paywall","paywall-test-2020","","ready"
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
| per item (report only)                                                                               | `NO_DEFAULT`, `INVALID_PAYLOAD`, `INDEX_UNREADABLE`, `EXPERIMENT_UNREADABLE`, `EXPERIMENT_EXISTS`, the library's `INVALID_DOCUMENT`, `DOCUMENT_TOO_LARGE`, `INVALID_SPLIT_TABLE`... | 0 (dry run)        |
| a store problem reading the target, or a defect, partway through                                     | the report with that instance `failed` and the rest `notAttempted`; the map is still written                                                                                        | 4 (1 for a defect) |
| a defect (the history the library wrote is not the planned one, the finished bytes do not read back) | `UNEXPECTED`                                                                                                                                                                        | 1                  |

## Alerts

None. The command runs when a person or a job runs it. A script should treat exit 2 as retry and exit 1 after
`--apply` as "read the report".

## Tests

`tests/import/*.test.ts` (one file per piece: the key rule, the translations, the history plan, the two sources) and
`tests/commands/import.test.ts` (the command through the mocked S3 client with fixtures written in the 2.0.4 format:
the command line, a dry run, every conversion, `--apply`, the source never written, a local copy, the map, text made
safe). `packages/s3/tests/s3-reader.test.ts` covers the reader.
