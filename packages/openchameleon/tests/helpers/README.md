# Test helpers

Shared fixtures and child programs for the test suites.

Status: living; describes the helpers as they are.

## Table of contents

- [Two-writer child and its failure record](#two-writer-child-and-its-failure-record)

## Two-writer child and its failure record

`file-adapter-writer.ts` is the child process of the "two concurrent writers lose no update" test in
`tests/storage/file-adapter.test.ts`. The file adapter folds every file-system error it does not
name into `'failed'`, so a bare failure says nothing about the cause. Before it imports the adapter,
the child wraps the `node:fs/promises` functions the adapter uses (`open`, `lstat`, `stat`,
`readFile`, `rename`, `link`, `unlink`, `readdir`, and the methods of each opened file handle). It
records:

- the last 20 rejected calls, each as `{ fn, code }` (for example `{"fn":"open","code":"EBUSY"}`);
- the number of file-system calls it saw (a count of 0 would mean the wrapping missed the adapter);
- the number of inode-mismatch retries: reads where the file named by the path was not the file just
  opened, which is what the adapter's replaced-file retry loop sees.

When a read or a write fails for a reason other than a conflict, the child throws an error whose
message holds the result, those three records and the counter's key, and exits with code 1. The
test then fails with `writer exited with code 1`, and the child's own message appears just above it
in the log (the child's standard error is passed through). Read it like this:

    Error: read failed for counter.json: {"ok":false,"kind":"failed"}; fs calls seen 26;
    inode-mismatch retries 0; last rejected calls [{"fn":"open","code":"EBUSY"}]

- a rejected call with an unnamed code (`EMFILE`, `EBUSY`, `EAGAIN`, `EIO`) in the list is the
  cause: the adapter reported it as `'failed'`;
- no rejected call and a retry count of 6 or more means another writer replaced the file inside the
  check window on every attempt;
- no rejected call and a low retry count means the path was not a regular file, or the failure came
  from the adapter's outer error handler.
