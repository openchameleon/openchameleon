# Start and deploy

> **Purpose:** how to start a server so that every user gets their experiment from the first request, and how to keep it so during
> a release, a restart or an outage of the store.
> **Scope:** Node.js servers. The examples show an Express application; any server with a `listen` call works the same way.
> **Status:** living. Each figure says where it comes from: **measured** (we ran it) or **expected** (how the parts work together).

## Table of contents

- [The one rule](#the-one-rule)
- [Choose how to start](#choose-how-to-start)
- [Wait, then listen](#wait-then-listen)
- [Start together with your other connections](#start-together-with-your-other-connections)
- [When the port must be open early](#when-the-port-must-be-open-early)
- [When your application must not wait](#when-your-application-must-not-wait)
- [Share one object between files](#share-one-object-between-files)
- [A release or a restart](#a-release-or-a-restart)
- [When a release stops](#when-a-release-stops)
- [When the store is down](#when-the-store-is-down)
- [When a server holds only some instances](#when-a-server-holds-only-some-instances)
- [Upgrade from 0.3.x to 0.4.0, and go back](#upgrade-from-03x-to-040-and-go-back)
- [Your event loop](#your-event-loop)
- [Checklist](#checklist)

## The one rule

**Take requests only when the experiments are loaded.** A server that answers earlier has nothing to choose from, so it gives those
users your default. They see the old page now and the experiment on their next visit.

```text
Figure: what one user got while a server started (measured: a web server, a store that needs about 0.8 seconds to load)

 port opened first               ├─ 120 requests: the default ─┤─ 263 requests: their arm ─►
 create() first, then the port   ├─ port still closed ─────────┤─ 278 requests: their arm ─►    0 defaults
```

## Choose how to start

| You want                                                     | Use                                                                            | Until it is loaded                                                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| every user in their arm from the first request (recommended) | [`await OpenChameleon.create()`](#wait-then-listen), then listen               | the port is closed                                                                                              |
| the same, but the platform needs an open port at once        | [`createInBackground()` and a health check](#when-the-port-must-be-open-early) | the health check answers 503: users go to the servers that are ready ([one exception](#a-release-or-a-restart)) |
| the application up at once, experiments when they are there  | [`createInBackground()`](#when-your-application-must-not-wait)                 | an experiment that is not loaded gives the default, and nothing is recorded for it                              |

"Loaded" means the same for both: everything the store lists was read and accepted. An empty store counts as loaded. With
the `instances` option it is about [the instances asked for](#when-a-server-holds-only-some-instances) only.

It does not mean checked against your code. A payload that does not match the `default` you give `getInstance` is found at that
call, or when a later refresh brings it: the log says `INVALID_PAYLOAD`, and that experiment's users get the default ([watch it run](usage.md#9-watch-it-run)).

Neither blocks your application. `await` means "run the next line when it is done"; timers, connections and other work go on
meanwhile. What differs is who can reach the object: with `create()` nobody has it before it is ready, so nobody can use it too
early by mistake.

## Wait, then listen

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const app: { listen(port: number): void } // your Express application
declare const analytics: { track(event: string, properties: object): void }

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: (event) => analytics.track('exposure', event),
})

app.listen(3000) // only now can a request arrive
```

The `await` at the top of a file needs an ES module (`"type": "module"` in `package.json`, or a `.mjs` file). In a CommonJS project use
[the version with `require`](#share-one-object-between-files).

When the store cannot be read, or one of its files is broken, `create()` rejects with a `StartupError` and the process ends. That
is what you want in a release: the new server never takes a user, and the old one keeps serving ([below](#a-release-or-a-restart)).
It never waits forever: a store that does not answer at all is given up after 90 seconds with the default refresh interval.

## Start together with your other connections

Loading does not have to come before or after your other connections. Started together, they take as long as the slowest one:

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const app: { listen(port: number): void }
declare const redis: { connect(): Promise<unknown> }
declare const database: { connect(): Promise<unknown> }

export const [chameleon] = await Promise.all([
  OpenChameleon.create({
    storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
    onExposure: () => {}, // send it to your analytics
  }),
  redis.connect(),
  database.connect(),
])

app.listen(3000)
```

Alert from your `logger`, not only from an `error` listener, when you start this way. A listener added on the line after `create()`
still hears what went wrong while it loaded; one added after a slower connection has finished does not.

## When the port must be open early

Some platforms stop a server whose port does not open quickly. Open it at once and let the health check say "not yet":

```text
Figure: the port opens before the experiments are loaded (expected, with a load balancer that checks health)

 port              ├─ open ────────────────────────────────────────────────►
 experiments       ├─ loading ─────────────┤ loaded
 GET /health       ├─ 503   503   503 ─────┤ 200   200   200 ──────────────►
 users             ├─ none ────────────────┤ sent here, each in their arm ─►
```

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

interface Response {
  sendStatus(code: number): void
}
declare const app: {
  get(path: string, handler: (request: unknown, response: Response) => void): void
  listen(port: number): void
}

export const chameleon = OpenChameleon.createInBackground({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: () => {}, // send it to your analytics
})

app.get('/health', (_request, response) => {
  response.sendStatus(chameleon.status().ready ? 200 : 503)
})
app.listen(3000)
```

`ready` turns true once, when everything the store lists has been loaded. From then on it stays true, so a broken file or an outage
later never takes your running servers out. While it is false, the server tries again at each refresh (every 30 seconds by default).

`ready` is about the whole store (or what [`instances` names](#when-a-server-holds-only-some-instances)). If a page must not open without one particular experiment, look for it by name
([an example](usage.md#9-watch-it-run)).

## When your application must not wait

If the application has to be up whatever happens, and experiments may come a moment later:

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const app: { listen(port: number): void }

export const chameleon = OpenChameleon.createInBackground({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: () => {}, // send it to your analytics
})

app.listen(3000)

chameleon.on('ready', ({ instances }) => console.info('experiments loaded:', instances.length))
```

Until an experiment is loaded:

- `getVariation` answers your default, and **no exposure is recorded**, so these visits do not reach your results.
- The first such call writes one warning, `NOT_READY`. If you see it and did not expect it, a request came too early.
- A user can see the default first and their arm a moment later. Choose this way only when that is acceptable.

One broken file does not hold the others back here: those serve their arms, while the server as a whole is not ready.

A part of the application that does need the experiments can wait for them by itself, for as long as it takes:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const jobs: { start(): void }

chameleon.on('ready', () => jobs.start()) // also called when it is ready already
```

Or for a limited time. `waitUntilReady` rejects when the time is over, so catch that, or it ends the process:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

try {
  await chameleon.waitUntilReady({ timeoutMs: 30_000 })
} catch (error) {
  console.warn('going on without all experiments; loading goes on', error) // the message says what is missing
}
```

## Share one object between files

Create it once per process, in one file, and import it everywhere. With ES modules, the `await` at the top of that file makes every
file that imports it wait as well, so nothing can run too early:

```ts
// chameleon.ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: () => {}, // send it to your analytics
})
```

CommonJS files (`require`) cannot use `await` at the top. Export the object from `createInBackground()` instead, and wait in the one
place that opens the port:

```js
// chameleon.js
const { OpenChameleon } = require('openchameleon')
const { s3 } = require('@openchameleon/s3')
module.exports = OpenChameleon.createInBackground({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: () => {}, // send it to your analytics
})

// server.js
const chameleon = require('./chameleon')
const app = require('./app')

async function main() {
  await chameleon.waitUntilReady({ timeoutMs: 60_000 })
  app.listen(3000)
}
main().catch((error) => {
  console.error(error)
  process.exit(1)
})
```

## A release or a restart

```text
Figure: replacing one server (expected, with a load balancer that checks health)

 old server   ████████ serving, users in their arms ████████┤ stopped only after the new one is healthy
 new server            ├ loading: no users ┤ healthy ████████ serving, the same users in the same arms ███►
```

A user keeps their arm across the change: the arm depends only on the id and the stored experiment, not on the server.

1. **The health check says "ready", not "the process runs".** With [wait, then listen](#wait-then-listen) an open port is enough:
   it opens only when the experiments are loaded. Otherwise answer with `chameleon.status().ready`.
2. **Start the new server before you stop the old one.** On Amazon ECS keep the minimum healthy percent at 100, and turn on the
   [deployment circuit breaker](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html): a release
   that cannot become healthy is then marked as failed, and rolled back if you choose that (ECS knows that a server is healthy only from a load balancer, Cloud Map
   or a container health check, so set one up). On Kubernetes use the health check as the
   `readinessProbe`, and set `maxUnavailable` to 0.
3. **Allow time to load** before the platform gives up on a new server, such as the health check grace period on ECS. Loading usually
   takes a second or two at most; time yours once with real data.
4. **`ready` is a question about traffic, not about life.** Do not use it for a Kubernetes `livenessProbe` or `startupProbe`: when one of
   those fails, Kubernetes [restarts the container](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/),
   and a restart does not bring a store back. A failing `readinessProbe` only keeps the users away.
5. **Keep the old servers until a new one is healthy.** An AWS Application Load Balancer
   [sends requests to every server when none of them is healthy](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/target-group-health-checks.html),
   so a health check alone does not keep users away from a group in which every server is new and not ready. With
   [wait, then listen](#wait-then-listen) such a server has no open port, so nobody can get the default from it.
6. **On the way down,** stop taking requests first, then close:

```ts
import type { Server } from 'node:http'
import type { Chameleon } from 'openchameleon'

declare const server: Server // what app.listen(3000) returned
declare const chameleon: Chameleon

process.once('SIGTERM', () => {
  // Called when the last request is answered. Close your other connections here too.
  server.close(async () => {
    await chameleon.close()
    process.exit(0)
  })
  // A client that keeps its connection busy, or a stream, would hold the server open for ever.
  setTimeout(() => server.closeAllConnections(), 10_000).unref()
})
```

## When a release stops

A new server that cannot load everything does not become ready, so the release stops. **Users of the running servers notice
nothing**: those keep the last good copy of every experiment. But repair it soon: until then, a server that crashes or is added cannot
start either. (If you chose [not to wait](#when-your-application-must-not-wait), nothing stops the release: the new servers give that
experiment's users the default.)

1. **Read the message.** It is in the log of the new server and names the instance and the reason, for example
   `the document of instance 'paywall' is invalid: …`. A server from `createInBackground()` logs `DOCUMENT_REFUSED` or `REFRESH_FAILED`.
2. **Repair the cause.** For a broken file, [put its last good version back](usage.md#undo-a-change-or-restore-a-deleted-file). For access, compare the new server's permissions with the old one's.
3. **Release again.** A server from `createInBackground()` that is still running becomes ready by itself at its next refresh.

Do not delete a broken file only to get the release through: running servers would then drop that experiment too and serve its default.
(They keep it only when it was the last file in the store, which looks like a wrong bucket.)

## When the store is down

|                                                | `create()`                                             | `createInBackground()`                                                  |
| ---------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| a server that starts now                       | rejects with a `StartupError`: it never takes a user   | runs; users get the default, unrecorded; it tries again at each refresh |
| a server that is already running               | keeps serving the last good copy, however old          | the same                                                                |
| during a release                               | the release stops, the old servers keep serving        | the health check stays at 503, or users get defaults without one        |
| one broken file, the others fine               | rejects, and names the instance                        | not ready; serves the others, and the default for that one              |
| that file breaks while a server runs           | the last good copy keeps serving                       | the same, if it had loaded that file                                    |
| a bucket or folder that is not there           | rejects                                                | not ready; users get the default                                        |
| a wrong prefix or a bucket with no experiments | starts, logs `STORE_EMPTY`: everybody gets the default | the same                                                                |

The last row is the one to watch: an empty store looks like a new project. Alert on `STORE_EMPTY` in production.

## When a server holds only some instances

With [`instances`](../packages/openchameleon/README.md#hold-only-some-instances), `create()`, `ready` and everything above
speak about the named instances, and the store is never listed.

| You pass               | Ready when                                  | What it tells you about the store                                               |
| ---------------------- | ------------------------------------------- | ------------------------------------------------------------------------------- |
| `['checkout', 'gone']` | every named one that has a document is read | it could be read. A name with no document logs `INSTANCE_NOT_FOUND`             |
| only names not there   | the store has answered                      | `STORE_EMPTY`: typos, or the wrong bucket, prefix or folder                     |
| `[]`                   | at once                                     | **nothing**: a missing folder or an outage shows at the first `refreshInstance` |

So with `[]`, a health check that answers from `status().ready` does not prove that the server can read the store. Where a
release must stop on a broken store, name at least one instance that exists. A call to `refreshInstance` that cannot read
rejects, so handle it where you call it ([send something once](usage.md#send-something-once)).

## Upgrade from 0.3.x to 0.4.0, and go back

0.4.0 reads and writes the same document format and assigns users as 0.3.x does, so both run side by side on one store.
**One thing takes the way back away: the first change of a note** on an experiment.

```text
 expected (the plan)

 1 servers ─► 2 tools ─► 3 new features ··· notes last
 ◄───────── the way back is open ─────────►│ closed for a document once a note on it is changed
```

1. **Servers.** Install `openchameleon@0.4.0` and, on S3, `@openchameleon/s3@0.4.0`, and release as
   [usual](#a-release-or-a-restart). Use nothing new yet. A test fake of your own that is typed as `Instance<T>` now needs
   `peekVariation` too, and one typed as `Chameleon` needs `refreshInstance` and `releaseInstance`. Check that each server is ready, that no `DOCUMENT_REFUSED` or `INVALID_PAYLOAD` appears, that
   `status().instances` shows the same `configVersion` as before (no document changed) and that exposures arrive.
2. **Tools.** Upgrade `@openchameleon/cli` and every admin script or service that writes to the store. Check with
   `npx openchameleon --version` and `npx openchameleon list --env production`. A tool left on 0.3.x drops the notes of
   every experiment in a document that it changes.
3. **New features,** one at a time, when steps 1 and 2 are done everywhere, previews, jobs and laptops included:
   [refresh one instance](usage.md#send-something-once), [peek](usage.md#look-now-record-later),
   [hold only some instances](limits-and-scale.md#change-running-servers-to-hold-only-some), a
   [payload check when managing](../packages/openchameleon/README.md#check-payloads-on-a-handle-that-does-not-serve), and
   last [notes](../packages/openchameleon/README.md#notes-on-an-experiment).

**To go back:**

1. Release the application without any call or option that is new in 0.4.0.
2. Look for a change of a note in every instance, with the 0.4.0 command line, before you downgrade anything. This needs
   [`jq`](https://jqlang.org); run it once for each environment:

```sh
for name in $(npx openchameleon list --env production --json | jq -r '.instances[].name'); do
  npx openchameleon show "$name" --env production --json |
    jq -r --arg i "$name" '.experiments[] | select(any(.history[]; .change == "notes")) | "\($i)/\(.name): note changed"' &&
    echo "$name: checked"
done
```

For a `file()` folder, which the command line cannot open, ask the files themselves:
`jq -r '.experiments[] | select(any(.history[]; .change == "notes")) | "\(input_filename)/\(.name): note changed"' experiments/*.json && echo checked`

3. **Every instance says `checked`, and none says `note changed`:** change no more notes, downgrade the packages and
   release. An instance that is missing, or no line at all, was not checked: `npx openchameleon list --env production`
   says why. Notes given when an experiment was
   created stay until 0.3.x changes that document, and then are gone.
4. **An experiment says `note changed`:** 0.3.x refuses that whole document (`INVALID_DOCUMENT`), and `create()` then fails
   for the whole process. Clearing the notes does not help. Choose one:
   - **Stay on 0.4.0.**
   - **Delete that experiment,** which loses its history and seed. With the 0.4.0 command line: `deactivate` it if it is
     live (its users get the default), `archive` it, then `delete` it. Run step 2 again.
   - **Put back the file as it was before the first change of a note**
     ([undo a change](usage.md#undo-a-change-or-restore-a-deleted-file)). This also undoes every change made since.
     Then run step 2 again: the check in that runbook uses the installed 0.4.0, which also accepts a file that 0.3.x
     refuses.

## Your event loop

The library shares the event loop with your application, so it does its waiting elsewhere:

- Reading the store is asynchronous, up to eight files at once. Each file is checked by itself, between your other work.
- Instances you asked for with `getInstance` before the load ended are prepared together, in one step. With hundreds of them that is
  the longest step.
- `getVariation` reads only memory: no network, no file, no waiting.
- Importing the package starts nothing. Its timers keep a process alive only while `create()` is loading or somebody waits for `ready`.
- A listener that throws is caught and logged: it stops neither the library nor your application. An `error` event nobody listens to
  does nothing.

```text
Figure: the longest moment the event loop had to wait (measured on an Apple M3 Pro, files on its own disk)

 nothing running, for comparison                              0.2 to 0.4 ms
 loading 250 files of about 10 KB                             1 to 5 ms
 the same, with all 250 instances asked for beforehand        8 to 13 ms
 loading one file of about 1 MB, the default limit            7 to 8 ms
 a refresh with nothing changed                               under 2 ms in 11 of 12 runs, 15.5 ms in one
```

## Checklist

- [ ] The port opens after `create()`, or the health check answers with `status().ready`.
- [ ] A failed `create()` ends the process with an error, so that the release stops.
- [ ] The new server is healthy before the old one stops.
- [ ] `NOT_READY` never appears in the log, unless you chose not to wait.
- [ ] `STORE_EMPTY`, `DOCUMENT_REFUSED`, `INVALID_PAYLOAD` and `CONFIG_STALE` reach somebody ([watch it run](usage.md#9-watch-it-run)).
- [ ] With `instances`: `INSTANCE_NOT_LOADED` reaches somebody, and the health check proves what you think it does
      ([only some instances](#when-a-server-holds-only-some-instances)).
- [ ] You tried it once: stop a server under load, start it again, and look for defaults.
