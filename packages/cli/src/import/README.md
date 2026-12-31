# import

The code behind `openchameleon import`: it reads an `aws-chameleon` bucket, converts its experiments, builds the
new documents with the library and, when asked, writes them. The command itself is `src/commands/import.ts`, which reads
the flags and files and puts the report together; this folder is everything it uses. Its one promise: **no user changes
arm**, or nothing is written. And a rerun **never changes, stops or overwrites** anything in the target.

Status: built; living. It is a one-time command that reads the old layout so a team does not retype its experiments.
The library itself never reads old data, and nothing here is reachable from it.

## Table of contents

- [How the pieces connect](#how-the-pieces-connect)
- [How the old library assigned](#how-the-old-library-assigned)
- [The old layout, as read from the published 2.0.4 code](#the-old-layout-as-read-from-the-published-204-code)
- [The files](#the-files)
- [The proof](#the-proof)
- [Every blocker](#every-blocker)
- [Key rules and conversion rules](#key-rules-and-conversion-rules)
- [How a document is built](#how-a-document-is-built)
- [What it stores and where](#what-it-stores-and-where)
- [A worked example](#a-worked-example)
- [Errors a user can see](#errors-a-user-can-see)
- [Alerts](#alerts)
- [Tests](#tests)

## How the pieces connect

```text
 flags ─► checkFlags ─► reserveMap (--map; with --only, the map there) ─► --defaults file (readJson)
   │
   ├─ --from-bucket ─► sourceOfBucket ─► @openchameleon/s3 s3Reader (ListObjectsV2 + GetObject only) ─┐
   └─ --from-dir ───► sourceOfDirectory (regular files only, never a symlink) ───────────────────────┤  OldSource
                                                                                                      │  { list, read }  no write
 readOldStore(source) ◄───────────────────────────────────────────────────────────────────────────────┘
   │  every name from the listing; with --only, files of the instances asked for (and named by --skip)
   │  <folder>/index.json (+ archive.json) ─► readOldInstance ─► OldInstance { seed, experiments, unreadable }
   ▼
 readOldLive(source) ─► the old side of the proof, read apart from the converter
 planRun: every instance, before any write (--skip leaves out an instance or one record):
   convertInstance ─► names, arms, overlays, planHistory, oldCounts + the instance seed
   buildDocument ───► the library on a throwaway store; seed, counts and times put in; opened again
   prove ───────────► (live) seed, 10,000 positions, every arm's base and old locales: old = new?
   ─► blockers: a live experiment that cannot be carried, a live one in the target that the old store does not serve,
      or an instance whose live experiment the conversion and the proof did not read the same
   ─► each blocker's `do:` line, once every instance is planned (what a --skip takes with it)
 CHECK (--check-ids): checkIds ─► old arithmetic (old-assign) against the real getVariation, id by id
   │
 writeAll: --apply, no blocker, check passed?
   ├─ no  ─► nothing written
   └─ yes ─► target.write(key, bytes, version | create-only) per instance ─► conflict: plan again (3 tries in all)
             then, with --check-ids, check again against the stored documents
   ▼
 --map ─► writeMap (temporary name, then its own; --only merges first) ─► exitCodeOf + summaryOf ─► Report ─► reportText / --json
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
 <bucket>/index.json                                  the bucket's own index: { activeInstances: [...] }   required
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

| File                   | Does                                                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source.ts`            | `OldSource` (`list`, `read`, no write; `links` for a folder), `sourceOfDirectory` (a local copy; no key leaves the folder), the size limit (32 MiB per old file) |
| `s3-source.ts`         | `sourceOfBucket`: the same over `s3Reader` from `@openchameleon/s3`, failures mapped to the CLI's store codes                                                    |
| `old-json.ts`          | one old file as parsed JSON or why not (also when nested over 100 levels); the root index's `activeInstances`; `isTree`                                          |
| `read-old.ts`          | `readOldStore`: every instance, every one that should be there and is not, and what a folder copy holds that is not read                                         |
| `only.ts`              | `--only`: which instances are asked for and which are read, the part of the old store the run is about, and the flags that name instances                        |
| `wording.ts`           | the advice that differs with `--only`, so that none of it leaves the prefix                                                                                      |
| `old-format.ts`        | `readOldInstance`: the old files as `OldInstance` (seed, served translations, records), every field checked                                                      |
| `keys.ts`              | `toKey`, `uniqueKey`, `uniqueKeys` and `sharedKeys`: the one key rule                                                                                            |
| `locale-tag.ts`        | a tag in the form the library matches on (`_` read as `-`), none over 35 characters                                                                              |
| `translations.ts`      | `overlayFor`: the smallest overlay that gives a served payload again                                                                                             |
| `history-plan.ts`      | `planHistory`: the entries and times of an imported experiment's history, and what was not carried                                                               |
| `counts.ts`            | `oldCounts`: the bucket counts that hold the old bounds, or why none are certain to; `shares`                                                                    |
| `convert.ts`           | `convertInstance`: names, arms, seed, counts, overlays and history for every experiment of an instance                                                           |
| `build.ts`             | `buildDocument`: the library on a throwaway store, the old values put in, the bytes opened again                                                                 |
| `../shape-mismatch.ts` | the first place a payload leaves the default's shape, in words with no value (shared with `--default`)                                                           |
| `skips.ts`             | what a `--skip` value names (`skipsOf`), when a record is left out (`isLeft`, `servedLeft`), and `skipOffer`, the only place a `--skip` is offered               |
| `plan.ts`              | `plan`: one instance worked out (document, blockers, what to prove); reads the target, writes nothing                                                            |
| `plan-run.ts`          | `planRun`: every instance planned before the first write, and every old live experiment accounted for                                                            |
| `target.ts`            | `readExisting`: the document the target already has                                                                                                              |
| `write.ts`             | `writeAll`: the writes, with a compare-and-set and up to three tries; store failures and their exit codes                                                        |
| `outcome.ts`           | `exitCodeOf`: the one exit rule, for a dry run and `--apply`                                                                                                     |
| `advice.ts`            | the `do:` text of each reason                                                                                                                                    |
| `old-live.ts`          | the proof's old side: what each instance served, from the old JSON alone                                                                                         |
| `old-assign.ts`        | the old library's assignment, with its own MurmurHash3: the checking side shares no code with the new library                                                    |
| `verify.ts`            | `prove` (every run) and `checkIds` (`--check-ids`): old against the real `getVariation`, on a copy                                                               |
| `silent.ts`            | a logger that says nothing, for libraries opened on throwaway copies                                                                                             |
| `report.ts`            | the report types, `summaryOf` and `reportText`                                                                                                                   |
| `map.ts`               | `reserveMap` and `writeMap`: the two map files, `.json` and `.csv`                                                                                               |
| `map-model.ts`         | what the map holds, made from a report or read back from its JSON, and how one run's entries are added to it                                                     |

## The proof

```text
 old store JSON ──► readOldLive: seed, arms in order, table, served translations ─┐
                                                                                  ├─► prove ─► same? ─► may write
 finished document bytes ──► opened with the library (getVariation, force) ───────┘
   1. old seed >>> 0 = the document's seed
   2. one id for each of the 10,000 positions: old arithmetic arm = getVariation arm
   3. every arm, base and every old locale tag: served payload deep-equal to the old one
```

Both libraries hash an id and scale it to 10,000 positions the same way, so 1 and 2 give the same arm for every text id
of 1 to 256 bytes. Each old live experiment, counted from the old store, is proven, left out with `--skip`, or blocked, and the
summary's three counts add up to their number. The one difference accepted in 3 is a tag that is the same locale as one the arm was translated for
(`en-US` beside `en-us`): it now gets that translation.

## Every blocker

Nothing is written while there is one. What a rerun finds in the target is one of them: it never stops or replaces
anything there. The report lists them under `NOTHING CAN BE WRITTEN until each of these is dealt with`, and counts on
a line of its own (`live only in the new store`) those about an experiment the new store has live
(`ANOTHER_EXPERIMENT_LIVE`). The way forward that always works: copy the old bucket to a folder (on a disk
that keeps upper and lower case), edit the copy, and import with `--from-dir`; the live store stays untouched. Any
instance, or one experiment of it, can be left out on purpose with `--skip`, and the summary names every live
experiment left out, whose users will get the default.

| Code                      | When it happens                                                                 | The operator sees                          | What to do                                                         |
| ------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| `INSTANCE_MISSING`        | listed as live in the root index, or files left, with no `index.json`           | the instance and the cases                 | skip it if unused or not an instance, else copy the bucket again   |
| `INDEX_UNREADABLE`        | `index.json` not UTF-8 JSON, not an instance, another's, too big or too deep    | the instance and which                     | repair or restore it in a copy                                     |
| `ARCHIVE_UNREADABLE`      | `archive.json` not UTF-8 JSON, without experiments, another's, too big or deep  | the file and why                           | repair it, or remove it from the copy to go on without it          |
| `EXPERIMENT_UNREADABLE`   | the live record lacks the old format's fields                                   | the `name-id`                              | repair the record in a copy                                        |
| `SEED_NOT_CARRIED`        | `hashSeed` is not a number                                                      | the experiment                             | stop it in the old library and start a new one                     |
| `SPLITS_NOT_CARRIED`      | the table does not sum to 100 or is not whole numbers                           | the experiment and why                     | the same                                                           |
| `NO_DEFAULT`              | `--defaults` has no entry                                                       | the instance                               | add it                                                             |
| `INVALID_PAYLOAD`         | a payload, or an overlay merged over it, is not the default's shape or refused  | arm, locale, first differing path, 2 kinds | change the default, or `validate` in code and `--custom-validate`  |
| `DOCUMENT_TOO_LARGE`      | an experiment does not fit one document; it blocks only when it is the live one | the experiment and the limit               | live: less payload or fewer locales in it; else make room          |
| `NO_ROOM`                 | it does not fit beside what the target's document already holds; blocks if live | the experiment                             | a new empty prefix                                                 |
| `LOCALES_COLLIDE`         | two tags of one arm are one locale and served different payloads                | both tags and the arm                      | keep one, or make them the same, in a copy                         |
| `PAYLOAD_DIFFERS`         | the new document would serve another payload                                    | arm and locale                             | change that payload or translation in a copy                       |
| `EXPERIMENT_EXISTS`       | the target holds a different experiment under the name                          | the experiment and the steps for its state | a new empty prefix, or replace it there                            |
| `NAME_SHARED`             | the same, under a name more than one old name can take; blocks if live          | the experiment                             | a new empty prefix                                                 |
| `OLD_STORE_CHANGED`       | the conversion and the proof did not read the same live experiment              | the instance                               | freeze edits and run again                                         |
| `ANOTHER_EXPERIMENT_LIVE` | the target has a live experiment and the old store serves none, or another      | both, by name                              | deactivate it in the new store, or a new empty prefix              |
| `ASSIGNMENT_DIFFERS`      | the seed, the arms or a position differs                                        | what differs                               | run again if the old store was edited; else report it, it is a bug |
| `LIVE_NOT_PROVEN`         | the old store served something the import did not prove                         | the instance                               | run again if the old store was edited; else report it              |
| a library code            | the library refuses the document in the target (`INVALID_DOCUMENT` and so on)   | the library's message                      | fix the target                                                     |

Not a blocker but left out (the rest is written, and the run exits 1 until `--skip <instance>/<name-id>` or a fix): an
experiment that is not live and cannot be carried, and a name-id filed in both files (`DUPLICATE_RECORD`). One that the
new store has live is not listed there: its blocker says what to do.

A warning with no effect on the exit code: an instance the root index lists as live whose own index names no live
experiment. The `SUMMARY` names it, since it arrives with nothing live.

**Shared names.** A rerun works the new names out again from what the old store holds then, so a name already used in
the target can pass to another old name (a colliding one added or removed). No line then says to deactivate or delete
what is there:

```text
 first run     'Shop'          ─► shop       (holds 'Shop')
 later run     'shop', 'Shop'  ─► shop, shop-2
               'shop' finds another experiment live in 'shop' ─► new empty prefix, or --skip
```

That is so for an instance whose new name is not its old name, or whose key another folder makes too, with or without a
suffix (`shop-2` beside `Shop`); and for an experiment name that two old experiments make, with or without a suffix,
that the live one may have been imported under, or whose holder in the target was created at another time than the old
record. One case is not noticed: an old experiment removed after the first import, whose name then passes to another one
with the same creation time. The line may say to replace what is there; a rerun carries what the old store still holds.

**The check after writing** can fail to run (the target stops answering). The report is then printed and the map
written all the same, without a `check`, with `checkFailed` saying why, and the run does not exit 0.

`--skip` of a name-id filed twice leaves out the `archive.json` record alone: the old library served the `index.json`
one, which is converted, proven and written. The exact name of an instance always means the instance. A value that
could be two experiments (`a/b/x-1`: `b/x-1` of `a`, or `x-1` of `a/b`) is a usage error that names both.

`skipOffer` is the only place a flag is offered, so that following a `do:` line never loses a live experiment it did
not name:

```text
 what the line is about                       flag offered
 a whole instance, nothing live       ─►  --skip 'p'
 a whole instance with a live one     ─►  --skip 'p' (this also leaves out the live 'Main-10': its users get the default)
    ... the target has its own live   ─►  ... (this also leaves out the live 'Main-10': 'mine' stays live in the new store)
    ... which cannot be read          ─►  ... (this also leaves out the live experiment, which cannot be read: ...)
 one record a value names alone       ─►  --skip 'p/Old-11'
 one record no value names alone      ─►  none: edit it in a copy (the index.json one of a pair; a value that is
                                          also an instance's name, or two experiments)
```

The text report prints an invisible or control character as `?`. A `do:` line whose `--skip` value was printed that way
says to take the value from `--json`, which holds it exactly.

With a folder copy, `readOldStore` also lists what is not read: a folder with `.json` files that neither index file
lists, and every symbolic link (never followed; a bucket has none). An instance whose files cannot be read is not
judged, since that already stops the run. Each is a warning and exit 1 until its path, or its instance, is skipped.

Errors, not blockers (exit 1, nothing written): no readable root `index.json`, or no instance ("the folder, bucket or
prefix is wrong, or the copy is incomplete"); a `--check-ids` file that is UTF-16 or holds NUL bytes.

What the import cannot see: an instance that was never live and is missing whole from a copy, a change made to the old
store after it was read, and an instance deleted from the old store after an import, which stays live in the new one.

## One instance at a time (`--only`)

The listing and the root index give the name of every old instance, so new names are made as in a full import while
only the asked instances' files are read. `skipsOf` still sees every name: a `--skip` of `<instance>/<name-id>` makes
that instance's files read so the value can be checked, then is ignored with a note when the instance is not asked for.
In an unreadable instance that is not asked for, such a value cannot be checked and is ignored.

The map gains the entries of each run (`addTo`), sorted as a full import lists them: folders that could not be read
first, then by old name, so moving every instance one at a time gives the same bytes as one full import. It is merged
per experiment: an imported row a run does not import is kept and named, so no entry vanishes without a word. The map
names both stores, each prefix with its closing slash and a folder without `./` or a closing slash, and one of another
source or target is refused. A run from a folder may add to a map made from a bucket, which keeps the bucket: an old
store is repaired in a copy. The map is read before anything else is, and again when it is written.

```text
 held map: old instance ─► new name it is in the new store under
                              │
 planRun ── same name, another old instance? / same instance, another name? ──► NAME_IN_MAP, nothing written
```

After an instance moved, it is managed in the new store and the old one is out of date for it. So with `--only` every
`do:` line starts by saying to do nothing if the application already serves the instance from the new store, no advice
leads to another prefix, and a delete of a document is offered only where nothing says it may be correct, with `show`, a
copy, and the warning that every experiment in it goes. All that differs is in `wording.ts`; a printed command carries
the store flags of the run. Without `--map`, a note says that nothing protects the names.

## Key rules and conversion rules

- **Key rule (`toKey`).** `normalize('NFKD')`, drop combining marks, lower-case, replace each run of anything outside
  `a-z 0-9 _ -` with `-`, drop leading characters that are not a letter or digit, cut at 64, drop trailing hyphens;
  nothing left is `x`. The result is always checked with the library's own `isValidName`.
- **Collisions (`uniqueKey`).** The first name to ask keeps the plain key; later ones get `-2`, `-3`... (the plain key
  is cut to leave room, so a key never passes 64 characters). Names that are valid keys already ask first (`uniqueKeys`),
  then the rest: instances in folder order, experiments in the order of their old `name-id` strings, arms in their old
  order, so one bucket always gives one answer. A folder that cannot be read holds its name too, so that repairing it
  changes no other name.
- **Seed.** The instance's `hashSeed`, copied to every experiment as `seed >>> 0`, the 32-bit value the old hash used
  for any number; 1 when absent; refused when it is not a number. It is read, never recomputed from the name.
- **Counts.** `oldCounts` follows the old floating-point running bound: an arm's run ends at
  `min(9999, floor(bound)) + 1`, never before the previous end, and its count is the difference.

```text
 [50,50]    bounds 5000, 10000     ends 5001, 10000         counts 5001/4999
 [33,33,34] bounds 3300, 6600, ... ends 3301, 6601, 10000   counts 3301/3300/3399
 [50,40]    bounds 5000, 9000      ends 5001, 9001          999 positions had no arm: refused
```

- **Overlays.** Taken from `translatedVariationsMap[arm][locale].data`, what the old library served: the smallest
  overlay that merged over the arm's payload gives it again (`overlayFor`). Left out and reported: a payload that lacks
  a key the base has, a tag that is not well-formed or is over 35 characters (the longest the library serves), and texts with no finished translation (never served). An arm with
  no translation for a locale another arm has gets an overlay that gives its own payload. Two tags that are one locale
  are merged when their payloads are equal and refused (`LOCALES_COLLIDE`) when not. **Serving differs** for requests the
  old library did not match exactly: `es-MX` with only `es` stored now gets `es`, `en_US` is `en-US`; `convertInstance`
  notes the tags concerned per instance. A request with `locale: undefined` or `null` got nothing from the old library
  and now gets the arm.
- **Limits.** An old file is at most 32 MiB and nested at most 100 levels. Before any overlay is filled in,
  `convertInstance` counts what an instance's experiments would come to, the live one first, leaving out what `--skip`
  names. An experiment that would take the count over 500,000 payload values across locales (the library's limit,
  counted as it counts: not the archived ones), or its overlays over 1 MiB, is refused alone and counts for nothing;
  its overlays are not built. One that is refused for its seed, table or locales is not counted at all; one whose payload the library then
  refuses is, so `--skip` of it can make room for another. Then each
  experiment has to fit the 1 MiB document, measured as it will be written, and both limits are counted with what the
  target's document already holds. Either way it is left out, or, when it is the live one, blocks the run. An
  experiment nobody is in never blocks the live one.
- **History.** `create` at `createdAt`; per live span `activate`/`deactivate`; per archived span `archive`/`unarchive`;
  events sorted by time (ties in the order added), each checked against the lifecycle's state table and dropped with a
  note when it does not fit; a span left open on an experiment that is not live (or not archived) is dropped. The one
  the index names live ends **live**: when its times do not say so, an `activate` at `activatedAt`, or at the import
  time, is added. One that was not live never ends live. One filed in `archive.json` ends archived. A change dated after
  the import is not carried. A draft that was archived and unarchived arrives stopped, which the lifecycle makes of an
  unarchived experiment, and says so. Times the format cannot hold (not a finite number, before 1970, after year 9999)
  are not carried.
- **Nothing by halves.** With a [blocker](#every-blocker), nothing is written. A stopped, draft or archived experiment
  that cannot be carried is reported and left out.
- **One exit rule** (`exitCodeOf`). 0 only when everything asked for is carried or already there; 1 for a blocker or a
  failed check, or for something left out without `--skip`; a dry run and `--apply` answer alike.
- **The check compares only what is proven.** A blocked or left-out live experiment is counted as not compared, never
  as a difference, and the check then does not say `passed`.
- **Safe to run again.** An experiment the target holds exactly as planned (times that are the import's own aside) is
  `alreadyImported`.

## How a document is built

```text
 existing bytes (from the target)?  ──► OpenChameleon.manage(...) on a scratch copy: invalid = the instance is skipped
 for each experiment, the live one first, on a scratch store of its own:
   OpenChameleon.create({ storage }) ──► getInstance(name, { default, validate? })
   createExperiment(...)             ──► names, locales, size, payloads against the default
   activate / deactivate / archive / unarchive
   put in: seed, counts, each history entry's `at`
   new to the target ─► add it while the document, with what the target holds, stays within both limits
 per experiment: absent from the target ─► append ; identical ─► alreadyImported ; different ─► exists
 OpenChameleon.manage(...) on the finished bytes ──► must open, and each new experiment must read back as planned
```

Each experiment is built alone so that the time grows with their number, not with its square.

`validate` is one that accepts anything, and only for an instance named with `--custom-validate`. The library's public
calls cannot say a seed, counts or a past time, so they are put into the document and the library opens the finished
bytes, applying every rule again. No way to choose a seed was added to the library.

## What it stores and where

Nothing on its own. It reads the old store, the `--defaults` file, the `--check-ids` file (streamed; no id is kept or
printed) and the target's documents, writes `<prefix><instance>.json` to the target only with `--apply`, and
`<path>.json` and `<path>.csv` to the local disk only with `--map`. Before anything is read it checks that neither file
exists (with `--only`, that what is there is a map this run may add to) and the folder can be written to; once every
instance has its outcome, and before the summary is made, each is written under a temporary name and then linked to its
own, so no half file is left and an existing one is never overwritten; a map added to is renamed over instead. The old
store is never changed: `OldSource` has no write and a test checks the calls the client saw.

## A worked example

An old instance `paywall` holds `Paywall Test (2020)` (id 1587, live, arms `Control` 1588 and `Big Button` 1589, an `es`
translation of the control, `splits: [50, 50]`, `hashSeed: 17`) and `--defaults` gives `paywall` a default.

```text
 key rule:   'Paywall Test (2020)' ─► 'paywall-test-2020'   label 'Paywall Test (2020)'   arms 'control', 'big-button'
 seed:       17          counts 5001/4999  (50.01/49.99 %)
 overlays:   control.locales.es = { headline: { title: ... }, cta: [ ... ] }   big-button.locales.es = {}
 history:    create@old createdAt, activate@old activatedAt                                        ─► state live
 proof:      1 live, 1 proven
 check:      100000 ids, 0 in another arm, 0 payloads different; known: arm control es-<a region>
```

## Errors a user can see

| Where                                                                                                | What the user sees                                                                                                                                                                                                                | Exit                                 |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| both or neither of the source flags                                                                  | `USAGE`: give the old store with exactly one of --from-bucket or --from-dir                                                                                                                                                       | 64                                   |
| `--from-dir` with a bucket-only flag                                                                 | `USAGE`: --from-prefix, --from-region and --from-endpoint go with --from-bucket, not --from-dir                                                                                                                                   | 64                                   |
| `--from-endpoint` unusable                                                                           | `USAGE`, from the config module's endpoint rules (no value repeated)                                                                                                                                                              | 64                                   |
| a flag of `import` on another command                                                                | `USAGE`: --apply is only for import (and so on for each)                                                                                                                                                                          | 64                                   |
| `--only`, `--skip` or `--custom-validate` names nothing in the old store                             | `USAGE`, quoting the value, before anything is planned or written                                                                                                                                                                 | 64                                   |
| `--skip` names two experiments                                                                       | `USAGE`, naming both                                                                                                                                                                                                              | 64                                   |
| a folder copy holds an unlisted experiment folder or a symbolic link                                 | a `WARNING` in `SUMMARY` with a `do:` line; the rest is written                                                                                                                                                                   | 1                                    |
| `--map` file exists, or its folder is not there or cannot be written                                 | `USAGE`: the map never overwrites (or: cannot create the map file), before anything is read                                                                                                                                       | 64                                   |
| with `--only`, what is at the map path is not a map of this old store                                | `USAGE`: cannot add to the map file, with why (not a map, another old store, another target, not the CSV of a map, not a file, a folder that cannot be written to)                                                                | 64                                   |
| with `--only --map`, the map says the new name is another old instance's, or this one's is another   | a blocker `NAME_IN_MAP`; nothing written                                                                                                                                                                                          | 1                                    |
| the map cannot be written completely after the import                                                | `the map may be partly written: run the same command again`, as a warning and a `SUMMARY` line                                                                                                                                    | 1, or the run's own if not 0         |
| `--defaults` unreadable                                                                              | `USAGE`: cannot read the file                                                                                                                                                                                                     | 64                                   |
| `--defaults` not JSON / not an object                                                                | `INVALID_FILE`                                                                                                                                                                                                                    | 1                                    |
| the old store refuses, cannot be reached or listed                                                   | `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE` or `STORAGE_FAILED`, the message saying "old store"                                                                                                                                    | 4                                    |
| the target cannot be read                                                                            | the same codes, for the target                                                                                                                                                                                                    | 4                                    |
| the target refuses a write                                                                           | the report with `failed` and `notAttempted`; `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE`, `STORAGE_FAILED` (4), `DOCUMENT_TOO_LARGE` (1)                                                                                           | 4 or 1                               |
| the `--check-ids` check after the writes cannot be made                                              | the report, with no `check` and a line in `SUMMARY` saying why; the map is written                                                                                                                                                | 4 (1 for a defect), or the run's own |
| a write that keeps losing to another writer                                                          | the report with `CONFLICT`                                                                                                                                                                                                        | 2                                    |
| something skipped, refused or failed, dry run or `--apply`                                           | the report's statuses and its `SUMMARY`, each with a `do:` line                                                                                                                                                                   | 1                                    |
| a live experiment that cannot be carried (dry run or not)                                            | the report's `blockers`, each with what to do; nothing written                                                                                                                                                                    | 1                                    |
| `--check-ids` differs or holds no id                                                                 | the report's `check`; nothing written by that run                                                                                                                                                                                 | 1                                    |
| the map cannot be written after the run                                                              | a warning on stderr; the report is still printed, its `SUMMARY` ending `the map could not be written`; its exit code is the process's                                                                                             | 1, or the run's own if not 0         |
| `--check-ids` file not there                                                                         | `USAGE`, before anything is read                                                                                                                                                                                                  | 64                                   |
| per item (report only)                                                                               | `NO_DEFAULT`, `INVALID_PAYLOAD`, `INDEX_UNREADABLE`, `EXPERIMENT_UNREADABLE`, `DUPLICATE_RECORD`, `EXPERIMENT_EXISTS`, `NAME_SHARED`, `NO_ROOM`, the library's `INVALID_DOCUMENT`, `DOCUMENT_TOO_LARGE`, `INVALID_SPLIT_TABLE`... | 0 or 1                               |
| a store problem reading the target, or a defect, partway through                                     | the report with that instance `failed` and the rest `notAttempted`; the map is still written                                                                                                                                      | 4 (1 for a defect)                   |
| a defect (the history the library wrote is not the planned one, the finished bytes do not read back) | `UNEXPECTED`                                                                                                                                                                                                                      | 1                                    |

## Alerts

None. The command runs when a person or a job runs it. A script should treat exit 2 as retry and exit 1 after
`--apply` as "read the report".

## Tests

`tests/commands/import-only.test.ts` (`--only`: one at a time against a full import, what is not asked for, the
flags, the map added to and refused), `tests/commands/import-only-advice.test.ts` (no advice leads to another
prefix), `tests/import/map.test.ts` (a half-written map), `tests/commands/import-one-at-a-time-guide.test.ts` (the guide's section followed),
`tests/commands/import-rerun.test.ts` (reruns after a change, the exit rule with the dry run against the real run,
`--skip`, a name-id filed twice, the summary, the map,
writes that fail), `tests/import/library-rules.test.ts` (the two library rules the import repeats, the
shape comparison and the locale reading, against the library over random values),
`tests/commands/import-advice.property.test.ts` (over random old stores, every offered `--skip` followed: no proven
live experiment is lost unless the line named it), `tests/commands/import-advice.test.ts` (what is offered and said),
`tests/commands/import-proof.test.ts` (the converter broken on purpose: seed, counts, payloads, a locale, a lost
instance, each must stop the run), `tests/commands/import-limits.test.ts` (an instance that cannot be taken is refused by name and skipped),
`tests/commands/import-late.test.ts` (rare states: a target already near its limits, names that move between runs, an
old store edited mid-run, a check that cannot be made), `tests/import/*.test.ts` (one file per piece, `limits.test.ts` for the limits; `counts.test.ts` compares the counts with an independent copy of the old
loop for every 2- and 3-arm table and equal splits of 2 to 100 arms), `tests/commands/import.test.ts` (the command
through the mocked S3 client with fixtures written in the 2.0.4 format) and `tests/commands/import-keeps-users.test.ts`
(old-format stores imported, then thousands of ids compared between the old arithmetic and the real `getVariation`,
with a control that must find differences; blockers; `--skip`; reruns; `--check-ids`).
`packages/s3/tests/s3-reader.test.ts` covers the reader.
