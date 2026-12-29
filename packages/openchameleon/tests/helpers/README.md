# Test helpers

Shared fixtures and child programs for the test suites.

Status: living; describes the helpers as they are.

## Table of contents

- [What else is here](#what-else-is-here)
- [Reference assignment](#reference-assignment)
- [Tests that run documented code](#tests-that-run-documented-code)
- [Tests that make a symbolic link](#tests-that-make-a-symbolic-link)
- [The waiting child](#the-waiting-child)
- [Two-writer child and its failure record](#two-writer-child-and-its-failure-record)

## What else is here

| File                                      | What it gives a test                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `memory-adapter.ts`                       | the reference adapter, with switches that break it on purpose             |
| `runtime-kit.ts`                          | a runtime over a controlled clock and adapter                             |
| `management-kit.ts`                       | the three kinds of management handle, set up alike                        |
| `chi-square.ts`                           | the uniformity and independence statistics                                |
| `ts-register.mjs`, `ts-resolve-hooks.mjs` | let a child process run the TypeScript source, whose imports end in `.js` |

## Reference assignment

`reference-assign.ts` is the assignment rule as [`guide/assignment.md`](../../../../guide/assignment.md)
states it, sharing no code with the library's `placeId`, so a test that compares the two can fail.
The conformance test holds it to the published vectors.

## Tests that run documented code

`ts-blocks.ts` returns the `ts` blocks a page prints under one heading. `tests/storage/readme-sketches.test.ts` runs the
adapter sketches of the storage README with it, and `tests/runtime/repeats-recipe.test.ts` runs the two recipes of the
usage guide that drop repeated exposures, on the real library. If either says the page has no such heading or block, the
page was reorganised: point the test at the new heading.

## Tests that make a symbolic link

`links.ts` exports `canLink`: whether this process may make a symbolic link, tried once in a temporary folder. On Windows
that can need a privilege. A test file declares such tests with `it.skipIf(!canLink)`, so they are skipped, and counted as
skipped, only where no link can be made.

## The waiting child

`waiting-child.ts` is the child process of `tests/runtime/wait-holds-process.test.ts`: a program that
waits for a store, run on its own so that the test can see whether Node keeps it running.

## Two-writer child and its failure record

`file-adapter-writer.ts` is the child process of the "two concurrent writers lose no update" test in
`tests/storage/file-adapter.test.ts`. The file adapter folds every file-system error it does not
name into `'failed'`, so a bare failure says nothing about the cause. Before it imports the adapter,
the child wraps the `node:fs/promises` functions the adapter uses (`open`, `lstat`, `stat`,
`readFile`, `rename`, `link`, `unlink`, `readdir`, and the methods of each opened file handle). It
records:

- the last 20 rejected calls, each as `{ fn, code }` (for example `{"fn":"open","code":"EBUSY"}`);
- the number of file-system calls it saw (a count of 0 would mean the wrapping missed the adapter);
- inode mismatches: how often the file named by the path was not the file just opened, which is what
  the adapter's replaced-file retry loop sees. It is reported as the current streak of consecutive
  mismatches (reset by any matching check, and by a handle closed without one), the maximum streak
  and the total.

A missing file at `unlink` (`ENOENT`) is routine when writers race, so it is not recorded; it would
fill the 20 slots with noise.

When a read or a write fails for a reason other than a conflict, the child throws an error whose
message holds the result, those three records and the counter's key, and exits with code 1. The
test then fails with `writer exited with code 1`, and the child's own message appears just above it
in the log (the child's standard error is passed through). Read it like this:

    Error: read failed for counter.json: {"ok":false,"kind":"failed"}; fs calls seen 26;
    inode-mismatch streak now 0, max 0, total 0; last rejected calls [{"fn":"open","code":"EBUSY"}]

- a rejected call with an unnamed code (`EMFILE`, `EBUSY`, `EAGAIN`, `EIO`) in the list is the
  cause: the adapter reported it as `'failed'`;
- a current streak of 51 (the adapter's retry count of 50, plus the first attempt) with an empty list
  means one read saw a replaced file on every attempt and ran out of retries; a high maximum streak
  below 51 only means mismatches happened and were survived, and the total says nothing on its own;
- no rejected call and a streak below 51 means the path was not a regular file, or the failure came
  from the adapter's outer error handler.

The stack trace Node prints under the message holds the checkout's absolute paths; the message itself
holds only the counter's key.
