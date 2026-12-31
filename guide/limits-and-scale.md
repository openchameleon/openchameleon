# Limits and scale

What grows when your traffic and your fleet grow, what was measured, and what the bucket requests
cost.

**Scope:** the library and the S3 adapter's requests. Your analytics pipeline, which receives the
exposures, is yours.
**Status:** figures are labelled: **measured** (a run on one machine), **derived** (arithmetic from a
stated input) or **priced** (a published price, with its date).

## Table of contents

- [What grows with what](#what-grows-with-what)
- [Measured](#measured)
- [Derived](#derived)
- [What the bucket requests cost](#what-the-bucket-requests-cost)
- [All instances, or only some](#all-instances-or-only-some)
- [Change running servers to hold only some](#change-running-servers-to-hold-only-some)
- [Limits](#limits)

## What grows with what

```text
 users       ─► nothing is stored per user: an id is hashed and forgotten
 requests    ─► CPU on your servers only; no call leaves the process
 servers     ─► bucket requests: each server lists and reads for itself
 instances   ─► memory, startup reads, refresh work
 payloads    ─► memory and bytes read; multiplied by locales
 exposures   ─► one call to onExposure per assigned call: your analytics volume
```

Nothing is stored per id, so memory does not depend on how many different ids there are.

`onExposure` is called when a user is put in a variation and shown it, so your team can send it to
its analytics. The library does not drop repeats, so the volume follows calls, not users.

## Measured

The second table is over a local folder, so a start or a refresh against a bucket adds the network.
The payloads are the bench's own (40 items each, a Spanish overlay); larger ones use more memory. Ids are 36 ASCII characters, and those of
the row that is not ASCII are 46 characters (47 UTF-8 bytes).

<!-- bench:begin (written by scripts/bench.mjs) -->

Measured on 2026-12-30, Node 24.22.3, Apple M3 Pro, one core, in memory.

| Calls per second                | 1 instance | 250 instances |
| ------------------------------- | ---------: | ------------: |
| a live experiment               |  4,080,229 |     2,875,740 |
| with a locale                   |    442,134 |       409,089 |
| an id that is not ASCII         |  1,151,438 |     1,005,029 |
| no `onExposure`                 |  6,149,384 |     4,391,229 |
| no live experiment              |  2,609,044 |     2,386,515 |
| an invalid id                   |  4,251,844 |     2,852,014 |
| a forced view                   | 12,495,054 |     6,052,277 |
| `peekVariation`, never recorded |  2,921,597 |     2,161,839 |

| With 250 instances                    | Measured |
| ------------------------------------- | -------: |
| Start: `create()` over a local folder |    73 ms |
| One refresh with nothing changed      |  35.2 ms |
| Heap held per instance                |    48 KB |

<!-- bench:end -->

## Derived

- **CPU.** At the table's rates over 250 instances, a server that calls `getVariation` 1,000 times a
  second for a live experiment spends about 0.03 % of one core in it, and about 0.24 % with a locale on
  every call.
- **Exposures.** One event for a 36-character id is about 400 bytes as JSON, so a billion assigned
  calls is about 400 GB sent to your analytics, before any compression or your own dropping of
  repeats by `exposureKey`.

## What the bucket requests cost

Each server refreshes on its own timer, 30 seconds by default. Without the [`instances` option](#all-instances-or-only-some), a refresh is one `ListObjectsV2`
request for up to 1,000 objects, then one `GetObject` for each document that changed. A start is the
same listing and one read per document.

```text
 per server, per 30-day month (derived)
   2,592,000 s / 30 s                 = 86,400 listings
   250 instances, one start           = 1 listing + 250 reads
```

**Priced:** Amazon S3 Standard in US East (N. Virginia) charges $0.005 per 1,000 `LIST` requests and
$0.0004 per 1,000 `GET` requests, from the
[AWS price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json)
published 2026-12-14 and read on 2026-12-25. Prices differ by region and change.

Worked example (derived): 100 servers, 250 instances, ten document changes a month.

```text
 listings   100 × 86,400 = 8,640,000       × $0.005  / 1,000 = $43.20
 reads      100 × 10 changes = 1,000       × $0.0004 / 1,000 = $0.0004
 starts     each: 1 listing + 250 reads    × 100 servers      = $0.011
 total      about $43.21 a month, $0.43 per server
```

Storage and data transfer are not counted. A longer `refreshIntervalMs` lowers the listings in
proportion and delays a change by as much.

## All instances, or only some

By default a server holds every instance in its store. With the [`instances` option](../packages/openchameleon/README.md#hold-only-some-instances) it holds the ones it
names, reads each at every refresh (an unchanged one sends no bytes) and never lists the store.

```text
Figure: one server, a 30-day month, a refresh every 30 s = 86,400 refreshes (derived, at the prices above)

                                     at each refresh          requests a month      cost       read at a start
 everything, 250 instances           1 listing                   86,400 listings    $0.43            250
 everything, 6,000 instances         6 listings, 1,000 each     518,400 listings    $2.59          6,000
 3 of 6,000                          3 reads                    259,200 reads       $0.10              3
 15 of 6,000                         15 reads                 1,296,000 reads       $0.52             15
 250 of 6,000                        250 reads               21,600,000 reads       $8.64            250
```

A listing of up to 1,000 keys costs as much as 12.5 reads. So:

- **Hold everything** when a server needs more than about a dozen instances for each 1,000 in the store.
- **Name them** when it needs fewer.
- **When some servers need many and some a few**, do not mix the two in one place: give the instances that come and go, such as campaigns, a prefix of their own. The servers
  of the product hold everything under theirs, and whatever sends the campaigns holds only the ones being sent.

[`refreshInstance`](../packages/openchameleon/README.md#read-one-instance-now-refreshinstance) is extra: one read, or none
when it is given the `configVersion` the server holds already.

Memory follows what is held, in both cases. On the file adapter nothing is priced, and an unchanged file is still read from the disk to compare it.

## Change running servers to hold only some

For servers that run today without the option, and need a few of many instances.

```text
 expected (the plan)

 1 does it pay? ─► 2 list the names ─► 3 change the code ─► 4 one server, watch ─► 5 all servers
                                                                  │
                                                                  └─► wrong? release without the option
```

1. **Check that it pays** with [the table above](#all-instances-or-only-some): a server needs fewer than about a dozen
   instances for each 1,000 in the store.
2. **List the names your application uses.** The library keeps no such list. `openchameleon list` shows what is in the
   store, not what is used. Search your code for `getInstance` and for listings and management on a running object
   (`chameleon.manage`). For names built while the application runs, take them from where it gets them, such as your
   campaign table. The `instance` field of your recent exposures is a cross-check, but it shows only instances that had a
   live experiment and users.
3. **Change the code.** Pass `instances` to `create()`. For names that come and go, call `refreshInstance` before the
   first use and `releaseInstance` after a time without use
   ([one instance for each campaign](usage.md#one-instance-for-each-campaign)). Four things behave differently:
   - A name you leave out gets the default and records nothing, also when its experiment is live.
   - A new instance in the store is no longer picked up by itself.
   - A broken document that this server does not hold is no longer reported.
   - `getAllInstances()`, `getActiveInstances()`, `status()` and the listings of `chameleon.manage` speak only about the
     instances held. An admin page that lists everything needs the command line or `OpenChameleon.manage` per name.

   The servers still need `s3:ListBucket` and `s3:GetObject`. First
   [check what a missing document answers](../packages/s3/README.md#permissions) with their role: with 403 instead of 404, a
   server does not start when a named instance has no document yet.

4. **Release to one server first** and leave it through a full cycle of your traffic, rare pages and jobs included:

   | Look at                        | What it tells you                                                                                                                                                                                                   |
   | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `INSTANCE_NOT_LOADED` (warn)   | a name is used and not held: add it. Said when a default is served for it, once per instance, so a quiet path says nothing                                                                                          |
   | `INSTANCE_NOT_FOUND` (info)    | a name has no document: expected before its first experiment, otherwise a typo                                                                                                                                      |
   | `STORE_EMPTY` (warn)           | none of the names has a document: typos, or the wrong bucket or prefix. With `instances: []` it is not said at the start. Later, at level error: every document held is gone, and the last good copies keep serving |
   | `chameleon.status().instances` | what is held. Each `configVersion` equals that of a server that holds everything                                                                                                                                    |
   | exposures, per instance        | they arrive as before                                                                                                                                                                                               |

5. **Release to the rest.** What `ready` and a health check mean now is in
   [start and deploy](start-and-deploy.md#when-a-server-holds-only-some-instances).

**To go back,** release without the `instances` option and, in the same release, without every `releaseInstance` call:
without the option it throws a `TypeError`. First run `npx openchameleon list`: without the option every document is
read again, and one broken document that no server held makes `create()` reject. `refreshInstance` may stay. Nothing in the store changed.

## Limits

| Limit                                         | Value                       | When it is passed                                                       |
| --------------------------------------------- | --------------------------- | ----------------------------------------------------------------------- |
| one document                                  | 1,048,576 bytes (an option) | the document is refused                                                 |
| payload values across the locales of one file | 500,000 (an option)         | the document is refused; archived experiments do not count              |
| an id                                         | 256 UTF-8 bytes             | the default is served and `INVALID_ID` is logged                        |
| a locale string                               | 35 characters               | requested: the arm's base payload is served; stored or written: refused |
| live experiments                              | one per instance            | activating another is refused                                           |
| document reads at once, per server            | 8                           | the rest wait                                                           |

The two options are `maxDocumentBytes` and `maxLocaleValues`. A payload value is an object member or an
array element of an arm's payload, at any depth; each counts once for every locale overlay of that arm
that has keys. Give every server and tool on one store the same values. The `openchameleon` command uses
the defaults. So once an application raises `maxLocaleValues` and a document grows past 500,000, the
command can no longer read that instance, and a change such as `deactivate` has to be made from code.

Measured on an Apple M3 Pro: one file with 5 arms, 60 languages and 1,600 values per arm, 480,000 in all,
loads in about 80 ms and keeps about 22 MB per server.

A refused document leaves a server that holds an earlier copy serving that copy. The
[runtime README](../packages/openchameleon/src/runtime/README.md) says what each case logs.
