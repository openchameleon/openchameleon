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

`onExposure` is called when a user is put in a variation and shown it, so your team can send it to
its analytics. The library does not drop repeats, so the volume follows calls, not users.

## Measured

The second table is over a local folder, so a start or a refresh against a bucket adds the network.
The payloads are the bench's own (40 items each, a Spanish overlay); larger ones use more memory.

<!-- bench:begin (written by scripts/bench.mjs) -->

Measured on 2026-12-26 at commit `54cf71c`, Node 24.22.3, Apple M3 Pro, one core, in memory.

| `getVariation` calls per second | 1 instance | 250 instances |
| ------------------------------- | ---------: | ------------: |
| a live experiment               |  4,279,280 |     2,872,426 |
| with a locale                   |    466,068 |       423,627 |
| an id that is not ASCII         |  1,157,584 |       978,036 |
| no `onExposure`                 |  6,737,687 |     4,343,139 |
| no live experiment              |  2,665,170 |     2,303,200 |
| an invalid id                   |  4,568,600 |     2,965,732 |
| a forced view                   | 15,255,239 |     5,509,684 |

| With 250 instances                    | Measured |
| ------------------------------------- | -------: |
| Start: `create()` over a local folder |    71 ms |
| One refresh with nothing changed      |  35.8 ms |
| Heap held per instance                |    41 KB |

<!-- bench:end -->

## Derived

- **CPU.** At 2 million calls a second on a core, a server that calls `getVariation` 1,000 times a
  second spends 0.05 % of one core in it.
- **Users.** A billion different ids leave the library's memory where it was.
- **Exposures.** One event for a 36-character id is about 400 bytes as JSON, so a billion assigned
  calls is about 400 GB sent to your analytics, before any compression or your own dropping of
  repeats by `exposureKey`.

## What the bucket requests cost

Each server refreshes on its own timer, 30 seconds by default. A refresh is one `ListObjectsV2`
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

## Limits

| Limit                                         | Value                       | When it is passed                                |
| --------------------------------------------- | --------------------------- | ------------------------------------------------ |
| one document                                  | 1,048,576 bytes (an option) | the document is refused                          |
| payload values across the locales of one file | 500,000                     | the document is refused                          |
| an id                                         | 256 UTF-8 bytes             | the default is served and `INVALID_ID` is logged |
| a locale string                               | 35 characters               | the arm's base payload is served                 |
| live experiments                              | one per instance            | activating another is refused                    |
| document reads at once, per server            | 8                           | the rest wait                                    |

A refused document leaves a server that holds an earlier copy serving that copy. The
[runtime README](../packages/openchameleon/src/runtime/README.md) says what each case logs.
