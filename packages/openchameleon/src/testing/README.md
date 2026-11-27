# testing

The adapter conformance suite and the stale-write probe, exported as `openchameleon/testing` so an
adapter written anywhere can prove it meets the interface in `src/storage/README.md`. It imports no
test runner: it gives you a list of named checks, and you run each one inside your own runner.

Status: built; living.

```
src/testing/
├── conformance.ts   conformanceChecks(factory): the named checks, one fresh store each
├── probe.ts         probeStaleWrite(adapter): the stale-write probe, usable on its own
└── index.ts         the entry: re-exports the two files above
```

```
 your test file                     openchameleon/testing                       your adapter
 ──────────────                     ─────────────────────                       ────────────
 factory ───────────────────────►  conformanceChecks(factory) ─► [check, check, ...]
 for each check: check.run() ───►  factory() -> fresh empty store ─► read / write / list ─► store
                                   throws Error("<check>: expected X, but the adapter returned Y")
                                   cleanup() runs, pass or fail
```

## Table of contents

- [Exports](#exports)
- [Running it](#running-it)
- [What the checks prove](#what-the-checks-prove)
- [The stale-write probe](#the-stale-write-probe)
- [What a failure looks like](#what-a-failure-looks-like)
- [Errors](#errors)

## Exports

- `conformanceChecks(factory)` returns `ConformanceCheck[]`, each `{ name, run() }`.
- `probeStaleWrite(adapter)` returns a `StaleWriteProbeResult`.
- Types: `AdapterFactory`, `AdapterHarness`, `ConformanceCheck`, `StaleWriteProbeResult`,
  `StaleWriteProbeProblem`.

The factory returns, possibly asynchronously, `{ adapter, cleanup? }` for an empty store. Every key
the checks use is relative to the adapter's own root, as every key the library uses is: `paywall.json`,
`.openchameleon-init`, and a listing of `''`: the kit lists only `''`, so it does not check whether an
adapter supports a non-empty `list(p)`. Where the root lives (a folder, a bucket and prefix) is
the adapter's configuration, so a store shared by several runs gets a distinct root per call, in the
factory. Every check calls the factory for its own store, so checks never see each other's objects
and may run in any order. `cleanup` runs after the check, pass or fail; use it to remove a temporary
folder or the keys under the adapter's root.

```
 check key ──► adapter ──► stored key
 paywall.json   s3({ prefix: 'run-3/' })     run-3/paywall.json
 paywall.json   file({ dir: '/tmp/x' })      /tmp/x/paywall.json
```

## Running it

Vitest (this is how the repo runs it against its own reference adapter, in
`tests/testing/conformance.test.ts`):

```ts
import { describe, it } from 'vitest'
import { conformanceChecks } from 'openchameleon/testing'
import { myAdapter } from './my-adapter.js'

describe('my adapter', () => {
  for (const check of conformanceChecks(() => ({ adapter: myAdapter({ prefix: 'test/' }) }))) {
    it(check.name, check.run)
  }
})
```

That sketch is enough for an adapter over memory. Against a real store, every call of the factory
must return an adapter with its own fresh root: a new temporary folder, or a new prefix in the
bucket. The kit calls the factory once per check, at the start of `check.run()` and never before,
and checks that run together, several runs against one bucket (parallel CI), or a run after a
cleanup that did not finish would otherwise write and list in the same root and see each other's
objects.
Return a `cleanup` that removes that root:

```ts
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { conformanceChecks } from 'openchameleon/testing'
import { myAdapter } from './my-adapter.js'

describe('my adapter against a real store', () => {
  const checks = conformanceChecks(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conformance-'))
    return { adapter: myAdapter({ dir }), cleanup: () => rm(dir, { recursive: true, force: true }) }
  })
  for (const check of checks) it(check.name, check.run)
})
```

For a bucket, the same shape with a new random prefix per call (`run-` plus a UUID, ending in `/`),
and a `cleanup` that deletes the keys under it.

Jest and `node:test` take the same loop: call `test(check.name, check.run)` for Jest, or
`test(check.name, () => check.run())` with `import { test } from 'node:test'`. A check that rejects
fails the test; nothing else is needed. Against a real store, see the example above: a fresh root
per factory call.

## What the checks prove

| Check                                                                                               | Rule it proves                                                                                               |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| declares conditional writes                                                                         | `capabilities.conditionalWrites` is `true`; `false` means writes are refused                                 |
| read of a missing key answers notFound                                                              | a missing object is `notFound`                                                                               |
| create returns a version and read returns the same bytes and version                                | a create gives a version; a read returns the bytes and that version                                          |
| bytes round-trip exactly, including non-ASCII and every byte value                                  | the adapter never re-encodes, trims or normalizes bytes                                                      |
| an empty document round-trips                                                                       | zero bytes are a valid object                                                                                |
| read with ifNoneMatch equal to the version answers unchanged, with no bytes                         | `ifNoneMatch` equal to the version gives `unchanged`, no bytes                                               |
| read with ifNoneMatch that differs from the version answers found                                   | a different `ifNoneMatch` still gives the bytes                                                              |
| read with ifNoneMatch of a missing key answers notFound                                             | a missing object is `notFound` whatever `ifNoneMatch` says                                                   |
| create on an existing key answers conflict and leaves the bytes unchanged                           | no `ifMatch` means create only if missing                                                                    |
| write with the current version succeeds, changes the version and replaces the bytes                 | `ifMatch` equal to the stored version writes and yields a new version                                        |
| write with a superseded version answers conflict and leaves the bytes unchanged                     | the stale-write rule: a stale `ifMatch` is `conflict`, and nothing changes                                   |
| write with ifMatch to a key that does not exist answers conflict, not notFound                      | a vanished object is `conflict` for a write                                                                  |
| two writes with the same version started together: exactly one succeeds, the other conflicts        | the compare-and-set is atomic; the stored bytes are the winner's                                             |
| two creates of the same missing key started together: exactly one succeeds, the other conflicts     | create-if-missing is atomic; the stored bytes are the winner's                                               |
| versions are compared by equality only: identical bytes written again are still accepted            | a version is opaque; the same bytes are not special-cased                                                    |
| read with maxBytes below the length answers tooLarge, and at exactly the length answers found       | `maxBytes` is inclusive and enforced                                                                         |
| read with maxBytes far below the length answers tooLarge                                            | a size cap far under the length is still `tooLarge`, not another answer                                      |
| read with a maxBytes that is not a positive whole number, or without options, answers failed        | `NaN`, zero, a negative, a fraction, `Infinity`, no options and `null` give `failed`; the store is unchanged |
| read of an object over maxBytes with ifNoneMatch equal to its listed version answers unchanged      | `unchanged` comes before `tooLarge`: a version listed under the cap, passed back, gives `unchanged`          |
| read of an object over maxBytes with an ifNoneMatch that is not its listed version answers tooLarge | a version the object held before it grew past the cap still gives `tooLarge`                                 |
| list returns every instance document with the version a read returns                                | a listing is complete and each version equals a read's version                                               |
| list of an empty store returns no entries                                                           | an empty prefix lists as success with no entries                                                             |
| list does not return the probe key                                                                  | the probe object is not an instance document, so a listing drops it                                          |
| the stale-write probe passes                                                                        | the real-store probe (below) passes                                                                          |
| the stale-write probe leaves instance documents untouched                                           | the probe writes only its own key                                                                            |

Checks that need a real compare-and-set (create-conflict, update, stale write, missing `ifMatch`,
the two races, same-bytes, the superseded-version read over the cap, probe-leaves-documents) fail at once for an adapter that declares
`conditionalWrites: false`, with a message saying management writes through it would be refused.

The two race checks start two writes together with `Promise.all`: the same `ifMatch` on one key, then
two creates of one missing key. A correct store gives exactly one success and one `conflict`, and the
stored bytes and version are the winner's. They catch a compare-and-set that checks the version and
stores in two separate steps. A race is only observable if the adapter yields between the steps, so a
store whose calls cannot interleave passes; for a real store, they are the check that the condition is
enforced by the store and not by the adapter reading first.

### What the suite does not test

The suite can only write keys an adapter must accept: an instance document and the probe key. These
rules in `src/storage/README.md` therefore stay adapter musts that no check here reaches, because a
check would have to hand the adapter a key a strict adapter is told to refuse with `failed`:

- a listing drops a nested key, a `.lock` file, a key not ending in `.json`, an uppercase name, and an
  object outside the adapter's root (`docs2/x.json` is not under a `docs/` root);
- a read or write of a key that is neither an instance document nor the probe key answers `failed`.

An adapter with its own test suite (the file and S3 adapters do) tests these there, with keys placed
in the store directly.

### Limits

- No timeouts: neither the suite nor the probe sets one, so your test runner's timeout is the guard
  against a store that hangs.
- Node only: the probe uses `node:crypto`, so the `openchameleon/testing` entry runs on Node, not in a
  browser.
- Listings must be consistent: a store whose listings are eventually consistent can fail the list
  checks right after writes. Run them against a store with consistent listings, or retry in the
  harness.

## The stale-write probe

`probeStaleWrite(adapter)` proves the store enforces "write only if unchanged", the one thing
a mocked or look-alike store most often gets wrong. It writes only `probeKey()`, which is
`.openchameleon-init` relative to the adapter's root (so `<prefix>.openchameleon-init` in the store,
when the adapter has a prefix), never an instance document: on the very store the probe
exists to catch (one that ignores the condition) a write to a real document would overwrite live
configuration. The object stays in the adapter's root, so no delete permission is needed, and servers
ignore it.

```
 1. read the probe object            missing: create it (no ifMatch)   present: use its version   -> v0
 2. write(probe, new bytes, v0)      must succeed, with a version different from v0               -> v1
 3. write(probe, new bytes, v0)      v0 is now superseded: must answer conflict
```

If step 2 is refused as `conflict`, another probe moved the object between the read and the write;
the probe reads again and retries, up to three attempts, before it reports `unexpectedResult`. Three
probes started together on one correct store therefore all pass.

It never throws for an adapter that fails; it returns a result, so the CLI's `init` can report it:

| Result                                      | Meaning                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `{ ok: true }`                              | the store refused the superseded write                                     |
| `problem: 'conditionalWritesDeclaredOff'`   | the adapter declares `conditionalWrites: false`; nothing was written       |
| `problem: 'staleWriteAccepted'`             | step 3 succeeded: the store ignores the condition                          |
| `problem: 'adapterFailed'` (with `failure`) | a call failed with that kind (`accessDenied`, `unreachable`, ...) or threw |
| `problem: 'unexpectedResult'`               | step 2 was refused as `conflict`, or it returned the version it was given  |

Every failed result carries a `reason` sentence saying what was expected and what the adapter did.

## What a failure looks like

A failure is an `Error` whose message starts with the check name, then what was expected and what the
adapter returned. It names result kinds and lengths, never payload bytes, and a version is cut at 60
characters.

```
write with a superseded version answers conflict and leaves the bytes unchanged: expected failure
'conflict' for the superseded version, but the adapter returned success (version "3")
```

An adapter that throws instead of returning a result fails the check with
`<check>: the adapter threw instead of returning a result: <message>`.

## Errors

The suite raises no error codes of its own: `ChameleonError` is never thrown here. A rejected check
is a plain `Error`, as above; a factory that rejects makes the check reject with the factory's error.
