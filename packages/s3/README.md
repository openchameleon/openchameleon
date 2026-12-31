# @openchameleon/s3

The Amazon S3 storage adapter for [`openchameleon`](https://github.com/openchameleon/openchameleon): it
reads and writes the experiment configuration in a bucket you own, and sends a condition with every
write so two people changing the same instance cannot silently overwrite each other.

**Status:** released on npm. The behaviour below is what the code in this repository does.

## Install

```sh
npm install openchameleon @openchameleon/s3
```

Installing this package installs `@aws-sdk/client-s3` (AWS SDK for JavaScript v3). `openchameleon` is
a peer dependency: your app and this adapter share one copy. Nobody who uses another store carries
the AWS SDK.

## Table of contents

- [Use](#use)
- [Options](#options)
- [How it talks to S3](#how-it-talks-to-s3)
- [Permissions](#permissions)
- [Servers that hold only some instances](#servers-that-hold-only-some-instances)
- [ExpectedBucketOwner and HTTPS](#expectedbucketowner-and-https)
- [Conditional writes and S3-compatible stores](#conditional-writes-and-s3-compatible-stores)
- [What `init` checks](#what-init-checks)
- [Failures](#failures)
- [Reading a bucket the adapter does not own](#reading-a-bucket-the-adapter-does-not-own)
- [Worked example](#worked-example)
- [Tests, and running them against MinIO](#tests-and-running-them-against-minio)
- [Requirements and license](#requirements-and-license)

## Use

```ts
import { s3 } from '@openchameleon/s3'

const storage = s3({ bucket: 'my-experiments', prefix: 'prod' })
```

`s3()` returns a storage adapter (`IStorageAdapter` from `openchameleon/adapter-kit`). Pass it
wherever the library takes `storage`. Nothing is sent to AWS until a method is called, so importing
the package or creating the adapter makes no network call and needs no credentials.

## Options

| Option                | Type       | Meaning                                                                                                                                                                    |
| --------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bucket`              | `string`   | Required. The bucket that holds the configuration. The adapter never creates it.                                                                                           |
| `prefix`              | `string`   | Where in the bucket the documents live. `docs` and `docs/` mean the same. Default: the bucket root.                                                                        |
| `region`              | `string`   | The region for the client the adapter creates. Credentials come from the SDK's default chain.                                                                              |
| `endpoint`            | `string`   | The URL of an S3-compatible store (R2, MinIO, a local store). Path-style addressing; the region is `us-east-1` unless `region` is given. Cannot be combined with `client`. |
| `client`              | `S3Client` | A ready client: use it for credentials, a proxy or retries. Cannot be combined with `region` or `endpoint`.                                                                |
| `expectedBucketOwner` | `string`   | The account id that must own the bucket. Sent as `ExpectedBucketOwner` on every call.                                                                                      |

With neither `region`, `endpoint` nor `client`, the SDK's default chain decides the region and the credentials.
Passing `client` together with `region` or `endpoint` throws a `TypeError` when `s3()` is called; so does an empty
`bucket`, `region`, `endpoint` or `expectedBucketOwner`. The message names the options and nothing else.

`@aws-sdk/client-s3` is a dependency of this package (`^3.1179.0`), not of your app. An app that
passes `client` installs `@aws-sdk/client-s3` itself, at a version that range accepts, so the
`S3Client` it builds and the one the adapter expects are the same type.

**Timeouts.** The client the adapter creates (when you pass `region`, `endpoint` or neither) waits
3 seconds to open a connection and 10 seconds for a store to answer, per attempt: the request
timeout covers the wait for the answer to start, and the same 10 seconds is how long an open
connection may stay silent, so a body that stalls half way ends too. The SDK retries a failed call
twice more, so a store that never answers costs about 30 seconds, and one that stalls half way through its answer
about 40, before the call fails (measured against a local server). A client
you pass in has whatever timeouts you give it. The SDK sets none by default, so a stalled
connection waits until the operating system gives up. `throwOnRequestTimeout` is needed too: without
it the SDK only logs a warning when a request is over its `requestTimeout`.

```ts
import { S3Client } from '@aws-sdk/client-s3'
import { s3 } from '@openchameleon/s3'

const client = new S3Client({
  region: 'eu-west-1',
  requestHandler: {
    connectionTimeout: 3_000, // milliseconds
    requestTimeout: 10_000,
    socketTimeout: 10_000,
    throwOnRequestTimeout: true,
  },
})
const storage = s3({ bucket: 'experiments', client })
```

Any timeout reaches the adapter as `unreachable` (see [Failures](#failures)).

**A slow listing is not cancelled.** A refresh gives the store three refresh intervals (at least 30
seconds) to answer; past that, the refresh counts as a failed one and the last good copy keeps
serving. The adapter's listing, though, is not told to stop: it keeps asking for pages until the
last one arrives or a request fails, and its answer is then thrown away. Each of those pages is a
list request you pay for, and the next refresh starts a fresh listing, so for a while two listings
can be running at once. It matters only when a listing is slow enough to pass the deadline, for
example a prefix holding a very large number of keys over a slow link; keeping the documents under
a dedicated prefix or bucket keeps a listing short. A client you pass in with no timeouts has no
other limit on a stalled page.

**The adapter owns its prefix.** The library and the CLI give it bare keys, `paywall.json`, and it
stores them at `<prefix>paywall.json`; a listing comes back with the prefix taken off. With
`prefix: 'prod/'`, the library writes and reads `prod/paywall.json` and lists only under `prod/`,
and `s3({ bucket, prefix: 'prod/' })` is all the configuration the prefix needs.

```text
 library key        s3({ bucket, prefix: 'prod/' })        stored key
 paywall.json  ──►  prepends the prefix on read/write ──►  prod/paywall.json
 list('')      ──►  ListObjectsV2 Prefix=prod/         ──►  prod/a.json, prod/b.json
 a.json b.json ◄──  strips the prefix from each key    ◄──  (objects outside prod/ never appear)
```

The adapter only touches keys it owns: `<name>.json` for a valid instance name (lowercase letters,
digits, `_` and `-`), and the probe file `.openchameleon-init`, both relative to the prefix. A call
for any other key, including one that already carries the prefix (`prod/paywall.json` would be stored
at `prod/prod/paywall.json`, and is a nested key), answers `failed` without sending anything.

## How it talks to S3

```text
 read(key, { ifNoneMatch?, maxBytes })   GetObject  (+ IfNoneMatch)
 write(key, bytes, ifMatch?)             PutObject  with IfMatch: <version>, or IfNoneMatch: "*" for a new document
 list(prefix)                            ListObjectsV2 under <prefix><prefix argument>, every page, instance documents only
```

- **Versions** are the object's ETag, exactly as S3 returns it. They are only ever compared for
  equality; a read, a write and a listing give the same version for the same object.
- **read.** When `ifNoneMatch` equals the stored ETag, S3 answers 304 and the adapter answers
  `unchanged` with no bytes, before any size check: S3 answers 304 before any body, so a matching
  ETag answers `unchanged` even for an object over `maxBytes`. Otherwise the size cap is checked
  before the body is read: a declared
  `ContentLength` above `maxBytes` answers `tooLarge` and the body stream is destroyed unread. While
  reading, the bytes are counted too, and reading stops past `maxBytes`, in case the length was
  absent or wrong. A body that ends before its declared `ContentLength` was cut short in transit: the
  read answers `failed` and is tried again at the next refresh, instead of being judged as a
  document. A `maxBytes` that is not a positive whole number (`NaN`, zero, a negative, a
  fraction, `Infinity`) answers `failed` before any request is sent, since it would leave the read
  unbounded.
- **write.** Every write carries a condition, the probe file's included. A refused condition (412) or
  a competing write in flight (409) answers `conflict`. So does an `ifMatch` for a key that is not
  there. A body the store refuses for its size (`EntityTooLarge`, or a 413 from the store or a proxy)
  answers `tooLarge`. The new version is the ETag S3 returns.
- **list.** Checks that each page is a listing: a 200 answer that does not say whether it is
  truncated (an HTML page from a proxy, a wrong endpoint, a store that is not S3) answers `failed`,
  never an empty list. This assumes the store sends `IsTruncated` on every page, as S3, R2 and MinIO do; a
  compatible store that left it out would fail every listing. Follows every continuation token (1,000 keys per call), so a listing walks every key under the prefix: a dedicated prefix or bucket keeps it small. Keeps only top-level
  `<name>.json` keys with a valid name under the adapter's prefix, and returns them relative to it:
  nested keys, `.lock` files, other extensions, uppercase names, the probe file and objects outside
  the prefix (a sibling such as `prod-staging/`) are dropped.
- **Never deletes**, and never creates a bucket.

## Permissions

| Role                         | IAM actions on the bucket and prefix                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| request path (every server)  | `s3:GetObject` on `arn:aws:s3:::BUCKET/PREFIX/*`, `s3:ListBucket` on `arn:aws:s3:::BUCKET` with an `s3:prefix` condition of `PREFIX/*` |
| management (CLI, admin code) | the same, plus `s3:PutObject` on `arn:aws:s3:::BUCKET/PREFIX/*`                                                                        |

Servers only read and list; they never write. Nothing in OpenChameleon needs `s3:DeleteObject`, so do
not grant it. Creating the bucket is a separate, one-time setup role; create it private, versioned
and encrypted.

**Check what a missing document answers.** S3 says 404 for an object that does not exist to a role that may list the
bucket, and 403 to one that may not
([AWS](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)). The library needs the 404: the first
experiment of a new instance, an import and a [named instance](#servers-that-hold-only-some-instances) all read a
document that may not be there yet. AWS does not document how it counts a permission to list that has an `s3:prefix`
condition, so ask your own bucket, once, with each role. The first command asks for a file that is there (`openchameleon
init` writes it): it must succeed, since a mistyped bucket can answer `404` too. The second asks for one that is not:

```sh
aws s3api head-object --bucket BUCKET --key PREFIX/.openchameleon-init
aws s3api head-object --bucket BUCKET --key PREFIX/no-such-document.json
```

`404` (`Not Found`) from the second is right. With `403` (`Forbidden`), check `s3:ListBucket` first; if it is granted with the
condition, grant it on the bucket without one. That role can then list every key of the bucket, so give the documents
a bucket of their own.

## Servers that hold only some instances

With the library's [`instances` option](../openchameleon/README.md#hold-only-some-instances) a server never lists
the bucket. At each refresh, and in `refreshInstance`, it sends one `GetObject` per instance with the version it
holds as `IfNoneMatch`. An unchanged document comes back as a 304 with no body.

```text
Figure: the requests of one refresh (expected)

 every instance (default)     ListObjectsV2 ─► GetObject for each new or changed document
 instances: ['a', 'b']        GetObject a, IfNoneMatch ─► 304 · GetObject b, IfNoneMatch ─► 304
```

The permissions are the same, `s3:ListBucket` included, although nothing is listed. Without it S3 answers 403,
not 404, for an object that does not exist ([check yours](#permissions)). The adapter reports that as `accessDenied`: `create()` rejects with
`STORE_ACCESS_DENIED` for a named instance that has no document yet, and `refreshInstance` rejects with
`STORAGE_FAILED` instead of resolving to `null`.

Which way costs less depends on how many instances a server needs out of how many the bucket holds:
[all instances, or only some](../../guide/limits-and-scale.md#all-instances-or-only-some).

## ExpectedBucketOwner and HTTPS

Set `expectedBucketOwner` to your account id. S3 then refuses any call whose bucket is owned by
another account, so a typo or a bucket name someone else registers can never receive your
configuration or serve yours. Use HTTPS: the SDK's default endpoints are HTTPS, and for a custom
endpoint you pass `endpoint` (or your own `client`), so use an `https://` URL for anything that is not on
your own machine.

## Conditional writes and S3-compatible stores

Management writes are safe only when the store enforces `If-Match` and `If-None-Match: *` on writes.
These stores document that support (from their own pages, checked 2026-11-25): AWS S3, Cloudflare
R2, MinIO, OVHcloud, Scaleway, Selectel and CoreWeave. For any of them, pass `endpoint` (the store's
URL; the adapter then uses path-style addressing), or your own `client` for other settings.

A store that accepts a write while ignoring the condition would let two writes at the same moment
lose one. Serving is never affected, but run `init` (below) to prove your store before relying on it.

## What `init` checks

`openchameleon init` runs the stale-write probe once against your bucket. It writes only the probe
file `.openchameleon-init` under the prefix, never an instance document: it writes it with its
current version (must succeed and give a new version), then writes again with the version just
superseded (must be refused as `conflict`). The probe file stays in the prefix, so no delete
permission is needed, and servers ignore it. If the second write is accepted, the store ignores the
condition and `init` reports it. You can run the same check from code:

```ts
import { s3 } from '@openchameleon/s3'
import { probeStaleWrite } from 'openchameleon/testing'

const storage = s3({ bucket: 'experiments', prefix: 'prod', region: 'eu-west-1' })
const result = await probeStaleWrite(storage)
if (!result.ok) console.error(result.problem, result.reason)
```

## Failures

The adapter never throws from a method; every outcome is a result with one failure kind, decided
from the SDK error's name, its HTTP status and any connection code. Nothing from the error (no key,
bucket name, ETag or message) is passed on. What a user sees depends on what the library does with
the kind:

| Kind           | When                                                                                                                                                                                       | Seen as                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `notFound`     | a read of a key that does not exist                                                                                                                                                        | the instance's default, or `NOT_FOUND` from a management read                                                                            |
| `conflict`     | a write whose condition failed: stale version (412), a competing write (409), a missing key for `ifMatch`, or a create over an existing key                                                | `CONFLICT`; re-read and retry                                                                                                            |
| `accessDenied` | 401 or 403, `AccessDenied`, no credentials found, an invalid or expired key or token, a bucket owned by another account                                                                    | `STORE_ACCESS_DENIED` at startup; after it `STORAGE_FAILED` from a management call or `refreshInstance`, `REFRESH_FAILED` from a refresh |
| `unreachable`  | `NoSuchBucket`, a bucket in another region (`PermanentRedirect`, `AuthorizationHeaderMalformed`), DNS, refused or reset connections, timeouts                                              | `STORE_UNREACHABLE` at startup; after it `STORAGE_FAILED` from a management call, `REFRESH_FAILED` from a refresh                        |
| `tooLarge`     | a read of an object larger than `maxBytes` (declared or counted), or a write the store refuses for its size (`EntityTooLarge`, or a 413 from the store or a proxy)                         | `DOCUMENT_TOO_LARGE`, `INVALID_DOCUMENT` or `DOCUMENT_REFUSED`                                                                           |
| `failed`       | anything else: a 5xx or throttling answer, a response with no ETag, a malformed listing, a key the adapter does not own, a `maxBytes` that is not a positive whole number, anything thrown | `STORE_UNREACHABLE` at startup; after it `STORAGE_FAILED` from a management call, `REFRESH_FAILED` from a refresh                        |

A missing bucket and a wrong region are both reported as `unreachable`: the adapter treats S3's
`NoSuchBucket`, `PermanentRedirect` and `AuthorizationHeaderMalformed` answers that way. Those names
come from S3's documentation and have not been checked against real S3. Check the region and the
bucket name first.

## Reading a bucket the adapter does not own

The adapter only touches the keys of OpenChameleon's own documents (`<name>.json` at its root), so it
cannot list or read a bucket laid out another way, such as the one the earlier `aws-chameleon`
library kept (`<instance>/index.json`, one folder per instance). `s3Reader()` is for a tool that has to
look at such a bucket, for example one that moves it over. It takes the same options as `s3()` and
returns two read-only methods; it sends `ListObjectsV2` and `GetObject` and nothing else, so it cannot
change the bucket.

```ts
import { s3Reader } from '@openchameleon/s3'

const reader = s3Reader({ bucket: 'old-experiments', prefix: 'prod' })
const listed = await reader.list() // { ok: true, keys: ['paywall/index.json', ...] } or { ok: false, kind }
const read = await reader.read('paywall/index.json', 1024 * 1024) // { ok: true, bytes } or { ok: false, kind }
```

- **`list()`** returns every key under the prefix, nested ones included and relative to it, from a
  complete listing (every page is followed; a page that is not a listing answers `failed`).
- **`read(key, maxBytes)`** returns the object's bytes. A declared length over `maxBytes`, or bytes that
  outgrow it, answer `tooLarge` and the body is destroyed; bytes that end before the declared length
  answer `failed`; a `maxBytes` that is not a positive whole
  number answers `failed` before any request.
- Every outcome is a result, never a throw, with the failure kinds of [Failures](#failures)
  (`notFound`, `tooLarge`, `accessDenied`, `unreachable`, `failed`), decided the same way and holding
  nothing from the error. It needs `s3:GetObject` and `s3:ListBucket`, like a server.

## Worked example

```ts
import { S3Client } from '@aws-sdk/client-s3'
import { s3 } from '@openchameleon/s3'

// A private bucket in eu-west-1 whose owner must be account 111122223333.
const storage = s3({
  bucket: 'acme-experiments',
  prefix: 'prod',
  region: 'eu-west-1',
  expectedBucketOwner: '111122223333',
})

// The same against MinIO on your own machine.
const local = s3({
  bucket: 'experiments',
  client: new S3Client({
    region: 'us-east-1',
    endpoint: 'http://localhost:9000',
    forcePathStyle: true,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local-secret' },
  }),
})

// Keys are relative to the adapter's prefix: list('') lists everything under prod/.
const listing = await storage.list('')
if (listing.ok) for (const entry of listing.entries) console.log(entry.key, entry.version)
```

## Tests, and running them against MinIO

`pnpm check` runs the shared adapter conformance suite (from `openchameleon/testing`) over this
adapter and a hand-written in-memory S3 client, which refuses what S3 refuses (a stale `If-Match`, a
create over an existing key, a conditional write to a missing key). The package's own tests cover
what the suite cannot: the listing filters, pagination over three pages, foreign keys, the size cap
with a body that is never read, a lying `ContentLength`, `ExpectedBucketOwner` on every call, and
each failure kind from a crafted SDK error.

To run the same suite against a real S3-compatible store, from the repository root:

```sh
pnpm test:s3:minio
```

It builds the packages, starts a throwaway MinIO in Docker on a random local port with random
credentials, creates a bucket, runs the suite and the probe (each check on its own prefix), and
always removes the container. Docker must already be running; the script
never starts it and says so if it is not.

The image is Chainguard's build of MinIO, pinned by digest (`RELEASE.2026-12-21T00-09-29Z`); set
`MINIO_IMAGE` to use another. CI runs the same script on every pull request that changes a package. What has been run so far
is in [the script's README](scripts/README.md).

## Requirements and license

Node.js 22 or later. The package ships ESM and CommonJS builds, each with its own types.

Apache-2.0. See `LICENSE` and `NOTICE`.
