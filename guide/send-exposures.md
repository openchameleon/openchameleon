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

It is called for **every** `getVariation` that puts an id in an arm. A user who opens ten pages gives ten events, all with the same `exposureKey`.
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
  readonly warn?: (message: string, fields: { waiting: number; dropped: number }) => void
}

export function exposureSender(options: SenderOptions) {
  const { send, size = 100, everyMs = 2_000, keep = 10_000, warn = console.warn } = options
  const waiting: ExposureEvent[] = []
  let dropped = 0
  let sending: Promise<void> | undefined

  const makeRoom = (): void => {
    if (waiting.length > keep) dropped += waiting.splice(0, waiting.length - keep).length
  }

  async function sendAll(): Promise<void> {
    while (waiting.length > 0) {
      const batch = waiting.splice(0, size)
      try {
        await send(batch)
      } catch {
        // Back to the front, for the next time. The rest would most likely fail too.
        waiting.unshift(...batch)
        makeRoom()
        break
      }
    }
    if (waiting.length > 0 || dropped > 0) {
      warn('exposures were not sent', { waiting: waiting.length, dropped })
      dropped = 0
    }
  }

  /** One at a time: a slow batch is not overtaken by the next tick. */
  function flush(): Promise<void> {
    sending ??= sendAll().finally(() => (sending = undefined))
    return sending
  }

  const timer = setInterval(() => void flush(), everyMs)
  timer.unref()

  return {
    /** For `onExposure`: it only puts the event in the list, so a request never waits for it. */
    add(event: ExposureEvent): void {
      waiting.push(event)
      makeRoom()
    },
    /** For shutdown: finishes a send under way, or tries what is waiting once, and stops. */
    async close(): Promise<void> {
      clearInterval(timer)
      await flush()
    },
  }
}
```

### To an HTTP address

```ts
import type { ExposureEvent } from 'openchameleon'

const COLLECTOR = process.env.EXPOSURES_URL ?? 'http://localhost:8080/exposures'

export async function sendToCollector(events: readonly ExposureEvent[]): Promise<void> {
  const response = await fetch(COLLECTOR, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(events),
    signal: AbortSignal.timeout(10_000),
  })
  // Busy or broken: try again later.
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`the collector answered ${response.status}`)
  }
  // Refused: the same batch would be refused again, and would hold back all the others.
  if (!response.ok) {
    console.error('the collector refused exposures', {
      status: response.status,
      count: events.length,
    })
  }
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
  revision          INTEGER      NOT NULL,  -- which version of the payloads the user saw first
  config_version    CHAR(64)     NOT NULL,  -- the exact stored document that decided it
  algorithm_version INTEGER      NOT NULL,
  first_seen        TIMESTAMP    NOT NULL,
  PRIMARY KEY (instance, experiment, variation, unit_id)
);
```

```ts
import type { ExposureEvent } from 'openchameleon'

declare const db: { query(sql: string, values: readonly unknown[]): Promise<unknown> }

export async function sendToTable(events: readonly ExposureEvent[]): Promise<void> {
  const rows = events.map((event) => [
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

`ON CONFLICT DO NOTHING` skips a row that is there, in PostgreSQL and SQLite; other databases have a word of their own for it. PostgreSQL's placeholders are
`$1, $2, …` in place of `?`. A warehouse without primary keys takes every event: count unique `unit_id` there.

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
})
```

Decide in `onExposure`, before `sender.add`, what is not counted: [staff and test accounts](usage.md#do-not-count-staff-and-test-accounts), or a user who has not
agreed to analytics.

## What can get lost

| What happens                         | What is lost                                                   | How you know                                            |
| ------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------- |
| the other side is down for a while   | nothing, until `keep` events wait; then the oldest             | `exposures were not sent`, with `waiting` and `dropped` |
| it refuses a batch                   | that batch                                                     | your own error line, with the status and the count      |
| the server is stopped with `SIGTERM` | nothing, if the last send succeeds                             | the same warning when it does not                       |
| the server is killed or crashes      | what waited: about two seconds of exposures, more in an outage | nothing in this process; the split check below          |
| `onExposure` itself throws           | that event                                                     | the library logs `ON_EXPOSURE_FAILED`                   |

A lost exposure is recorded again the next time that user is served. What must not happen is losing more from one arm than from another, which looks like a
result. [The split check](trustworthy-results.md#check-the-split-first) finds that.

**How much memory.** An event with a short id is a few hundred bytes, so the default of 10,000 waiting events is a few megabytes. Raise `keep` for an outage you
want to outlast: at 200 exposures a second, 10,000 is 50 seconds.

## Checklist

- [ ] `onExposure` only hands the event over. Nothing in it waits, and nothing in it is slow.
- [ ] `send` resolves only when the other side has the batch, and gives up by itself after some seconds.
- [ ] Repeats are dropped, by the table's key or by counting unique users.
- [ ] `sender.close()` runs at shutdown, after `chameleon.close()`.
- [ ] `exposures were not sent` and `ON_EXPOSURE_FAILED` reach somebody.
- [ ] No line you log contains an event: `unitId` is your user's id.
