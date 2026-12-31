# OpenChameleon guides

The index of the guides: how to use OpenChameleon, how to move to it from `aws-chameleon`, and how its assignment works.

**Scope:** the documents in this folder. The [API reference](api-reference.md) indexes every export, option, command, exit code,
error code and log code; the call-by-call record is each package's README, linked below.
**Status:** release 0.3.1 is the latest. These are the guides on `main`, which can be ahead of that release;
[the guides as released in 0.3.1](https://github.com/openchameleon/openchameleon/tree/v0.3.1/guide) describe the
packages on npm. Their public surfaces may still change in a minor release before 1.0. Every `ts` block in these guides is compiled against the code in this repository
(`pnpm check:examples`); shell blocks are not run by any check.

## Table of contents

- [Start here](#start-here)
- [Playbooks](#playbooks)
- [Find your way in the code](#find-your-way-in-the-code)
- [Move from `aws-chameleon`](#move-from-aws-chameleon)
- [Port or check the assignment](#port-or-check-the-assignment)
- [Reference](#reference)
- [Write a storage adapter](#write-a-storage-adapter)

## Start here

- [**Usage guide**](usage.md): create the bucket, run `openchameleon init`, start the library, name the part of the product
  under test, send exposures to your analytics, create and activate an experiment, and read the result. It ends with a recipe
  book for the things the library leaves to your own code (dropping repeated exposures, leaving out staff and test accounts,
  building the default per request, undoing a change, starting and stopping at a set time).
- [**Start and deploy**](start-and-deploy.md): how to start a server so that nobody gets the default by mistake (Express,
  health checks, releases, restarts, upgrading the library), and what happens when the store is down.
- [**Send exposures**](send-exposures.md): get each exposure to your analytics or your database in batches, with retries and a last
  send at shutdown. The code is ready to copy.
- [**Results you can trust**](trustworthy-results.md): what to check before you believe a result (the split check, ramping up,
  repeats, several experiments, who is counted, the minutes around a change and when to stop).

## Playbooks

| You want to                                              | Follow                                                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| send emails or messages once, from many servers          | [Send something once](usage.md#send-something-once)                                            |
| decide in one place and record the exposure later        | [Look now, record later](usage.md#look-now-record-later)                                       |
| run a test for each campaign, with thousands of them     | [One instance for each campaign](usage.md#one-instance-for-each-campaign)                      |
| change running servers to hold only the instances needed | [Hold only some](limits-and-scale.md#change-running-servers-to-hold-only-some)                 |
| upgrade from 0.3.x to 0.4.0, and go back                 | [Upgrade](start-and-deploy.md#upgrade-from-03x-to-040-and-go-back)                             |
| move from `aws-chameleon` step by step                   | [Moving one instance at a time](migrating-from-aws-chameleon.md#moving-one-instance-at-a-time) |
| undo a change or restore a deleted file                  | [Undo a change](usage.md#undo-a-change-or-restore-a-deleted-file)                              |

## Find your way in the code

- [**Code map**](code-map.md): every folder and source file, how a request and a change travel through them, and where to
  look for a task. For somebody who is new to the repository.

## Move from `aws-chameleon`

- [**Migrating from `aws-chameleon`**](migrating-from-aws-chameleon.md): every old call and where it went, the ids your own code
  stored, translations, exposure, operations, moving in one release or one instance at a time, and moving the experiments. The library reads no
  `aws-chameleon` bucket and keeps no compatibility shim; the command line's `import` reads one, read only, once.

## Port or check the assignment

- [**How an id becomes a variation**](assignment.md): the hash, the seed, the id rule, the split table and the bucket,
  specified for someone porting assignment to another language, and where the conformance vectors live and how to run them.

## Reference

- [**API reference**](api-reference.md): one page that indexes the whole public surface: every export of every package, the
  options each call accepts, the command line with its options and exit codes, every error code and log code, and the
  environment variables, each linked to the package README that holds the detail.
- [**Limits and scale**](limits-and-scale.md): what grows with users, requests, servers, instances and exposures, the
  measured speed and memory, and what the bucket requests cost.
- [`openchameleon`](../packages/openchameleon/README.md): the library: every call, option, error code and log code.
- [`@openchameleon/s3`](../packages/s3/README.md): the Amazon S3 storage adapter and the permissions it needs.
- [`@openchameleon/cli`](../packages/cli/README.md): the command line.
- [The roadmap](../ROADMAP.md): what the first release holds and what comes next.

## Write a storage adapter

There is no separate guide: the storage module README is the one source of truth for the adapter contract, and the testing
module README for the conformance suite an adapter must pass.

- [The storage module](../packages/openchameleon/src/storage/README.md): the interface, the rules an adapter follows and the
  file adapter as a worked example.
- [The testing module](../packages/openchameleon/src/testing/README.md): the conformance suite and how to run it against an
  adapter.
