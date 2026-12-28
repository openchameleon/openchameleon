# src

The source of `@openchameleon/s3`: the storage adapter over an S3 bucket, and a read-only reader for a bucket laid out
another way. How to use it (options, timeouts, permissions, compatible stores) is in the
[package README](../README.md); this page is how the code works.

**Status:** released on npm; living. **Scope:** the four files here.

## Table of contents

- [How the pieces connect](#how-the-pieces-connect)
- [What it sends to S3](#what-it-sends-to-s3)
- [Errors, and what a user sees](#errors-and-what-a-user-sees)
- [Worked example](#worked-example)

## How the pieces connect

```text
Figure — the four files (measured from the import statements)

 index.ts ──┬──► s3-adapter.ts ─────────────────────────┐
            │         ▲  s3(): read, write, list        │
            │         │ checkOptions, newClient,        ▼
            │         │ readBounded                 failure.ts
            └──► s3-reader.ts ──────────────────────────┘
                    s3Reader(): list, read

 index.ts exports s3() and s3Reader() and nothing else runs from it
 s3-adapter.ts, s3-reader.ts ──► @aws-sdk/client-s3        all but index.ts ──► openchameleon/adapter-kit
```

| File            | What it does                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| `index.ts`      | The entry: re-exports `s3`, `s3Reader` and their types.                                                        |
| `s3-adapter.ts` | The adapter: which keys it owns, the three calls, the size cap on a body, the client it builds, option checks. |
| `s3-reader.ts`  | `s3Reader()`: every key under a prefix, and one object's bytes. It has no write.                               |
| `failure.ts`    | From an SDK error's name, HTTP status and connection code to one failure kind.                                 |

Nothing is stored here: the objects in your bucket are the only state, plus the client the adapter holds.

## What it sends to S3

`<key>` is `<prefix>` followed by the library's key, such as `prod/paywall.json`. With `expectedBucketOwner`, every
command also carries `ExpectedBucketOwner`.

| Call                             | Command                | Parameters                                                                          |
| -------------------------------- | ---------------------- | ----------------------------------------------------------------------------------- |
| `read(key, { maxBytes })`        | `GetObject`            | `Bucket`, `Key`, and `IfNoneMatch` when the caller holds a version                  |
| `write(key, bytes)`              | `PutObject`            | `Bucket`, `Key`, `Body`, `ContentLength`, `IfNoneMatch: "*"` (create only)          |
| `write(key, bytes, version)`     | `PutObject`            | the same with `IfMatch: <version>` instead                                          |
| `list(p)`                        | `ListObjectsV2`        | `Bucket`, `Prefix: <prefix><p>` when not empty, `ContinuationToken` for later pages |
| `s3Reader().list()` and `read()` | the same two read ones | the reader's own `Prefix` and keys, with no `IfNoneMatch` and no filter on the key  |

No other command is sent: nothing deletes and nothing creates a bucket. A call for a key that is neither an instance
document nor the probe file, or a read with a `maxBytes` that is not a positive whole number, sends nothing and answers
`failed`. How a body is bounded and a listing is checked is in
[How it talks to S3](../README.md#how-it-talks-to-s3). The SDK makes its own retries under each command.

## Errors, and what a user sees

**Thrown.** Only when `s3()` or `s3Reader()` is called with options that cannot work, a `TypeError`: an empty or missing
`bucket`; an empty `region`, `endpoint` or `expectedBucketOwner`; `client` together with `region` or `endpoint`. The
program fails where it builds the adapter. No method throws for a string key; a key that is not a string, from plain
JavaScript, makes the adapter's `read` and `write` reject with a `TypeError`.

**Returned.** Every method answers `{ ok: false, kind }`. `failureKindOf`, in the order it tests:

| Kind           | The SDK error                                                                                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unreachable`  | named `NoSuchBucket`, `TimeoutError`, `RequestTimeout`, `UnknownEndpoint`, `PermanentRedirect`, `AuthorizationHeaderMalformed` or `NetworkingError`, or with a network code such as `ECONNREFUSED` or `ENOTFOUND` |
| `accessDenied` | 401 or 403, or a name about credentials such as `AccessDenied`, `ExpiredToken` or `CredentialsProviderError`                                                                                                      |
| `tooLarge`     | on a write, `EntityTooLarge` or 413 (a read decides it from the length and the bytes)                                                                                                                             |
| `conflict`     | on a write, 412, 409 or 404                                                                                                                                                                                       |
| `notFound`     | on a read, `NoSuchKey`, `NotFound` or 404                                                                                                                                                                         |
| `failed`       | everything else                                                                                                                                                                                                   |

A read answered 304 to its `IfNoneMatch` is not a failure: it is `unchanged`.

What the person running the library sees for each:

| Kind           | At startup (`create`, `manage`)                                                   | At a refresh                                      | From a management call                                     |
| -------------- | --------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------- |
| `accessDenied` | `StartupError STORE_ACCESS_DENIED`                                                | log `REFRESH_FAILED`, the last good copy serves   | `StorageError STORAGE_FAILED`                              |
| `unreachable`  | `StartupError STORE_UNREACHABLE`                                                  | the same                                          | `StorageError STORAGE_FAILED`                              |
| `failed`       | `StartupError STORE_UNREACHABLE`                                                  | the same                                          | `StorageError STORAGE_FAILED`                              |
| `notFound`     | `create`: the instance serves its default. `manage`: a handle with no experiments | log `INSTANCE_REMOVED` if it was held             | an empty document, so a named experiment is `NOT_FOUND`    |
| `tooLarge`     | `StartupError INVALID_DOCUMENT`                                                   | log `DOCUMENT_REFUSED`, the last good copy serves | `ValidationError DOCUMENT_TOO_LARGE`, on a read or a write |
| `conflict`     | does not happen (no write)                                                        | does not happen                                   | `ConflictError CONFLICT`: read again and retry             |

`create` with `startup: 'serve-defaults'` resolves instead of rejecting. The CLI turns a `StartupError` or
`StorageError` into exit code 4 and a `CONFLICT` into 2.

## Worked example

```ts
import type { S3Client } from '@aws-sdk/client-s3'
import { s3 } from '@openchameleon/s3'

// A stand-in client, so this needs no AWS account: it prints what it is sent and answers as S3 would.
const client = {
  async send(command: { constructor: { name: string }; input: object }) {
    const shown = JSON.stringify(command.input, (k, v) => (k === 'Body' ? '<bytes>' : v))
    console.log(command.constructor.name, shown)
    if (command.constructor.name === 'ListObjectsV2Command') {
      const found = [{ Key: 'prod/paywall.json', ETag: '"v1"' }, { Key: 'prod/notes.txt' }]
      return { IsTruncated: false, Contents: found }
    }
    const answer = { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }
    throw Object.assign(new Error('refused'), answer)
  },
} as unknown as S3Client

const storage = s3({ bucket: 'my-experiments', prefix: 'prod', client })

console.log(await storage.list(''))
console.log(await storage.write('paywall.json', new TextEncoder().encode('{}'), '"v0"'))
```

Save it as `example.mts` in a project that has `@openchameleon/s3` installed and run it with Node 24 or later, which runs
TypeScript directly (`node example.mts`). It prints this: `notes.txt` is not an instance document, so the listing drops it, and
the write names a version that is no longer current.

```text
ListObjectsV2Command {"Bucket":"my-experiments","Prefix":"prod/"}
{ ok: true, entries: [ { key: 'paywall.json', version: '"v1"' } ] }
PutObjectCommand {"Bucket":"my-experiments","Key":"prod/paywall.json","Body":"<bytes>","ContentLength":2,"IfMatch":"\"v0\""}
{ ok: false, kind: 'conflict' }
```
