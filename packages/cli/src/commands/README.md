# commands

The command table and one file per command. `run` (in `src/run.ts`) parses the command line, finds the
command here, checks its argument count, and prints the result it returns.

Status: built; living.

```text
src/
├── bin.ts            the executable: run(process.argv, real streams) and set the exit code
├── index.ts          the package entry: run, Io, Target
├── run.ts            parse -> find the command -> run it -> print the result or the one error mapping
├── args.ts           Node's parseArgs, strict; every global flag; usage errors in words
├── errors.ts         EXIT codes, UsageError, RefusedError, failureOf(error) -> { code, message, exitCode }
├── io.ts             Io: stdout, stderr, cwd, the storage factory, the old-bucket client and the clock for import, and the terminal prompt, all injected
├── prompt.ts         ask(input, output, question): one line from a terminal (end of input is an empty answer); hasTerminal(stdin, stderr)
├── storage.ts        createStorage(target): the S3 adapter over the target's bucket and prefix
├── import/           everything `import` uses: the old-bucket sources, the converters, the report (its own README)
├── scratch-store.ts  an in-memory store for validate's dry run and for rehearsing a change (can start with one object)
├── pinned-store.ts   pin(store, key): one read of a document (bytes, version), replayed to the library for reading, with a check that the store still holds it
├── experiment-file.ts  reading and shape-checking the files create, validate and update take
├── default-check.ts  --default: the library's own check of a payload on a throwaway instance
├── shape-mismatch.ts words a refused payload: arm, locale, path and two kinds, never a value
├── text.ts           safe() and jsonText() for text from a document, columns() for tables
├── usage.ts, version.ts  the help text and the package version
├── config/           the config file and the environment (its own README)
└── commands/         this folder
    ├── command.ts    Command, Context, Result
    ├── index.ts      COMMANDS: every command, in the order help lists them
    ├── change.ts     what every write shares: Plan, the diff text, confirmed(), snapshotOf, applyChange, locate (show uses it too), writeResult
    ├── list.ts  show.ts  explain.ts  validate.ts   the read commands
    ├── document.ts   openDocument: one read of an instance's document, for show and explain
    ├── live.ts       the split, the time and the operator of a live experiment, as list and explain print them
    ├── create.ts  update.ts  swap.ts  lifecycle.ts  init.ts   the commands that write
    └── import.ts     the one command that reads another layout (a dry run unless --apply)
```

## Table of contents

- [How a command runs](#how-a-command-runs)
- [The commands](#the-commands)
- [Adding a command](#adding-a-command)
- [Errors a user can see](#errors-a-user-can-see)
- [Tests](#tests)

## How a command runs

```text
 run(argv, io)
   ├─ parseArguments ───────────── bad flag ──► UsageError (64)
   ├─ --help / --version ───────── print (JSON with --json), exit 0
   ├─ findCommand(word) ────────── unknown (delete-instance too) ──► UsageError (64)
   ├─ checkArguments ───────────── wrong count, --label on a command other than update, --state or --search on a command other than show, or a flag of import on any other command ──► UsageError (64)
   ├─ checkDefaultFlags ────────── --default on a command that checks nothing, --defaults on one that takes --default ──► UsageError (64)
   ├─ command.run(context) ─────► { json, text, exitCode? }
   │     context.storage() ─ once ─► resolveTarget ─► warnings to stderr ─► io.storage(target) or createStorage(target)
   └─ print text (or json) on stdout, return exitCode ?? 0
 any throw ──► failureOf ──► stderr "error: message (CODE)", or stdout {"error":{...}} with --json
 every text printed for a person goes through safe(); every --json write goes through jsonText()
```

## The commands

- **`list`**: `adapter.list('')` for the names (`instanceNameFromKey` drops the probe file, nested
  keys and anything that is not `<name>.json`), then `OpenChameleon.manage(name, { storage })` for
  each, eight at a time, and `getActiveExperiment()` for the live one. The library's
  `getAllInstances` and `getActiveInstances` exist, but they belong to a running `create()`, which
  loads every document, starts a refresh timer and stops at the first refused document; `list`
  must keep working when one document is bad, so it builds the same answer from the listing and
  one static `manage` per instance. A failing instance becomes a row with `error` and the command
  prints every row, then exits with the most severe code of the failing rows: the highest, so 4
  (store unusable) beats 3, 2 and 1. A live experiment's row has its split, the minute it last became live and
  the operator of that change (the last `activate` or `swap` entry of its history). A failing row shows
  `! CODE` in the second column, and a block headed `could not be read:` beneath the table gives each
  message, cut at 320 characters. A listing answer that is not a listing (a 200 page from a wrong
  endpoint) is the S3 adapter's `failed`: exit 4, no table.
- **`show <instance> [experiment]`**: refuses a bad `--state` (`UsageError`, before any read) and a name given with a filter, then refuses a bad name (`INVALID_NAME`), reads the document once through `pin()`
  and opens the handle on that copy (which maps every store and document problem to a
  `StartupError`). The stored bytes come from the same copy, so the text view, the archived list and
  `--json` never show two versions: not found is `NotFoundError` (exit 3), and for `--json` the bytes
  are parsed and printed with two-space indentation. The text view uses `getAllExperiments()` and
  `getAllArchivedExperiments()`, reordered live first, archived last, then cut by `--state` and by
  `--search` (a case-insensitive substring of the name or the label; both must hold) or reduced to one
  experiment with `locate` from `change.ts`, the lookup the write commands use, whose not-found error
  (exit 3) lists the instance's experiment names, the first 20 and then how many more, for every
  command that looks an experiment up. `--json` with a name or a filter parses the same
  bytes and cuts the document's `experiments` list to the names that matched; without either it is
  the document untouched.
- **`explain <instance> <id>`**: reads the document once (`openDocument`, so a bad name, a bad document and a
  missing one answer as for `show`), then runs `OpenChameleon.create` on a `scratchStore` seeded with those bytes,
  with no `onExposure` (which is called when a user is put in a variation and shown it, so asking records none) and a `validate` that accepts every payload, and asks its `getVariation`. The arm is
  therefore the library's own. The library's `INVALID_ID` line is how an id it refuses is told apart (exit 1).
  The line that says the payload was not checked is printed only with an arm. The id is not printed when it is
  given as the id; an instance name is. One that starts with `-` and comes without `--` reads as an unknown
  option, so `args.ts` leaves the option's text out of the message for `explain`.
- **`validate <file>`**: reads and shape-checks the file, then runs `createExperiment` on a handle
  over `scratchStore()`. With `continueFrom`, an earlier experiment with the same arm names and unit, no payloads of the file and a stand-in split, is
  created first, so the continuation's own checks run; whether the real earlier experiment matches is
  the one thing it cannot know, and the result says so. No config file, no real store.

## Checking against the code's default

`--default <file.json>` (on `validate`, `create`, `update`, `explain`) holds the value the code passes to
`getInstance` as `default`. No rule is written here: `default-check.ts` opens the library's own runtime
instance with that default on a `scratchStore`, and the library accepts or refuses, exactly as a server does.

```text
 --default file ─► readDefault ─► onServer(name, { default }) on a throwaway store
   validate           createExperiment with the file's arms, on an empty store
   create, update     the change itself, rehearsed on a copy of the stored document, before any question
                      or write, with --yes too
   explain            getVariation: null where the accept-all instance gave an arm means "refused"
        │
        └─ INVALID_PAYLOAD ─► shape-mismatch.ts words it: arm, locale, path, two kinds (import words its own the same way)
```

The library's refusal carries no place, so `shape-mismatch.ts` finds it for the message only. A payload is
written without a check when no `--default` is given; `create`, and an `update` that changes a payload, then say so once on
standard error (`noteUnchecked`). `explain` asks for no locale, so it does not report a dropped locale. Code
with its own `validate` cannot be checked from the command line.

- **The write commands** share one shape, in `change.ts`:

```text
 args ─► applyChange(context, instance, { plan(experiments), call(handle) })
           │
           ├─ snapshotOf(instance)
           │     pin(store, "<instance>.json") ── ONE read: bytes + version V (or "no document", or the failure)
           │     OpenChameleon.manage(instance, { storage: pinned view }).readExperiments()   replays that copy: experiments + V
           │     handle = OpenChameleon.manage(instance, { storage: real store })             the handle every write goes through
           ├─ plan(experiments) ── Plan { summary, differences[{field,before,after}], confirm: reason | null }; locate() gives NotFoundError (3)
           ├─ a `check` (update --default): rehearse on a server instance with the default, --yes or not
           ├─ no yes needed (confirm null) or --yes ──────────────► call(handle, { operator, expectedVersion: V })
           ├─ a yes is needed:
           │     rehearse: call(handle) on a scratch store seeded with the copy ── the library's own refusal is thrown here, exit 1, no question
           │     confirmed(context, plan)
           │         --json ──────────────► ConfirmationError CONFIRMATION_REQUIRED, diff in the error (1)
           │         no io.prompt ────────► diff on stderr, ConfirmationError CONFIRMATION_REQUIRED (1)
           │         io.prompt: diff on stderr, "Apply this change? [y/N]"; y or yes ► go on, else ConfirmationError DECLINED (1)
           │     pinned.unchanged() ── asks the store (If-None-Match V, no bytes sent)
           │         still V ─────────────► call(handle, { operator, expectedVersion: V })
           │                                   CONFLICT here (a change landed after the check) is treated as "changed" below
           │         changed ─────────────► "the document changed while the question was open", snapshotOf again, plan again,
           │                                ask again (even if the new plan needs no yes), loop
           └─ call(handle, options) ─► writeResult(action, instance, plan, { experiment | from, to })
                 the document is no longer V ─► the library refuses it ─► ConflictError ─► failureOf ─► exit 2, nothing applied
```

A write command makes three reads of the document's object: `pin()` (the one the person is shown),
the startup read of the handle opened on the real store for the write, and the library call's own
read. Opening that handle on the pinned copy would save two, but then the library's stale check on a
change that writes nothing or that the newer document refuses would compare against a replay, not
the store.

Why the write names a version: the library's management calls read the document again at call time,
so on their own they apply a change against whatever is stored then, and a change made while the
person was deciding would be applied without being shown. The CLI therefore passes the version it
showed as `expectedVersion`; the library refuses the call as `CONFLICT` when the document is no longer
that version, and nothing is written. The pinned copy only serves what is read: the plan, the question
and the rehearsal all come from the one read, and `unchanged()` spares a call that is already known to
lose. `create` passes the version too (`null` when the instance had no document), so it cannot land on
a document someone else just made.

The operator of a write is `--operator`, else `OPENCHAMELEON_OPERATOR` from `io.env` (`run.ts` resolves it; a
blank value is none). A write that lands and names nobody says so once on standard error (`noteUnnamed`, called
by `applyChange` and `create`): not for a change that wrote nothing, and not for `delete`, which removes the
history.

`create` is a draft, so it asks nothing and reports the experiment it made. `update` with a file asks
only for a live experiment whose content would change; `update --label` and a file that changes
nothing ask nothing (a no-op says `nothing to change`). `activate`, `deactivate`, `swap` and
`delete` always ask. `archive` and `unarchive` do not. The diff is for showing: the library alone
decides what is allowed, and its refusal is reported before the question (the rehearsal), exit 1 with
its own code, writing nothing. A long value is shown at the places that differ (`planText`: changed
JSON paths, each side cut around the first difference); `--json` carries it whole.

- **`init`** calls the library's `probeStaleWrite(adapter)` (from `openchameleon/testing`) on the
  same adapter every command uses; the S3 adapter owns the prefix. The probe key `.openchameleon-init` is the only thing it
  writes, so under a prefix it lands at `<prefix>.openchameleon-init`; it never touches an instance
  document, which is what makes it safe on a store that ignores the condition. A failed probe is
  mapped to exit 4: access refused to `STORE_ACCESS_DENIED`, unreachable to `STORE_UNREACHABLE`, any
  other store failure, and a probe answer no store should give (a repeated version, or a refusal
  with the current version), to `STORAGE_FAILED`, and a store that does not honour conditional writes
  (or an adapter that declares it cannot) to `CONDITIONAL_WRITES_UNSUPPORTED`.
- **`import`** (details in `src/import/README.md`) reads an old `aws-chameleon` bucket (`--from-bucket`, or a local
  copy with `--from-dir`) and converts it so that no user changes arm. The command checks its flags before anything is
  read (exactly one of the two sources; `--check-ids` must be a file; `--map` must not already exist), reads the
  `--defaults` file and the old store through a read-only `OldSource`, then works out **every** instance before the
  first write: conversion, the document the target holds, the new document built with the library, and whether a live
  experiment blocks. With `--apply` and no blocker (and a passing `--check-ids`) it writes each document with
  `target.write(key, bytes, version)` (create-only when the target has none). It prints a report that never holds a
  payload or an id, writes the map files, and returns the report as `json` with an exit code: 0 when everything asked
  for is carried or already there; 1 for a blocker or a failed check (nothing written), or for something left out
  without `--skip` (the rest written), the same for a dry run and `--apply`; 2 for a write that kept conflicting; 4 for a
  store problem. A store problem on the old store aborts the run (exit 4); one reading the target stops it before any
  write; a refused write is reported and the instances after it become `notAttempted`.
  A rerun adds what is missing and changes, stops and overwrites nothing. The command itself only reads its flags and
  files and puts the report together; planning, writing and the map are in `src/import/`.
  Every run proves each old live experiment against the finished document; `--custom-validate <old instance>` skips the
  shape check for an instance whose code passes its own `validate`.

```text
 plan all instances ─► blockers? ─► check ids ─► differs? ─► write one document at a time ─► check again
                          │ yes                      │ yes
                          └──────── nothing written, exit 1 ┘
```

- **There is no `delete-instance`**, and no command deletes a file: it is an unknown command (64).

## Adding a command

1. Write `commands/<name>.ts` exporting a `Command` (name, usage, summary, argument count, `run`).
2. Add it to `COMMANDS` in `commands/index.ts`.
3. Use `context.storage()` for the store, `context.operator` for the history, throw the library's
   typed errors, and let `failureOf` map them. A command that changes an experiment builds a `Plan`,
   calls `confirmed(context, plan)` before it writes, and returns `writeResult(...)`; none of the
   plumbing above changes.

## Errors a user can see

Exit codes and where they come from are in `errors.ts` and the package README. In short: 0 success;
1 a `ValidationError` (including `DOCUMENT_TOO_LARGE` when a management read or write, or `validate`, meets a document over the size limit; a document too large when a command opens the instance is a `StartupError`, exit 4), a file that is not valid JSON or has the
wrong shape, a `ConfirmationError` (`CONFIRMATION_REQUIRED`: no terminal or `--json` without `--yes`;
`DECLINED`: the answer was not a yes), or an unexpected defect; 2 a `ConflictError` (only a write can
produce it); 3 a `NotFoundError` (an instance or an experiment that is not there); 4 a `StartupError`
or `StorageError`, including a failed `init` probe; 64 a `UsageError` (an unknown command or flag, a
wrong argument count, `--label`, `--state`, `--search`, `--default` or a flag of `import` on a command other than the one that takes it, `--default` on an `update` that changes no payload, `update` with neither a file nor
`--label` or with both, an unreadable file or config). In `--json` an error is
`{ "error": { code, message, exitCode, change? } }`; `change` is present only for a refused
confirmation.

Alerts: none. The CLI runs when a person or a job runs it and exits; the library's `ConflictError`
(exit 2) is the one failure a script should retry.

## Tests

`tests/commands/import.test.ts` and `tests/import/*.test.ts` (see `src/import/README.md`), `tests/commands/*.test.ts` (one file per command, through the mocked S3 client; `validate-dry-run`
reads what the dry run wrote to its throwaway store), `tests/output-safety.test.ts` (every `--json`
output parses back to the data and holds no raw control; error messages are printed clean),
`tests/run.test.ts` (help, usage, `--json` errors, config reaching the store, an endpoint with a
password), `tests/errors.test.ts` (one test per error
class), `tests/commands/{create,update,lifecycle,swap,init}.test.ts` (one file per write command, human and
`--json`), `tests/commands/confirmation.test.ts` (accepted, refused, `--yes`, no terminal, `--json`, for
every command that needs a yes and every one that does not), `tests/commands/conflict.test.ts` (two
writers: the second exits 2), `tests/commands/rival.test.ts` (a change that lands after the read or while the
question is open: asked again in a terminal, exit 2 otherwise, nothing applied unseen),
`tests/commands/diff.test.ts` (the diff of a large value), `tests/commands/rival-after-check.test.ts` (a change that lands after the answer: the write is refused and the question asked again), `tests/pinned-store.test.ts` (the replay),
`tests/commands/default-check.test.ts` (`--default`: fits, an arm and a locale that do not, nothing written, the note, the wrong flag), `tests/usage.test.ts` (help columns), `tests/commands/operator-and-prefix.test.ts` (`--operator` in every
history, every write under the prefix), `tests/commands/operator-environment.test.ts` (the environment variable and
the line for a write that names nobody), `tests/commands/explain.test.ts`, `tests/prompt.test.ts` (the terminal question), `tests/bin.test.ts` (the executable bundled and run as a child process against a local
server that speaks S3, one test per exit code, and the write commands conditional-writing to the local server, including `init` on a
server that ignores conditions).
