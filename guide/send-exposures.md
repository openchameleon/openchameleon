# Send exposures

> **Purpose:** get every exposure from your server to your analytics or your database: safely, in batches, and without slowing a request.
> **Scope:** the function you pass as `onExposure`. The examples name no product: a file, an HTTP address and a table fit most of them.
> **Status:** living. The sender and the two destinations below are run by this repository's tests, taken from this page as they stand.

## Table of contents

- [What the library does, and what is yours](#what-the-library-does-and-what-is-yours)
- [Choose](#choose)
- [The code](#the-code)
  - [On your own machine](#on-your-own-machine)
  - [The sender](#the-sender)
  - [To an HTTP address](#to-an-http-address)
  - [To a table](#to-a-table)
- [Put it together](#put-it-together)
- [What can get lost](#what-can-get-lost)
- [Checklist](#checklist)

## What the library does, and what is yours

`onExposure` is called when a user is put in a variation and shown it, so you can send it to your analytics. The library sends nothing
itself, keeps no queue and tries nothing again: that keeps it fast and leaves the destination to you.

```text
Figure: who does what (expected)

 the library                       your code                                        the other side
 getVariation(id) ─► onExposure ─► sender.add(event) ─► waits in memory ─► send ─► your analytics or table
                     in the request, no waiting         a batch every 2 seconds     drops repeats
```

An id put in an arm records one exposure, unless the code asked to look first; then the exposure is
recorded by the function, or sent from the data, that came with the answer.
Those are `record()` and `exposure` of `peekVariation` ([Look now, record later](usage.md#look-now-record-later)).
`onExposure` is called for every `getVariation` that puts an id in an arm, and for the first
`record()` of a peek that did. A user who opens ten pages gives ten events, all with the same `exposureKey`.
That is expected: count unique users per variation, or let the table drop the repeats, as [below](#to-a-table).

## Choose

| You have                                   | Use                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| your own machine, a first try              | [a file or the console](#on-your-own-machine)                                                         |
| an analytics client that has its own queue | call it in `onExposure` and nothing else: `onExposure: (event) => analytics.track('exposure', event)` |
| an HTTP address that takes events          | [the sender](#the-sender) with [HTTP](#to-an-http-address)                                            |
| a database or a warehouse                  | [the sender](#the-sender) with [a table](#to-a-table)                                                 |

Many analytics clients do have a queue. Look for "batch" or "flush" in its documentation before you add a second one, and
[close it at shutdown](#put-it-together) as you would close the sender.

## The code

### On your own machine

One line of JSON for each exposure. `tail -f exposures.ndjson` shows them as you click:

```ts
import { appendFile } from 'node:fs/promises'
import { OpenChameleon, file } from 'openchameleon'

export const chameleon = await OpenChameleon.create({
  storage: file({ dir: './experiments' }),
  onExposure: (event) => appendFile('exposures.ndjson', JSON.stringify(event) + '\n'),
})
```

### The sender

It keeps the events in memory, sends them in batches every two seconds, tries a failed batch again, and never holds more than you allow. Copy it into your
project; it is yours to change.

```ts
import type { ExposureEvent } from 'openchameleon'

export interface SenderOptions {
  /** Sends one batch. Resolves when the other side has it; rejects when it is worth trying again. */
  readonly send: (events: readonly ExposureEvent[]) => Promise<void>
  /** The most events in one batch. */
  readonly size?: number
  /** How often the waiting events are sent. */
  readonly everyMs?: number
  /** The most events held in memory. Over it the oldest go, and `warn` says how many. */
  readonly keep?: number
  readonly warn?: (
    message: string,
    fields: { waiting: number; dropped: number; reason?: string },
  ) => void
}

/** What failed: a code or a name, never the message, since a database can put your user's id in it. */
function nameOf(error: unknown): string {
  type Failure = { code?: unknown; name?: unknown; cause?: { code?: unknown } }
  const { code, name, cause } = (error ?? {}) as Failure
  return String(cause?.code ?? (typeof code === 'string' ? code : name))
}

export function exposureSender(options: SenderOptions) {
  const { send, size = 100, everyMs = 2_000, keep = 10_000, warn = console.warn } = options
  const waiting: ExposureEvent[] = []
  let dropped = 0
  let reason: string | undefined
  let sending: Promise<void> | undefined
  let closed = false

  const makeRoom = (): void => {
    if (waiting.length <= keep) return
    // A hundredth more than needed: taking one at a time off the front of a long list is slow.
    dropped += waiting.splice(0, waiting.length - keep + Math.floor(keep / 100)).length
  }

  /** Says that something is wrong, for as long as it is. */
  const report = (): void => {
    if (dropped === 0 && reason === undefined) return
    try {
      warn('exposures were not sent', { waiting: waiting.length, dropped, reason })
    } catch {
      // A broken logger must not end the process.
    }
    dropped = 0
  }

  /** Sends what waits now. What arrives meanwhile waits for the next time, so this always ends. */
  async function sendWaiting(): Promise<void> {
    for (let batches = Math.ceil(waiting.length / size); batches > 0; batches -= 1) {
      const batch = waiting.splice(0, size)
      try {
        await send(batch)
        reason = undefined
      } catch (error) {
        reason = nameOf(error)
        // Back to the front. The other batches would most likely fail too.
        waiting.unshift(...batch)
        makeRoom()
        return
      }
    }
  }

  /** One at a time: a slow batch is not overtaken by the next tick. */
  function flush(): Promise<void> {
    sending ??= sendWaiting().finally(() => (sending = undefined))
    return sending
  }

  let ticks = 0
  const timer = setInterval(() => {
    ticks += 1
    // Once a minute is enough to raise an alarm.
    if (ticks % Math.ceil(60_000 / everyMs) === 0) report()
    void flush()
  }, everyMs)
  timer.unref()

  return {
    /** For `onExposure`: it only puts the event in the list, so a request never waits for it. */
    add(event: ExposureEvent): void {
      if (closed) {
        dropped += 1
        report()
        return
      }
      waiting.push(event)
      makeRoom()
    },
    /** For shutdown: tries everything that waits once more, says what is left, and stops. */
    async close(): Promise<void> {
      clearInterval(timer)
      closed = true
      await sending
      await flush()
      report()
    },
  }
}
```

**What `send` must do.** Resolve only when the other side has the batch. Reject only when trying again can help: a batch that is refused for what is in it
would hold back all the others. And give up by itself after some seconds: while one `send` hangs, nothing else is sent.

### To an HTTP address

```ts
import type { ExposureEvent } from 'openchameleon'

const COLLECTOR = process.env.EXPOSURES_URL ?? 'http://localhost:8080/exposures'

/** The answers that say the batch itself is wrong. Trying again would not change them. */
const REFUSED = [400, 413, 422]

export async function sendToCollector(events: readonly ExposureEvent[]): Promise<void> {
  const response = await fetch(COLLECTOR, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(events),
    signal: AbortSignal.timeout(5_000),
    // Followed, a 301 or 302 becomes a GET without the events, and its 200 would look like success.
    redirect: 'error',
  })
  await response.arrayBuffer() // read to the end, so the connection can be used again
  if (response.ok) return
  if (REFUSED.includes(response.status)) {
    console.error('the collector refused exposures', {
      status: response.status,
      count: events.length,
    })
    return
  }
  // Busy, broken, or set up wrongly (a key that expired, a wrong path): it can be put right.
  throw Object.assign(new Error('the collector did not take the exposures'), {
    code: `HTTP ${response.status}`,
  })
}
```

A request that timed out may still have arrived, and is then sent twice. So the other side must drop repeats, which `exposureKey` is for.

### To a table

One row for each user in each variation, however often they came. These four columns together are the `exposureKey`, so they are the primary key and the
database drops the repeats. [Results you can trust](trustworthy-results.md) counts from this table.

```sql
CREATE TABLE exposures (
  instance          VARCHAR(64)  NOT NULL,
  experiment        VARCHAR(64)  NOT NULL,
  variation         VARCHAR(64)  NOT NULL,
  unit_id           VARCHAR(256) NOT NULL,  -- the id you gave getVariation, as text
  unit              TEXT         NOT NULL,  -- what the id identifies: 'user' by default
  revision          INTEGER      NOT NULL,  -- which version of the payloads the first event had
  config_version    CHAR(64)     NOT NULL,  -- the exact stored document that decided it
  algorithm_version INTEGER      NOT NULL,
  first_seen        TIMESTAMP    NOT NULL,  -- UTC, of the first event to arrive (PostgreSQL: TIMESTAMPTZ)
  PRIMARY KEY (instance, experiment, variation, unit_id)
);
```

```ts
import type { ExposureEvent } from 'openchameleon'

declare const db: { query(sql: string, values: readonly unknown[]): Promise<unknown> }

export async function sendToTable(events: readonly ExposureEvent[]): Promise<void> {
  // Some databases take no zero byte in a text, and one such id would hold back every other event.
  const storable = events.filter((event) => !event.unitId.includes('\0'))
  if (storable.length === 0) return
  const rows = storable.map((event) => [
    event.instance,
    event.experiment,
    event.variation,
    event.unitId,
    event.unit,
    event.revision,
    event.configVersion,
    event.algorithmVersion,
    event.timestamp,
  ])
  const marks = rows.map((row) => `(${row.map(() => '?').join(', ')})`).join(', ')
  await db.query(
    `INSERT INTO exposures (instance, experiment, variation, unit_id, unit, revision,
       config_version, algorithm_version, first_seen)
     VALUES ${marks}
     ON CONFLICT DO NOTHING`,
    rows.flat(),
  )
}
```

Before you copy it, look at these in your own database:

- **Skipping a row that is there.** `ON CONFLICT DO NOTHING` is PostgreSQL's and SQLite's way; others have a word of their own.
- **Placeholders.** PostgreSQL writes `$1, $2, …` in place of `?`.
- **Upper and lower case.** MySQL and some others treat `Ann` and `ann` as the same text unless told otherwise, and two users would share a row. Give `unit_id` a
  binary collation there.
- **How many values one statement takes.** Keep `size` under a few thousand events, or every batch fails.
- **No primary keys,** as in some warehouses: every event becomes a row. Count unique `unit_id`.

Do not use the name of an experiment again for a new one: the table would take its users for the old ones.

## Put it together

```ts
import type { Server } from 'node:http'
import { OpenChameleon, type ExposureEvent } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

// The two functions from above, in your own files.
declare function exposureSender(options: {
  send: (events: readonly ExposureEvent[]) => Promise<void>
}): { add(event: ExposureEvent): void; close(): Promise<void> }
declare function sendToCollector(events: readonly ExposureEvent[]): Promise<void>
declare const app: { listen(port: number): Server }

const sender = exposureSender({ send: sendToCollector })

const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: (event) => sender.add(event),
})
const server = app.listen(3000)

process.once('SIGTERM', () => {
  // First no new requests, then no new exposures, then send what is left.
  server.close(async () => {
    await chameleon.close()
    await sender.close()
    process.exit(0)
  })
  // A client that keeps its connection busy, or a stream, would hold the server open for ever.
  setTimeout(() => server.closeAllConnections(), 10_000).unref()
})
```

Your platform waits only so long before it kills the process, often 30 seconds. The ten seconds above and two `send`s must fit into that:
the one under way and the last try. A script or a job calls `sender.close()` before it ends: its timer does not keep a process alive.

Decide in `onExposure`, before `sender.add`, what is not counted: [staff and test accounts](usage.md#do-not-count-staff-and-test-accounts), or a user who has not
agreed to analytics.

## What can get lost

| What happens                                                                 | What is lost                                                                                                   | How you know                                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| the other side is down, or too slow                                          | nothing, until `keep` events wait; then the oldest                                                             | `exposures were not sent` once a minute, with `waiting`, `dropped` and the `reason` |
| it refuses a batch for what is in it                                         | that batch                                                                                                     | your own error line, with the status and the count                                  |
| an id holds a zero byte                                                      | that event, with a table                                                                                       | nothing; such an id is a mistake in your code                                       |
| the server stops with `SIGTERM`                                              | nothing, if the last send succeeds                                                                             | the same warning when it does not                                                   |
| the process ends another way: a crash, a kill, Ctrl-C, a script that is done | what waited and what was being sent: about two seconds of exposures, more while the other side is slow or down | nothing in this process; the split check below                                      |
| `onExposure` itself throws                                                   | that event                                                                                                     | the library logs `ON_EXPOSURE_FAILED`                                               |

A lost exposure is recorded again the next time that user is served. What must not happen is losing more from one arm than from another, which looks like a
result. [The split check](trustworthy-results.md#check-the-split-first) finds that.

**How much memory.** An event with a short id is a few hundred bytes, so the default of 10,000 waiting events is a few megabytes. Raise `keep` for an outage you
want to outlast: at 200 exposures a second, 10,000 is 50 seconds. It also holds what arrives between two sends, however fast they are, so the defaults carry about
5,000 exposures a second from one process.

## Checklist

- [ ] `onExposure` only hands the event over. Nothing in it waits, and nothing in it is slow.
- [ ] `send` resolves only when the other side has the batch, rejects only when trying again can help, and gives up by itself after some seconds.
- [ ] Repeats are dropped, by the table's key or by counting unique users.
- [ ] `sender.close()` runs at shutdown, after `chameleon.close()`, and before the platform's time is up. You tried it with a busy connection open.
- [ ] `exposures were not sent` and `ON_EXPOSURE_FAILED` reach somebody.
- [ ] No line you log contains an event: `unitId` is your user's id.
