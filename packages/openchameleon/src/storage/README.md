# storage

What sits between the pure core and a store: the content hash of a stored document, and the adapter
interface with its helpers, which anyone writing an adapter imports from `openchameleon/adapter-kit`.
The conformance suite lives in `src/testing` (its own README). The file adapter is here; the S3
adapter is its own package, `@openchameleon/s3`.

Status: built; living.

```
src/storage/
├── config-version.ts   configVersion(bytes): the SHA-256 of a stored document's bytes
├── adapter.ts          IStorageAdapter, its result types and the six failure kinds
├── instance-keys.ts    instance name <-> key (relative to the adapter's root), and the prefix rule
├── file-adapter.ts     file({ dir }): the adapter over a folder of files
└── adapter-kit.ts      the entry: re-exports adapter.ts, instance-keys.ts and the core's name check
```

## Table of contents

- [The adapter interface](#the-adapter-interface)
- [The file adapter](#the-file-adapter)
- [configVersion](#configversion)

## The adapter interface

An adapter is an object with `capabilities` and three async methods. Every outcome is a typed result:
a success (`ok: true`) or `{ ok: false, kind }`. **Return failures, do not throw.** If an adapter
throws anyway, the runtime treats it as `failed` (see `../runtime`).

The interface and its helpers are imported from `openchameleon/adapter-kit`, a subpath entry. Its
types resolve with TypeScript's `moduleResolution` set to `node16`, `nodenext` or `bundler`, in
CommonJS and ES modules alike; the legacy `node10` setting does not read subpath entries.

```
 library                         adapter                          store
   │  read(key, {ifNoneMatch,maxBytes}) │                          │
   ├───────────────────────────────────►│  GET (stop past maxBytes)│
   │                                    ├─────────────────────────►│
   │◄── found {bytes,version}           │◄─────────────────────────┤
   │    | unchanged {version}           │                          │
   │    | notFound | tooLarge | ...     │                          │
   │  write(key, bytes, ifMatch?)       │                          │
   ├───────────────────────────────────►│  PUT if version matches  │
   │◄── {ok:true, version}              │   (no ifMatch: only if   │
   │    | conflict | ...                │    missing)              │
   │  list(prefix, { maxBytes? })       │                          │
   ├───────────────────────────────────►│  one listing             │
   │◄── {ok:true, entries:[{key,version}], skipped?}               │
```

### What each method must do

- **`read(key, { ifNoneMatch?, maxBytes })`**. Return `{ ok: true, status: 'found', bytes, version }`.
  When `ifNoneMatch` equals the stored version (for an object over `maxBytes`, the version `list`
  reports for it under the same `maxBytes`), return `{ ok: true, status: 'unchanged', version }`
  and send no bytes; this comes before the size rule, so an object over `maxBytes` whose version
  equals `ifNoneMatch` is `unchanged`, not `tooLarge` (no bytes are sent, so the cap is not at
  risk; a store that answers a conditional read itself, like S3 with a 304, does this already).
  Otherwise check the declared length, and stop reading past `maxBytes` and return
  `tooLarge`, so an oversized object never fills memory. A body that ends before the length the store
  declared is `failed`, never a shorter document. A missing object is `notFound`. A
  `maxBytes` that is not a positive whole number (`NaN`, zero, a negative, a fraction, `Infinity`),
  or no options at all, is a defect in the caller, like a foreign key: return `failed` without
  reading, because a comparison against `NaN` is never true and would let the read run unbounded.
- **`write(key, bytes, ifMatch?)`**. Return `{ ok: true, version }` with the new version. With
  `ifMatch`, write only if the stored version equals it; if the object no longer exists, that is
  `conflict` too (the version the caller read is gone), never `notFound`. Without `ifMatch`, write
  only if the object is missing. Any other case is `conflict`. If the store refuses the body for its
  size, return `tooLarge`.
- **`list(prefix, { maxBytes? })`**. Return `{ ok: true, entries }`: every object whose key starts with `prefix`,
  relative to the adapter's root, from one listing, each with its version and its key relative to the
  root too. The library and the conformance kit list only `''`; an adapter may support a non-empty
  `prefix` (the S3 adapter does) or answer `failed` for it (the file adapter does). Run every returned key through `instanceNameFromKey` (below) and drop
  the ones that are not instance documents. `list` also takes `{ maxBytes }`, the same limit the
  caller passes to `read` (the runtime passes its `maxDocumentBytes`). An adapter that must read a
  document to fingerprint it never reads past that limit: for a larger document it lists a version
  that no hash of the content can equal. A `read` under the same cap that passes that version as
  `ifNoneMatch` answers `unchanged`; any other `read` of that document answers `tooLarge`. An
  adapter whose store supplies the version (an ETag) ignores it. A successful listing may also
  carry `skipped`, the
  keys the adapter saw that are named like instance documents but that it will not serve for a
  reason the key does not show (the file adapter lists a link, a folder or a device there). The
  runtime logs each as `DOCUMENT_REFUSED`; leave it unset when there is nothing to report. An
  adapter that reads documents answers `failed` for a `maxBytes` that is neither left out, nor
  `Infinity`, nor a positive whole number. **An adapter that wraps another must pass the options it
  is given through to the adapter it wraps, whole.** One that forwards only `prefix` drops the cap
  with no error, and the conformance suite cannot see it, since an adapter may ignore the option.
- **`capabilities`**. `{ conditionalWrites: true }` only if `write` really is compare-and-set on the
  version (the "only if unchanged" condition is enforced by the store). Otherwise `false`, and
  management writes through the adapter are refused: they are never degraded to last-write-wins.

### Conditional reads (`ifNoneMatch`)

A server that names its instances (the `instances` option) never calls `list`. At each refresh, and in
`refreshInstance`, it calls `read` for each instance with the version it holds, or the version of a document it
refused, as `ifNoneMatch`. So these rules of `read` carry the whole refresh of such a server:

```
Figure: one instance at a refresh, with the instances option (expected)

 read('paywall.json', { ifNoneMatch: "v7", maxBytes })
   ├─ unchanged            nothing to do, no bytes sent
   ├─ found "v8" + bytes   the new document is served
   ├─ notFound             the instance is dropped (INSTANCE_REMOVED), unless every one held
  │                       is gone: then all are kept (STORE_EMPTY)
   └─ any other failure    the last good copy keeps serving
```

- **The version must be the one `read`, `write` and `list` give.** It is compared for equality only.
- **A missing object must be `notFound`.** A store that answers "access denied" for one (S3 without
  `s3:ListBucket`) makes a missing instance look like a failed store.
- **An adapter that ignores `ifNoneMatch`** still works, since the runtime compares versions itself, but it
  sends every held document at every refresh. The conformance suite checks `unchanged`.

### The six failure kinds

| Kind           | Use it when                                                                                    | Methods         |
| -------------- | ---------------------------------------------------------------------------------------------- | --------------- |
| `notFound`     | the object does not exist                                                                      | `read`          |
| `conflict`     | the write's condition did not hold (stale `ifMatch`, the object gone, or create but exists)    | `write`         |
| `accessDenied` | the store refused the credentials or the permission                                            | all             |
| `unreachable`  | the store could not be reached (network, DNS, timeout)                                         | all             |
| `tooLarge`     | a read: the object is longer than `maxBytes`; a write: the store refused the body for its size | `read`, `write` |
| `failed`       | anything else                                                                                  | all             |

The types narrow the kinds per method, so returning `notFound` from `write` does not compile.
`STORAGE_FAILURE_KINDS` lists all six and `storageFailure(kind)` builds `{ ok: false, kind }`.

What a management call makes of each kind (the runtime README has the full flow): on a read,
`notFound` is an instance with no document yet, `tooLarge` is `DOCUMENT_TOO_LARGE`, and every other
kind, or a throw, is `STORAGE_FAILED`; on a write, `conflict` is `CONFLICT`, `tooLarge` is
`DOCUMENT_TOO_LARGE`, and every other kind, or a throw, is `STORAGE_FAILED`. At startup (`create`, and
the static `manage` as it opens) `accessDenied` is `STORE_ACCESS_DENIED`, `tooLarge` is
`INVALID_DOCUMENT` and `unreachable` or `failed` is `STORE_UNREACHABLE`.

### Versions

A version is an opaque string: an ETag on S3, a generation on Google Cloud Storage, or the SHA-256
of the file's bytes for the file adapter. The library only compares two versions for equality, so
never put structure in one that the library would have to parse. A listing returns each key's version
so the library can tell what changed without reading every document.

### Keys are relative to the adapter's root

The library, the CLI and the conformance suite give an adapter keys relative to its own root:
`paywall.json`, `.openchameleon-init`, and `list('')`. The adapter owns where that root lives (a
folder, or a bucket and a prefix), as part of its own configuration. An adapter that keeps its
documents under a prefix in a shared store prepends it on every read and write and takes it off every
key it lists; a library key never carries it.

```
 library key         adapter                                  stored key
 paywall.json   ──►  s3({ bucket, prefix: 'prod/' })     ──►  prod/paywall.json
 paywall.json   ──►  file({ dir: './experiments' })      ──►  ./experiments/paywall.json
 list('')       ──►  s3(... 'prod/'): lists 'prod/'      ──►  prod/a.json  prod/b.json  other/c.json
 a.json b.json  ◄──  strips 'prod/', drops other/c.json  ◄──  (objects outside its root are not its own)
```

### Names, keys and the prefix

Instance names match `^[a-z0-9][a-z0-9_-]{0,63}$`. The core checks them, and an adapter checks them
again before a name becomes part of a key and on every name a listing returns, so `../` never reaches
the file adapter and `/` never collides in S3. The helpers do this for you:

- `isValidName(value)`: the core's own name check, re-exported so the rule exists once.
- `normalizePrefix(prefix)`: the one prefix rule, for an adapter that has a prefix of its own. An
  empty prefix is the store's root and stays empty; any other prefix gets a trailing `/` if it has
  none. `docs` and `docs/` mean the same. It is the adapter's configuration: no key the library
  passes carries it, so these helpers take no prefix.
- `instanceKey(name)`: `<name>.json`, or `null` for a name that breaks the rule.
- `instanceNameFromKey(key)`: the instance name, or `null` when the key is not an instance document.
  That covers the `.openchameleon-init` probe file, `.lock` files, a nested key (which is also what a
  key that still carries a prefix looks like), anything not ending in `.json`, and a name that breaks
  the rule (an uppercase `Paywall.json`).

```
 instanceKey('paywall')                    -> 'paywall.json'
 instanceKey('Paywall')                    -> null
 instanceNameFromKey('paywall.json')       -> 'paywall'
 instanceNameFromKey('paywall.json.lock')  -> null
 instanceNameFromKey('docs/paywall.json')  -> null    (nested)
 instanceNameFromKey('.openchameleon-init')-> null
 normalizePrefix('docs')                   -> 'docs/'  (for an adapter that prepends its own)
```

The probe key. `probeKey()` gives `.openchameleon-init`, the one object the stale-write probe writes.
It is not an instance document (`instanceNameFromKey` answers `null`, so a listing drops it), but an
adapter **must accept it**: read it, create it and write it with `ifMatch` like any other key, and
never refuse it as "not an instance". The probe writes only this key, never an instance document.

A key an adapter is asked to read or write that is neither an instance document nor the probe key
should be answered with `failed`, without touching the store: such a key is a defect in the caller,
not a missing object, so it is never `notFound`. A listing must likewise drop a nested key, a `.lock`
file, a key not ending in `.json`, an uppercase name and an object outside the adapter's root
(`docs2/x.json` is not under a `docs/` root). The conformance suite cannot reach these rules through keys an adapter must accept, so each
adapter tests them in its own tests.

The prefix is used as written apart from its trailing `/`: `normalizePrefix` does not resolve `..`,
`.` or repeated slashes. An adapter whose store is a file system must refuse a root that would leave
its folder (for example a prefix holding `..`), because instance names are checked but the prefix is not.

### A minimal adapter

This is the reference adapter the conformance suite runs against (`tests/helpers/memory-adapter.ts`
holds it, with switches that break it on purpose to prove the suite catches each flaw). A test
(`tests/storage/readme-sketches.test.ts`) runs this sketch and the prefixed one below against the
conformance suite, so a change to either must keep passing it.

```ts
import {
  instanceNameFromKey,
  storageFailure,
  type IStorageAdapter,
  type ReadOptions,
} from 'openchameleon/adapter-kit'

function memoryAdapter(): IStorageAdapter {
  const objects = new Map<string, { bytes: Uint8Array; version: number }>()
  let counter = 0
  return {
    capabilities: { conditionalWrites: true },
    async read(key, options?: ReadOptions) {
      // No options, or null, is a defect in the caller: `failed`, never a throw.
      const { ifNoneMatch, maxBytes } = options ?? {}
      if (maxBytes === undefined || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        return storageFailure('failed')
      }
      const found = objects.get(key)
      if (found === undefined) return storageFailure('notFound')
      const version = String(found.version)
      if (version === ifNoneMatch) return { ok: true, status: 'unchanged', version }
      if (found.bytes.length > maxBytes) return storageFailure('tooLarge')
      return { ok: true, status: 'found', bytes: found.bytes, version }
    },
    async write(key, bytes, ifMatch) {
      const found = objects.get(key)
      const matches =
        ifMatch === undefined ? found === undefined : String(found?.version) === ifMatch
      if (!matches) return storageFailure('conflict')
      counter += 1
      objects.set(key, { bytes, version: counter })
      return { ok: true, version: String(counter) }
    },
    async list(prefix) {
      const entries = [...objects]
        .filter(([key]) => key.startsWith(prefix) && instanceNameFromKey(key) !== null)
        .map(([key, { version }]) => ({ key, version: String(version) }))
      return { ok: true, entries }
    },
  }
}
```

### An adapter with a prefix

An adapter that keeps its documents under a prefix in a shared store (a bucket, a database table,
one key-value namespace) owns that prefix. This sketch takes a `prefix` option over a small
key-value client of your own, and follows what the S3 adapter does: it prepends the prefix on `read`
and `write`, lists only the keys under it, takes the prefix off every key it returns, and answers
`failed` for a key that is neither an instance document nor the probe key. It supports a non-empty
`list(p)`: the keys starting with `p`, relative to the root.

```ts
import {
  instanceNameFromKey,
  normalizePrefix,
  probeKey,
  storageFailure,
  type IStorageAdapter,
  type ListEntry,
  type ReadOptions,
} from 'openchameleon/adapter-kit'

/** The store you adapt: whatever your key-value service offers, in this shape. */
interface KeyValueClient {
  /**
   * Reads at most `limit` bytes of the object, so a huge object never fills memory: an object
   * longer than that comes back as its first `limit` bytes, never as `undefined`, which means there
   * is no object (a missing document, not an oversized one).
   */
  get(key: string, limit: number): Promise<{ bytes: Uint8Array; version: string } | undefined>
  /**
   * `putIfAbsent` and `putIfVersion` are each one conditional call that the store enforces,
   * never a read followed by a write: that is what makes `conditionalWrites: true` honest.
   * They return the new version, or `undefined` when the condition fails.
   */
  putIfAbsent(key: string, bytes: Uint8Array): Promise<string | undefined>
  putIfVersion(key: string, bytes: Uint8Array, version: string): Promise<string | undefined>
  list(keyPrefix: string): Promise<{ key: string; version: string }[]>
}

function prefixedAdapter(client: KeyValueClient, options: { prefix?: string }): IStorageAdapter {
  const prefix = normalizePrefix(options.prefix ?? '')
  const ownsKey = (key: string): boolean => key === probeKey() || instanceNameFromKey(key) !== null
  return {
    capabilities: { conditionalWrites: true },
    async read(key, options?: ReadOptions) {
      const { ifNoneMatch, maxBytes } = options ?? {}
      if (!ownsKey(key)) return storageFailure('failed')
      if (maxBytes === undefined || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        return storageFailure('failed')
      }
      // One byte more than allowed: enough to tell that the object is too large.
      const found = await client.get(prefix + key, maxBytes + 1)
      if (found === undefined) return storageFailure('notFound')
      if (found.version === ifNoneMatch)
        return { ok: true, status: 'unchanged', version: found.version }
      if (found.bytes.length > maxBytes) return storageFailure('tooLarge')
      return { ok: true, status: 'found', bytes: found.bytes, version: found.version }
    },
    async write(key, bytes, ifMatch) {
      if (!ownsKey(key)) return storageFailure('failed')
      const stored = prefix + key
      const version =
        ifMatch === undefined
          ? await client.putIfAbsent(stored, bytes)
          : await client.putIfVersion(stored, bytes, ifMatch)
      return version === undefined ? storageFailure('conflict') : { ok: true, version }
    },
    async list(listPrefix) {
      const stored = prefix + listPrefix
      const entries: ListEntry[] = []
      for (const object of await client.list(stored)) {
        // A store may ignore the prefix it is asked for: a key outside it is not ours.
        if (!object.key.startsWith(stored)) continue
        const key = object.key.slice(prefix.length)
        if (instanceNameFromKey(key) !== null) entries.push({ key, version: object.version })
      }
      return { ok: true, entries }
    },
  }
}
```

With `prefix: 'prod'` (the same as `'prod/'`):

```
 read('paywall.json')        -> client.get('prod/paywall.json')
 write('paywall.json', ...)  -> client.putIfAbsent('prod/paywall.json', ...)
 read('prod/paywall.json')   -> failed   (a library key never carries the prefix: it looks nested)
 read('Paywall.json')        -> failed   (neither an instance document nor the probe key)
 list('')                    -> client.list('prod/'): 'prod/a.json' comes back as 'a.json',
                                'other/c.json' and 'prod/sub/d.json' are dropped
 list('a')                   -> client.list('prod/a'): only the keys that start with 'a'
```

The client's `get` takes a limit so that an oversized object never fills memory: `read` asks for
`maxBytes + 1` bytes, and the length check then answers `tooLarge`. The S3 adapter does the same
with the declared length and a counted read.

Wrap the client's own failures the way the S3 adapter does: map an access error to `accessDenied`,
an unreachable store to `unreachable`, and anything else to `failed`, and never let one throw out of
a method. A body the store refuses for its size is `tooLarge`, as the rule for `write` says.

### What lives elsewhere

- **Compare-and-set** (read, change, write with the version) lives in the
  [runtime](../runtime/README.md), which answers a lost race with `CONFLICT` and leaves the retry to the caller.
  An adapter only makes the conditional calls.
- **The conformance suite**, which every adapter must pass including a stale-version write that must
  fail, is exported from `openchameleon/testing`; see `src/testing/README.md`.
- **Errors a user sees** (`STORE_ACCESS_DENIED`, `CONFLICT`, ...) come from the runtime mapping the
  six kinds; an adapter never throws a `ChameleonError`.

## The file adapter

`file({ dir })`, exported from the main `openchameleon` entry, is an adapter over one folder: each
instance document is `<dir>/<name>.json`. It is for local development, tests, and a document shipped
with a deploy. It is **one machine only**, on Linux, macOS or Windows: it relies on the operating system letting exactly one
process create a file exclusively, and that is not reliable on network file systems such as NFS. For
anything shared between machines use a bucket. CI runs its tests on Linux and Windows; those about
permission bits, device files and the `O_NOFOLLOW` flag are skipped on Windows.

```ts
import { file } from 'openchameleon'

const adapter = file({ dir: './experiments' }) // a relative path is resolved once, here
```

`dir` is the adapter's root, so the keys are `<name>.json` and `.openchameleon-init` (the probe file),
relative to it, like every key an adapter is given. It declares `{ conditionalWrites: true }`.

### A write: lock, compare, write, rename

```
 write(key, bytes, ifMatch?)
   │
   ├─ 1. create <key>.lock exclusively (open with "wx")
   │       exists, younger than 10 s ──► conflict (another writer is mid-write; re-read, retry)
   │       exists, 10 s or older     ──► one writer breaks it (below) and creates it anew; the others ──► conflict
   ├─ 2. holding the lock, SHA-256 of the current file (or "missing")
   │       no ifMatch:  file present                          ──► conflict
   │       ifMatch:     file missing, or a different version  ──► conflict
   ├─ 3. remove this key's .<key>.*.tmp and .<key>.lock.stale-* files older than 10 s (left by a writer that died)
   ├─ 4. write <dir>/.<key>.<random>.tmp, flush it to disk
   ├─ 5. rename the temp file over <key>      readers see the old file or the new, never half
   ├─ 6. flush the folder (best effort; some platforms refuse)
   └─ 7. always: remove this write's temp file and the lock (also on failure)
         ──► { ok: true, version: SHA-256 of the bytes written }
```

A lock whose file is older than 10 seconds was left by a writer that crashed, so it is broken
instead of blocking writes for ever. Every writer that arrives after the crash judges the same stale lock, so only one
of them may break it: a plain remove would let the second one remove the fresh lock of the first, and two writers would
be inside. A writer therefore first **claims** that very lock, by an exclusive create of
`.<key>.lock.stale-<time the lock was made>.0`, and then looks at the lock's path again. A lock that is gone never comes
back, so a claim that comes too late finds another lock, or none, and touches nothing. The time alone names the lock: a newer
one differs by about 10 seconds or more, while some Node versions on Windows report another device number for the same path, which
would split the claim.

```
 B judged stale lock S            A                                 B, continuing
 ──────────────────────────────   ───────────────────────────────   ──────────────────────────────
 stat <key>.lock  -> S (old)
                                  claim S, look again: S
                                  remove S, create fresh F
                                  drop the claim
                                                                    claim S, look again: F, not S
                                                                    drop the claim
                                                                    ──► conflict (F was never touched)
```

- The claim is there and young: another writer is breaking the lock, and this write answers `conflict`.
- The claim is 10 seconds old: that writer died while breaking the lock. The claim is not removed, which would be the same
  race again; the next number (`.1`) is claimed instead. The next write to the same key sweeps old claims, as it does temporary files.
- The age counts in both directions: a lock or a claim dated 10 seconds or more ahead, which a clock that was set back leaves
  behind, is a leftover too. It would hold writers up until the clock has caught up.
- Measured with a crashed lock and six processes arriving together: exactly one got in, in each of 2,029 rounds, and in each of
  3,191 rounds with half of the processes seeing another device number.

What it counts on, as the lock itself does: a writer does not stop for 10 seconds in the middle of a write and then go on, as
a suspended laptop or a paused process would, and the clock does not jump that far during a write. Such a writer is taken for
dead: both it and the next one can write, and when it goes on it removes the lock it finds, which may be somebody else's.

A writer killed mid-write (SIGKILL, power loss) cannot run its cleanup, so its temporary file stays.
Listings ignore it, and the next write to the same key removes it once it is older than 10 seconds.

### Versions, reads and listings

- **Version**: the SHA-256 of the file's bytes, lowercase hex, the same one `configVersion` gives.
  Reads, writes and listings all return it.
- **`read`**: `lstat` first; anything that is not a regular file (a symbolic link, a folder, a
  device) answers `failed` and is never opened, as `list` also reports it in `skipped`. A file larger than `maxBytes` is never read: its version under that cap is
  `oversize:<bytes>` (the one `list('', { maxBytes })` reports), so an `ifNoneMatch` equal to that
  answers `unchanged` with no bytes, and any other answers `tooLarge`. A content hash from an
  earlier full read, when the file was smaller, cannot be confirmed without reading the file past
  the cap, so it answers `tooLarge` too. Otherwise the bytes are read and hashed; an equal
  `ifNoneMatch` answers `unchanged` with no bytes.
- **`list('', { maxBytes })`**: one `readdir` of `dir`, not recursive. It `lstat`s each file and reads
  and hashes it only when it is no larger than `maxBytes` (the runtime passes `maxDocumentBytes`, so
  the cap has one source). With no `maxBytes`, every file is hashed in full.
  - **Kept:** regular files whose name is a valid instance name plus `.json`. A larger one is never
    read: its version is `oversize:<bytes>`, which no SHA-256 can equal, so the runtime's follow-up
    `read` answers `tooLarge`. At a refresh only that instance is refused (`DOCUMENT_REFUSED`) while
    every other one keeps serving; at startup `create()` rejects with `INVALID_DOCUMENT` naming it
    (`createInBackground` serves the default instead).
  - **Skipped:** anything with such a name that is not a regular file (a link, a folder, a device) is
    never followed and is returned in `skipped`; `create()` rejects with `INVALID_DOCUMENT` naming it, and a
    running server logs `DOCUMENT_REFUSED` with the check `not-a-regular-file`, so a Kubernetes ConfigMap or Secret mount, which is made of links, is
    reported instead of read as an empty folder.
  - **Dropped:** the probe file, `.lock` files, temporary files, files not ending in `.json`,
    uppercase names, nested folders and anything in them. Any other prefix answers `failed`.

  The file is opened without following links (where the platform has `O_NOFOLLOW`) and at most
  `maxBytes + 1` bytes are taken, so a file that grows after the `lstat` is not read in full; `read`
  bounds its read the same way. On every platform the opened file's inode is compared with a fresh
  `lstat` of the path, and its device too except on Windows, where some Node versions report a wrong
  one for a path, so a file swapped for a link or a folder after the first `lstat` is never read. A
  file replaced by a write in between (the adapter writes by rename) is opened again up to 50 times;
  after that it is refused like a non-regular file (`read` answers `failed`, `list` puts the name in
  `skipped`). The runtime treats a skipped name as absent, so that instance's served copy is dropped
  for one refresh interval and comes back at the next; a `read` that answers `failed` keeps the last
  good copy.

- **Keys**: only `<name>.json` and the probe key are accepted. Any other key (nested, `..`, a lock
  file, uppercase) answers `failed` without touching the folder, so a path never leaves `dir`.

### On Windows

Windows refuses two things that other systems allow: replacing a file while another process has it open, and creating or
opening a name whose file is still being deleted. Both last for a moment, and both look like a missing permission
(`EPERM`, `EACCES` or `EBUSY`). So on Windows these calls, when refused, are made again up to 50 times, 10 ms apart
(about half a second; longer where timers are coarse), and only then does the refusal stand: `stat`, `lstat`, `open`
(including the create of a lock or a temporary file), the delete of a lock or a temporary file, and the rename of
the temporary file over the document. A write keeps its lock while it waits, so another writer gets `conflict`, as always.

These are asked once: the move of a stale lock, the folder listing, the folder flush, and the removal of old leftovers, which
could otherwise repeat without a bound. A refused move of a stale lock usually means that another process is at it, so the
write answers `conflict`, as for a live lock; once the lock is a minute old it is a missing permission, and the write answers
`accessDenied`. So waiting adds a few seconds at most to the time the lock is held, short of the ten
after which another writer may break it. A real missing permission is reported after about half a second, or about a second
and a half for a write.

### Known limits

- **On Windows, a file held longer than about half a second fails the call**: by a virus scanner, for example, or by readers that
  never leave a gap. If what it holds is the lock of a finished write, further writes get `conflict` for up to 10 seconds.
- **On Windows the folder may not be flushed after a write** (the flush is best effort, and Windows can refuse it), so a power
  cut in the same moment can bring back the document as it was before.
- **A write reads the whole current file.** To compare versions, `write` hashes the file it is about
  to replace, piece by piece and only if it is a regular file. A management write to a name held by
  a huge stray file therefore reads all of it. `maxBytes` bounds `read` and `list`, not `write`.
- **A file replaced 51 times in a row during one read** is refused (see above).

### What a caller sees

| Kind           | When                                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notFound`     | `read`: the file is missing in a folder that exists                                                                                                                                      |
| `conflict`     | `write`: a live lock (on Windows, also a stale one under a minute old that cannot be moved), a stale `ifMatch`, the file gone, or a create when it already exists                        |
| `accessDenied` | `EACCES` or `EPERM` on any call: a folder or file the process may not read or write. On Windows, only when it lasts ([above](#on-windows))                                               |
| `unreachable`  | `dir` is missing or is not a folder (read, write and list)                                                                                                                               |
| `tooLarge`     | `read`: the file is larger than `maxBytes` and `ifNoneMatch` is not its `oversize:<bytes>` version                                                                                       |
| `failed`       | a foreign key or prefix; a `maxBytes` that is not a positive whole number (`list` alone accepts none or `Infinity`); any other file system error; anything thrown inside (never escapes) |

The adapter never throws. Its tests (`tests/storage/file-adapter.test.ts`) run the conformance suite
on a fresh temporary folder per check, test what the suite cannot reach (the listing and key rules),
the stale and fresh lock, cleanup after every outcome, and run three separate processes that each add
one to a counter with read, write `ifMatch` and retry on `conflict`, to show no update is lost.

## configVersion

`configVersion(bytes)` is the content hash of a stored document: the SHA-256 of its bytes, in
lowercase hex. It is the same on every store (a store's own version token is separate), it is computed
by whoever reads the bytes, and it is never written inside the document.

It lives here and not in `src/core` because it uses `node:crypto`, and the `lint:arch` gate keeps
Node builtins out of the core.

```
 bytes read from the store ──► configVersion ──► "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
 (the same bytes, via parseDocument, give the document)
```

Worked example (the published NIST test vector, checked by the test): the bytes of `abc` give
`ba7816bf…15ad`, and no bytes give `e3b0c442…b855`. One changed byte gives a different value, so a
save that changes nothing has the same `configVersion` as before.

It throws nothing for any bytes.
