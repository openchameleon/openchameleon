# Migrating from `aws-chameleon` to OpenChameleon

> **Purpose:** move a production application from `aws-chameleon` to OpenChameleon: the install, every
> call site, the data your own code keeps about experiments, the experiments themselves and the order
> to roll it out in.
> **Scope:** an engineer who runs `aws-chameleon` 2.0.4 (the last release) today. The library reads no
> `aws-chameleon` bucket and keeps no compatibility shim; the command line's one-time `import` reads an old
> bucket, read only, and converts its experiments. So this is a plan to follow, not a switch to
> flip. How to use OpenChameleon once you are on it is the [usage guide](usage.md); the call-by-call
> record is each package's README: [`openchameleon`](../packages/openchameleon/README.md),
> [`@openchameleon/s3`](../packages/s3/README.md) and [`@openchameleon/cli`](../packages/cli/README.md).
> **Status:** release 0.2.0: `openchameleon`, `@openchameleon/s3` and `@openchameleon/cli`
> are on npm, and these commands install them.
> **How to read the claims:** "verified in code" means read in the source of `openchameleon`,
> `@openchameleon/s3` or `@openchameleon/cli` on `main`; where it says "run", it was also executed
> against the built packages with the file adapter. What `aws-chameleon` does is read in the source of
> its published 2.0.4 package and was not executed. A figure is labelled measured, derived (arithmetic
> on a formula in the code) or expected. Every `ts` block here is compiled against this repository by
> `pnpm check:examples`; `js`, shell, SQL and JSON blocks are illustrative and are not checked.

## Table of contents

- [Checklist](#checklist)
- [What changes at a glance](#what-changes-at-a-glance)
- [1. Install and setup](#1-install-and-setup)
- [2. Handles created at module load in CommonJS](#2-handles-created-at-module-load-in-commonjs)
- [3. Management code that called the instance getter without a template](#3-management-code-that-called-the-instance-getter-without-a-template)
- [4. Results](#4-results)
- [5. Ids stored outside the library](#5-ids-stored-outside-the-library)
- [6. Defaults computed per request](#6-defaults-computed-per-request)
- [7. Writes and errors](#7-writes-and-errors)
- [8. Admin APIs built on the old experiment shape](#8-admin-apis-built-on-the-old-experiment-shape)
- [9. Translations](#9-translations)
- [10. Tests](#10-tests)
- [11. Exposure](#11-exposure)
- [12. Keeping users in their arm](#12-keeping-users-in-their-arm)
- [13. Operations](#13-operations)
- [14. Runbooks and scripts](#14-runbooks-and-scripts)
- [15. Rolling out](#15-rolling-out)
- [16. Moving the experiments](#16-moving-the-experiments)
- [Every old call, and where it went](#every-old-call-and-where-it-went)
- [What is gone](#what-is-gone)
- [What was run](#what-was-run)

## Checklist

The steps in the order to do them. Each links to the section that explains it.

1. **Understand what changes** and what keeps a user in their arm:
   [what changes at a glance](#what-changes-at-a-glance) and
   [section 12](#12-keeping-users-in-their-arm). Imported experiments keep every user's arm, for ids your code
   passes as text; check that it does not pass numbers.
2. **Create the new bucket**, its roles and run `openchameleon init`:
   [section 1](#1-install-and-setup) and [section 13](#13-operations).
3. **Install** `openchameleon` and `@openchameleon/s3` and start the library once, awaited, at
   application startup: [section 1](#1-install-and-setup) and
   [section 2](#2-handles-created-at-module-load-in-commonjs).
4. **Write each instance's default in code**: the value your code served when `getVariation` returned
   `null`, not the stored template:
   [section 1](#1-install-and-setup) and [section 6](#6-defaults-computed-per-request).
5. **Port the call sites that serve users**: the result fields
   ([section 4](#4-results)), exposure ([section 11](#11-exposure)) and any defaults computed per
   request ([section 6](#6-defaults-computed-per-request)).
6. **Decide what to do about ids your own database or analytics stored:**
   [section 5](#5-ids-stored-outside-the-library).
7. **Port the management code**: handles without a template ([section 3](#3-management-code-that-called-the-instance-getter-without-a-template)),
   write errors ([section 7](#7-writes-and-errors)), admin screens ([section 8](#8-admin-apis-built-on-the-old-experiment-shape)),
   translations ([section 9](#9-translations)) and your own scripts and runbooks
   ([section 14](#14-runbooks-and-scripts)).
8. **Port the tests:** [section 10](#10-tests).
9. **Move the experiments** with `openchameleon import`: a dry run with `--check-ids` first, then `--apply`;
   each arrives in the state it was in, the live one live, with its old times:
   [section 16](#16-moving-the-experiments).
10. **Deploy with both libraries side by side**, the new one not yet asked for any user, and prove it
    starts, refreshes and logs: [section 15](#15-rolling-out).
11. **Freeze experiment changes in both libraries** and **cut over one instance at a time**, behind a switch you can
    flip back:
    [section 15](#15-rolling-out) and [section 12](#12-keeping-users-in-their-arm).
12. **Remove `aws-chameleon`**, its environment variables and the permissions only it needed:
    [section 15](#15-rolling-out).

## What changes at a glance

```text
 aws-chameleon 2.0.4                               OpenChameleon
 ───────────────────────────────────────────       ─────────────────────────────────────────────
 npm i aws-chameleon                               npm i openchameleon @openchameleon/s3
 require() starts a cron, checks the bucket,       importing does nothing; await OpenChameleon.create()
   creates it if missing                             loads everything, never creates a bucket
 CHAMELEON_S3_BUCKET_NAME, CHAMELEON_REFRESH_RATE  s3({ bucket, prefix, region }), refreshIntervalMs
 getInstance(name, template) returns at once;      create() resolves once the configuration is loaded;
   getVariation() is null until a poll sees data     getInstance(name, { default }) is synchronous
 getVariation -> { data, variation_name,           getVariation -> { data, variation, experiment }
   variation_id, experiment_name, experiment_id }    never null; names are the ids
   or null
 writes answer 'success' or null or reject         writes resolve the new experiment or reject with a
   with a free-text message                          typed error that has a stable code
 bucket: index.json, <instance>/index.json,        bucket: <prefix><instance>.json, one document per
   <instance>/archive.json, <instance>/<exp>/<var>   instance; nothing else
 one murmur seed per instance                      one seed per experiment (import copies the old one)
 nothing recorded about who saw what               onExposure: called when a user is put in a
                                                     variation and shown it
 experiments are retyped by hand                   openchameleon import converts them, with their
                                                     old times; a dry run unless --apply
```

`onExposure` is the one new thing your code has to wire: it is called when a user is put in a
variation and shown it, so your team can send it to its analytics. `aws-chameleon` recorded nothing,
so whatever your application built around that gap is replaced in [section 11](#11-exposure).

The names your code calls stay close to the old ones on purpose: `getInstance`, `getVariation`,
`createExperiment`, `activateExperiment`, `deactivateExperiment`, `archiveExperiment`,
`unarchiveExperiment`, `deleteExperiment`, `getAllExperiments`, `getAllArchivedExperiments`,
`getActiveExperiment`, `getAllInstances` and `getActiveInstances` all exist. What changed is what they
take, what they return and when they are ready. [Every old call](#every-old-call-and-where-it-went)
lists each one.

## 1. Install and setup

**Packages.** One package became two, plus a CLI you will want:

```sh
npm uninstall aws-chameleon
npm install openchameleon @openchameleon/s3
npm install --save-dev @openchameleon/cli
```

Do not uninstall `aws-chameleon` yet if you roll out side by side ([section 15](#15-rolling-out)); install
the new ones first and remove the old one at the end. Node.js 22 or later is required (the old library
said Node 8). Both new libraries ship ESM and CommonJS builds with types (verified in code; the
CommonJS build of each was `require`d and used in a run). `@openchameleon/s3` brings the AWS SDK v3 S3
client as its own dependency; the old library's `aws-sdk` v2 is a different package and the two can be
installed together.

**The bucket.** Create a new bucket (or at least a new prefix; see the warning below) and follow
[the usage guide's quickstart](usage.md#1-create-the-bucket): private, versioned, encrypted, HTTPS only.
OpenChameleon never creates a bucket, so the old behaviour of creating one when the check failed is gone,
and so is the permission it needed on every server. Then run
`openchameleon init` once ([quickstart step 2](usage.md#2-point-the-cli-at-it-and-run-init)): it proves the
store enforces the condition every write carries.

> **Do not point the new library at the old bucket's root.** The old library keeps a file called
> `index.json` at the root. A top-level `<name>.json` with a valid name is an instance document to
> OpenChameleon, so `index.json` is read as an instance called `index`, is not a valid document, and
> `create()` rejects with `INVALID_DOCUMENT` (run, with the file adapter). Use a new bucket, which also
> keeps the old library's history untouched and the old library from listing a phantom instance.

**The configuration moves from the environment to `create()`.** Importing the package no longer reads
`CHAMELEON_S3_BUCKET_NAME` or `CHAMELEON_REFRESH_RATE`; they do nothing.

| aws-chameleon                                       | OpenChameleon                                                                                                                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAMELEON_S3_BUCKET_NAME`                          | `s3({ bucket })`; add `prefix` to share a bucket, `region`, `expectedBucketOwner`, or your own `client`                                                                          |
| `CHAMELEON_REFRESH_RATE` (whole minutes, default 5) | `refreshIntervalMs` (milliseconds, default 30,000; see [section 13](#13-operations))                                                                                             |
| credentials and region from the SDK default chain   | the same chain in SDK v3, or `region`, `endpoint` or a ready `client` passed in                                                                                                  |
| a log line on init and on every refresh             | nothing unless something needs attention; warnings and errors go to `logger` (the console by default) with a stable `code`; the `onStart`, `onRefresh` and `onError` hooks exist |
| `getInstance(name, template, { hash_seed })`        | `getInstance(name, { default })`; there is no instance seed: each experiment has its own, and the import copies the old one into what it moves                                   |
| `{ skip_template_validation: true }`                | `getInstance(name, { default, validate })`: your own check replaces the shape check; there is no switch that turns checking off                                                  |

`create()` is asynchronous: it lists the store, reads every instance's document and resolves only when the
configuration is in memory, so there is no window in which `getVariation` returns nothing useful. If the
store cannot be reached or a document is invalid it rejects with a `StartupError`; the opt-in `startup: 'serve-defaults'`
boots anyway and serves what it can read ([section 2](#2-handles-created-at-module-load-in-commonjs)).

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }

// Your own settings replace CHAMELEON_S3_BUCKET_NAME and CHAMELEON_REFRESH_RATE.
const refreshSeconds = Number(process.env.EXPERIMENTS_REFRESH_SECONDS ?? 30)

export async function startExperiments() {
  return OpenChameleon.create({
    storage: s3({
      bucket: process.env.EXPERIMENTS_BUCKET ?? 'example-experiments',
      prefix: 'prod/',
      region: 'eu-west-1',
      expectedBucketOwner: '111122223333',
    }),
    refreshIntervalMs: refreshSeconds * 1000,
    onExposure: (event) => analytics.track('exposure', event),
  })
}
```

**The code's fallback becomes the default, not the template.** In `aws-chameleon` the template was only a
shape check: `getVariation` never returned it. When nothing was live, or anything went wrong, it returned
`null`, and your code used a default of its own (`r ? r.data : myDefault`). In OpenChameleon the instance's
`default` is what `getVariation` returns when no experiment serves the user, so **it must be the value your code
used when `getVariation` returned `null`**. Copy that, not the template.

The stored template is useful for one thing: learning the shape payloads were checked against. Read it with

```sh
aws s3 cp s3://old-bucket/paywall/index.json -
```

and look at the `template` field, but do not paste it in as the default without reading it: templates were often
blanked-out copies of a payload (every leaf an empty string, `0` or `[]`) that were never meant to be shown. The
default must also be plain JSON (no `undefined`, functions or class instances), or `getInstance` throws
`INVALID_PAYLOAD`.

The rule that compares a payload with the default is
looser in one way and stricter in another than the old one (read in the old source; verified in the new):

| Case                                  | aws-chameleon template check         | OpenChameleon default check                                                                    |
| ------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| a payload has an extra key            | refused: the key sets must be equal  | accepted: the payload needs every key the default has and may have more                        |
| a payload lacks a key                 | refused                              | refused                                                                                        |
| arrays                                | any array matches any array          | every element must have the shape of the default array's first element; `[]` accepts any array |
| `0`, `false`, `""` as a whole payload | refused (the payload must be truthy) | accepted when the kind matches the default                                                     |
| the check switched off                | `skip_template_validation`           | `validate`, a type guard of your own that replaces the shape check                             |

If your arrays hold mixed shapes, or you relied on `skip_template_validation`, pass `validate`. A payload
that fails the check on a server is not served: that experiment gives everyone the default on that server and
`INVALID_PAYLOAD` is logged.

**`getInstance` is stricter about repeats.** The old function returned the first instance made for a name and
ignored a different template on later calls. `getInstance` with the same name and a different default throws
`DEFAULT_MISMATCH`. Create each instance in one module and import it ([section 2](#2-handles-created-at-module-load-in-commonjs)).

**Names.** Instance, experiment and variation names are 1 to 64 characters of lowercase letters, digits,
`_` and `-`, starting with a letter or digit. Old names were free text; [section 5](#5-ids-stored-outside-the-library)
shows how they become keys.

## 2. Handles created at module load in CommonJS

Many applications wrote `const paywall = chameleon.getInstance('paywall', template)` at the top of a
module, so the handle existed the moment the module was `require`d. That is no longer possible: an
instance comes from a `Chameleon` that `create()` returns, and `create()` is asynchronous. A CommonJS file
has no top-level `await`. There are two patterns that are correct; pick one per application.

**Bootstrap: create once at startup, hand out the instance.** Start the library in your entry point, before the
server listens, and let the rest of the code ask for the instance:

```ts
import { OpenChameleon, type Chameleon, type Instance } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

export interface PaywallPage {
  layout: string
  trialDays: number
}
export const PAYWALL_DEFAULT: PaywallPage = { layout: 'classic', trialDays: 7 }

let chameleon: Chameleon | undefined
let paywall: Instance<PaywallPage> | undefined

/** Call once, awaited, before the application takes requests. */
export async function startExperiments(): Promise<void> {
  chameleon = await OpenChameleon.create({
    storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
    onExposure: () => {}, // placeholder; it also silences EXPOSURES_NOT_RECORDED. Send exposures to your analytics (section 11)
  })
  paywall = chameleon.getInstance('paywall', { default: PAYWALL_DEFAULT })
}

/** The instance, for any module that needs it after startup. */
export function paywallInstance(): Instance<PaywallPage> {
  if (paywall === undefined) throw new Error('startExperiments() has not finished')
  return paywall
}

/** Call from the shutdown path, after the server stops taking requests. */
export async function stopExperiments(): Promise<void> {
  await chameleon?.close()
}
```

```ts
declare function startExperiments(): Promise<void>
declare const server: { listen(port: number): void }

async function main(): Promise<void> {
  await startExperiments()
  server.listen(3000)
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
```

Modules that used to build their handle on `require` now call `paywallInstance()` where the result is used (not
at module load). `getVariation` stays synchronous, so a request handler needs no `await` for it.

**Lazy: create on first use.** When there is no single entry point to put startup in (a library, a worker, a
test), memoise the promise, and reset it when `create()` fails so the next call tries again:

```ts
import { OpenChameleon, type Chameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

const DEFAULT = { layout: 'classic', trialDays: 7 }

let started: Promise<Chameleon> | undefined

export function chameleon(): Promise<Chameleon> {
  started ??= OpenChameleon.create({
    storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
    onExposure: () => {}, // placeholder; it also silences EXPOSURES_NOT_RECORDED. Send exposures to your analytics (section 11)
  }).catch((error: unknown) => {
    started = undefined // a failed start is not remembered
    throw error
  })
  return started
}

export async function paywallPage(userId: string) {
  const paywall = (await chameleon()).getInstance('paywall', { default: DEFAULT })
  return paywall.getVariation(userId).data
}
```

Only the first call waits; every later call resolves from the same promise, and `getInstance` and
`getVariation` are synchronous after it.

**A polled "is it initialised" flag.** The old instance had an `isInitialized` property, and applications
polled it (or called `reinitializeMainIndex()` to force a reload). Neither exists. Readiness is the
resolution of `create()`: delete the polling loop and `await` the promise. A health endpoint that wants
more than "started" asks `status()`, which answers from memory. Its `ready` is true once a listing of the
store has answered and at least one of the documents it showed was loaded, or it showed none, and stays true from
then on; it says nothing about one particular instance, which you look for in `status().instances`:

```ts
import { OpenChameleon, type Chameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

let chameleon: Chameleon | undefined

export async function connect(): Promise<void> {
  chameleon = await OpenChameleon.create({
    storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
    onExposure: () => {}, // placeholder; it also silences EXPOSURES_NOT_RECORDED. Send exposures to your analytics (section 11)
  })
}

/** False until this server has loaded something, or has seen that there is nothing to load. */
export const ready = (): boolean => chameleon?.status().ready === true
```

**Booting while the store is down.** The old library never failed to start: with the bucket unreachable it
served `null` forever and your code used its own fallback. By default `create()` rejects instead, and the
application chooses what to do: stop (the usual choice for a misconfigured bucket, because the failure is loud)
or start anyway. To start anyway, pass `startup: 'serve-defaults'`:

```ts
import { OpenChameleon, type Chameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const log: { warn(message: string, fields: object): void }

let chameleon: Chameleon | undefined

export async function connect(): Promise<void> {
  chameleon = await OpenChameleon.create({
    storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
    onExposure: () => {}, // placeholder; it also silences EXPOSURES_NOT_RECORDED. Send exposures to your analytics (section 11)
    startup: 'serve-defaults',
    onError: ({ code }) => {
      if (code === 'REFRESH_FAILED') log.warn('experiments are on defaults or stale', { code })
    },
  })
}

/** False until this server has loaded something, at boot or later, or has seen that there is nothing to load. */
export const ready = (): boolean => chameleon?.status().ready === true
```

What the option does, verified in the runtime:

- It absorbs a failure of the store or of one document: what was read and accepted is served, and an instance
  whose document is refused (invalid, or another format version) or could not be read serves its default, with
  `DOCUMENT_REFUSED` or `REFRESH_FAILED` logged. Only invalid options still reject `create()`.
- The first pass over the store is given five seconds (a fixed bound, not an option): what was read by then is
  served. A store that hangs makes `create()` resolve within five seconds on defaults. Without the option
  `create()` waits the full pass deadline (three refresh intervals, at least 30 seconds) and then rejects.
- While the store has not been read, every `getVariation` answers the default you gave `getInstance`, with
  `variation` and `experiment` `null`, and **no exposure is recorded**, so a test that is not running is never
  counted. A `force` option throws `FORCE_UNRESOLVED` until then, as it does for an instance with no document.
- The refresh keeps running on its normal schedule, and `create()` has already resolved, so there is nothing to
  retry by hand. `onStart` is called at the first listing of the store that answers, at boot or later.
  `CONFIG_STALE` comes at the tenth unsuccessful pass counting the one at boot (about 4.5 minutes at the default
  interval) ([log lines](../packages/openchameleon/README.md#log-lines-and-hooks)).
  The reference is [start when the store is down](../packages/openchameleon/README.md#start-when-the-store-is-down).

A new or wrong bucket or prefix is not a failure of the store: `create()` resolves, warns `STORE_EMPTY` and every
instance serves its default, so alert on that code right after switching.

After startup nothing is thrown for a store failure: the library keeps serving the last good copy and writes
`REFRESH_FAILED` and, after ten refreshes in a row that did not fully succeed, `CONFIG_STALE`
([log lines](../packages/openchameleon/README.md#log-lines-and-hooks)).

## 3. Management code that called the instance getter without a template

In the old library `getInstance('paywall')` with no template worked for code that only managed experiments,
provided an earlier boot had stored a template for the name. That is the management-only handle's job now, and
there are two ways to get one:

```ts
import { OpenChameleon, type Chameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const chameleon: Chameleon

// Inside a process that already runs the library.
const paywall = chameleon.manage('paywall')
const live = paywall.getActiveExperiment()
await paywall.activateExperiment({ name: 'paywall-2026' }, { operator: 'release-bot' })

// In a script or a job with no running library: one document read, no timer, no listing.
const admin = await OpenChameleon.manage('paywall', {
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
})
const names = admin.getAllExperiments().map((experiment) => experiment.name)
```

What a management handle **can** do: every management call (`createExperiment`, `updateExperiment`,
`activateExperiment`, `deactivateExperiment`, `swapExperiment`, `archiveExperiment`, `unarchiveExperiment`,
`deleteExperiment`) and the three listings (`getActiveExperiment`, `getAllExperiments`,
`getAllArchivedExperiments`). Each write reads the instance's document, applies the change and writes it with a
condition, so two writers cannot overwrite each other.

What it **cannot** do:

- **Serve.** It has no `getVariation` and no default (verified in code: the handle's type has neither).
- **Check payload shape.** With no default it cannot compare a payload with one, so a payload that does not
  match your code's default is written without complaint and is then refused by every server that loads it (the
  experiment serves the default there and `INVALID_PAYLOAD` is logged). Check payloads in the code that
  writes them, or write through an instance that has the default.
- **Show other writers' changes at once.** `chameleon.manage(name)` lists what this process serves, which is
  as old as its last refresh; the static `OpenChameleon.manage` lists the document it last read or wrote.
  The write calls always read the store first, so they are never stale.
- **Delete an instance.** No call or command deletes a file ([section 14](#14-runbooks-and-scripts)).

The old getters were asynchronous and returned an index; the new listings are synchronous and return arrays of
experiments, except `getAllArchivedExperiments`, which reads the store and returns a promise
([section 8](#8-admin-apis-built-on-the-old-experiment-shape)). `await` of a non-promise is harmless, so call
sites that awaited a getter keep working, but code that indexed the old result (`result.experiments[key]`) does not.

## 4. Results

`getVariation` still takes the user's id and an options object, and answers synchronously. What it answers has
changed shape, and it is never `null`:

| aws-chameleon `getVariation(id, options)` | OpenChameleon `getVariation(id, options)`                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| `null` when nothing is live               | the default payload in `data`, with `variation: null` and `experiment: null`                  |
| `null` when not loaded yet                | cannot happen: `create()` resolves after loading                                              |
| `null` for a bad id                       | the default, with `variation: null`; `INVALID_ID` is logged                                   |
| `null` for a failed override              | a `ValidationError` with code `FORCE_UNRESOLVED` (the one case that throws)                   |
| `null` for any internal error             | the default; nothing is thrown                                                                |
| `r.data`                                  | `v.data`, deep-frozen                                                                         |
| `r.variation_name`                        | `v.variation`                                                                                 |
| `r.experiment_name`                       | `v.experiment`                                                                                |
| `r.variation_id`, `r.experiment_id`       | gone: names are unique, so names are the ids ([section 5](#5-ids-stored-outside-the-library)) |
| `if (r)`                                  | `if (v.variation)`                                                                            |
| `{ locale: null }` or `undefined`: `null` | `null` and `undefined` mean no locale; the user stays in the arm and gets the base payload    |

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; locale: string | null }

const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })

const v = paywall.getVariation(user.id, { locale: user.locale })
if (v.variation !== null) {
  // the user is in an experiment: v.experiment names it, v.variation names the arm
}

// During the move, the old field names for code you have not ported yet:
const oldShape = { data: v.data, variation_name: v.variation, experiment_name: v.experiment }
```

Things that bite when a call site is ported mechanically:

- **A falsy result check no longer means "nothing is live".** `if (!r) return myDefault` becomes
  `if (!v.variation)`. `v.data` is the instance's default there, so it equals your old fallback only if you set the default to that fallback ([section 1](#1-install-and-setup)). Code that treated `null` as "do
  not show the feature" must now test `v.variation` or its own flag.
- **`data` is frozen at every depth.** The old library handed out the object it held in memory, and code that
  added a field to it worked. Now the write throws in strict mode (ES modules) and is silently ignored in
  sloppy mode (a CommonJS file without `'use strict'`; run). Copy first: `const page = structuredClone(v.data)`.
- **The id.** Any non-empty string of at most 256 UTF-8 bytes, or a safe integer, which becomes its decimal digits
  (`123` and `'123'` give the same arm). The old check refused any falsy id, so `0` was refused; now `0` is the
  id `'0'` (run). **The old library did not hash a number's digits:** it hashed any id that was not a string as if it
  were empty, so every number got one and the same arm (measured with the published package). If your code passed
  numbers, those users cannot keep their arms: check this before you move. Anything else (an object, `null`, a float) is not bucketed: the user gets the default and
  `INVALID_ID` is logged. If your ids are objects (a database driver's id type), pass `String(id)`.
- **The override moves into the options.** The old call was `getVariation(id, options, experiment, variation)`
  with `{ name, id }` objects in the third and fourth slots; the README listed it without the options slot, so
  following the README put the objects in the wrong place and the override did nothing. The new form is one
  options object: `getVariation(id, { force: { experiment: 'paywall-2026', variation: 'slideshow' } })`, by
  name, serving any state a server holds and never recording an exposure. See
  [the usage guide](usage.md#do-not-count-staff-and-test-accounts).
- **`es-MX` now falls back to `es`.** A locale is matched on its canonical tag, then on the language alone,
  then the base payload, and an underscore is read as a hyphen (`es_MX`). The old library matched the exact string.
- **`instanceName`.** The old handle's `instanceName` property is `instance.name` now (verified in code).

## 5. Ids stored outside the library

`aws-chameleon` gave every experiment and variation a `name` (free text) and an `id` (a number or generated
string you chose) and returned both. Applications copied them into their own database tables, unique keys and
analytics properties, often as one string: `` `${experiment_name}-${experiment_id}` `` (the library itself
joins them this way as its storage key). OpenChameleon has only names, and they are the identifiers. You have two
ways to carry old data across; both rest on a one-time map from the old ids to the new names, which
[`openchameleon import --map`](#16-moving-the-experiments) writes as it converts each experiment.

**The map.** `openchameleon import --map <path>` writes `<path>.json` and `<path>.csv` (verified in code,
`packages/cli/src/import/map.ts`). The JSON lists each old instance with its new name and status, and under
it each experiment (`oldComposite` is the old `name-id` string, `oldId`, `oldName`, `newName`, `status`) and each
arm (`oldComposite`, `oldId`, `oldName`, `newName`). The CSV has one row per instance, experiment and arm, under
the header `kind`, `old_instance`, `old_experiment_id`, `old_experiment_name`, `old_variation_id`,
`old_variation_name`, `old_composite`, `new_instance`, `new_experiment`, `new_arm`, `status`, `seed`, `counts`, `shares`; a cell that a
spreadsheet would read as a formula gets a leading `'`, and the JSON holds the exact text. It also lists what was
skipped, under the names it would have had. A dry run writes it too, so you can wire the translation before
anything moves. The import's key rule is the one below.

**What the new name grammar accepts** (verified in code): 1 to 64 characters, matching
`^[a-z0-9][a-z0-9_-]{0,63}$`: lowercase letters, digits, `_` and `-`, starting with a letter or a digit. So
these old values are **not** valid keys: anything with a capital letter (`Paywall`), a space (`Big Button`), a
dot, a slash, an accent or any other punctuation, one that starts with `-` or `_`, an empty string, and anything
over 64 characters. Numbers written as digits are fine (`1587`), and so are lowercase UUIDs.

**How they become keys.** Slugify the old name into a key, make it unique, and keep the old title as the
experiment's `label`: a label is free text for people (spaces, capitals, any language, no control characters)
and may repeat. Arms have no label, so an arm's old name survives only in your map.

```ts
/** A valid key from free text: lowercase, accents dropped, anything else becomes a hyphen. */
export function toKey(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
    .replace(/-+$/, '')
  return slug === '' ? 'x' : slug
}

/** The key, made unique among those already taken (it records the one it returns). */
export function uniqueKey(text: string, taken: Set<string>): string {
  const base = toKey(text)
  let key = base
  for (let n = 2; taken.has(key); n += 1) {
    const suffix = `-${n}`
    key = `${base.slice(0, 64 - suffix.length)}${suffix}`
  }
  taken.add(key)
  return key
}

// toKey('Paywall Test (2020)') === 'paywall-test-2020'
```

**Choice A: keep emitting the old string.** Whatever stores or reports the old combined string keeps getting the
same values from a map written once. The map is keyed by the new names; the values are the old composites:

```ts
import type { ExposureEvent } from 'openchameleon'

interface LegacyNames {
  /** The old `${experiment_name}-${experiment_id}`. */
  readonly experiment: string
  /** New arm name to the old `${variation_name}-${variation_id}`. */
  readonly variations: Readonly<Record<string, string>>
}

export const LEGACY: Readonly<Record<string, LegacyNames>> = {
  'paywall-test-2020': {
    experiment: 'Paywall Test (2020)-1587',
    variations: { control: 'Control-1588', 'big-button': 'Big Button-1589' },
  },
}

/** What the old code stored for a result: both composite strings, or undefined for an unmapped experiment. */
export function legacyIds(experiment: string, variation: string) {
  const known = LEGACY[experiment]
  const old = known?.variations[variation]
  return known === undefined || old === undefined
    ? undefined
    : { experiment: known.experiment, variation: old }
}

/** The same event with the old composite strings, when the exposure sink still expects them. */
export function withLegacyIds(event: ExposureEvent): ExposureEvent {
  const old = legacyIds(event.experiment, event.variation)
  return old === undefined
    ? event
    : { ...event, experiment: old.experiment, variation: old.variation }
}
```

A new experiment (one OpenChameleon has never seen) needs a **new** composite string of your choosing, not the
old one: reusing an old string for a new cohort merges two different populations in your history
([section 12](#12-keeping-users-in-their-arm)).

**Choice B: switch to the names and translate history once.** New events carry the new names. Old events are
rewritten from the same map, once, in whatever store holds them, by a script that replaces each old composite
string with its new name:

```js
// old composite string to new experiment name, from the map built in section 16
const rename = { 'Paywall Test (2020)-1587': 'paywall-test-2020' }
```

Generate the rewrite from the map rather than by hand. If anything joins on the composite (a report, a key), change it in the same release that starts writing names.

A third option is to name each migrated arm after its old id, so the value that flows is unchanged. It works
only where the old id is already a valid key (a lowercase UUID, a number), and it makes the arm name carry
no meaning, so prefer A or B unless a downstream system cannot change.

Choose per consumer: A is a code change in one place and no data change; B costs a one-time rewrite and leaves
no translation layer behind. Either way, keep the map under version control until the last row that needs it
is gone.

## 6. Defaults computed per request

Some applications compute the payload from the request (a price for the user's country, a list for their
plan) and used that as the template. The default in OpenChameleon is fixed when `getInstance` is called
(there is no default function), and it does two jobs: it is what users get when no experiment is live, and
it fixes the shape every stored payload must have. Both recipes below keep the computed default applying
whenever no arm is served.

**Recipe 1: branch on `variation`.** `variation` is `null` whenever the user is in no experiment: nothing live,
an invalid id, a user outside every range. Use the computed default exactly then, and keep a
representative default for the shape, built by the same function so the two cannot drift:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; country: string }

interface Page {
  layout: string
  trialDays: number
}

function buildDefault(country: string): Page {
  return { layout: country === 'US' ? 'classic' : 'compact', trialDays: 7 }
}

const paywall = chameleon.getInstance('paywall', { default: buildDefault('US') })

const view = paywall.getVariation(user.id)
const page = view.variation === null ? buildDefault(user.country) : view.data
```

**Recipe 2: arms hold only what they change.** When the arms should vary the computed default rather than
replace it, give `getInstance` a `validate` guard (it replaces the shape check) and make the arms partial
payloads; the request's default is the base that the arm is laid over, so it applies in every case, forced
views included:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; country: string }

interface Page {
  layout: string
  trialDays: number
}

function buildDefault(country: string): Page {
  return { layout: country === 'US' ? 'classic' : 'compact', trialDays: 7 }
}

function isOverride(payload: unknown): payload is Partial<Page> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false
  const { layout, trialDays } = payload as Record<string, unknown>
  return (
    (layout === undefined || typeof layout === 'string') &&
    (trialDays === undefined || typeof trialDays === 'number')
  )
}

const paywall = chameleon.getInstance<Partial<Page>>('paywall', {
  default: {},
  validate: isOverride,
})

const page: Page = { ...buildDefault(user.country), ...paywall.getVariation(user.id).data }
```

In recipe 2 the stored experiment is `control: { name: 'control', data: {} }` and a variation such as
`{ name: 'slideshow', data: { layout: 'slideshow' } }`. One thing to remember: assignment does not read the
payload, so changing what a computed default returns never moves anybody between arms.

## 7. Writes and errors

The old write calls had three outcomes: validation failures **rejected** with an `Error` whose message was
free text; storage failures **rejected** in `createExperiment` and the translation functions but resolved
**`null`** in `activateExperiment`, `deactivateExperiment`, `archiveExperiment` and `unarchiveExperiment`;
and `null` also came back when the instance had not finished loading. Success was the string `'success'`.
In OpenChameleon every failure rejects with a typed error and a stable `code`, and success resolves the
experiment as it now is. Code that tested `=== null` for "not applied" becomes a `try`/`catch`.

| Old behaviour                                                                                                           | New code (verified in code; the codes marked "run" were also provoked)                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `null`: not initialised yet                                                                                             | cannot happen: `create()` is awaited                                                                                              |
| `null`: a storage error (activate, deactivate, archive, unarchive)                                                      | `STORAGE_FAILED` (`StorageError`), `STORE_ACCESS_DENIED` and `STORE_UNREACHABLE` only at startup                                  |
| rejected: invalid input (names, ids, objects)                                                                           | `INVALID_NAME` (run)                                                                                                              |
| rejected: payload does not match the template                                                                           | `INVALID_PAYLOAD` (run)                                                                                                           |
| accepted, but invalid splits became an equal split                                                                      | `INVALID_SPLIT_TABLE` (run): whole-number percentages, one per arm, adding to 100                                                 |
| rejected: more than 10 experiments in an instance                                                                       | no count limit; `DOCUMENT_TOO_LARGE` when the document would pass `maxDocumentBytes` (1 MiB by default)                           |
| rejected: the key exists and is active; or silently overwrote an inactive one                                           | `EXPERIMENT_EXISTS` (run) in every state: creating an existing name is refused                                                    |
| rejected: "already an active experiment"                                                                                | `ANOTHER_EXPERIMENT_LIVE` (run): deactivate first, or use `swapExperiment`                                                        |
| rejected: "does not exist"                                                                                              | `NOT_FOUND` (run)                                                                                                                 |
| rejected: "not active, cannot deactivate"                                                                               | `INVALID_STATE` (run)                                                                                                             |
| archived the live experiment and wedged the instance                                                                    | `EXPERIMENT_IS_LIVE` (run): nothing changes; deactivate first                                                                     |
| `deleteExperiment` returned `{}` and did nothing                                                                        | works, for an archived experiment only; `NOT_ARCHIVED` (run) for any other                                                        |
| translations refused while the experiment was active                                                                    | overlays change on a live experiment as a new revision; `LOCALES_INCOMPLETE` (run) when the arms would not cover the same locales |
| two writers: the later one silently erased the earlier                                                                  | `CONFLICT`: nothing was written; read again and retry                                                                             |
| splits, arm names or the set of arms changed after the experiment has been live, or on a draft made with `continueFrom` | `LIVE_CHANGE_REFUSED`: make a new experiment; payloads and overlays of existing arms can still change                             |

Every error is a `ChameleonError` with a `code`; branch on the code, which keeps working when two copies of the
package are loaded and `instanceof` cannot match. The full list, with what a user sees for each, is the
[errors table](../packages/openchameleon/README.md#errors).

```ts
import { ChameleonError, type ExperimentRef, type ManagementHandle } from 'openchameleon'

declare const admin: ManagementHandle

function codeOf(error: unknown): string | undefined {
  return error instanceof ChameleonError ? error.code : undefined
}

/** The mechanical port of `if (result === null)`: a result that says what happened. */
export async function attempt<T>(
  call: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  try {
    return { ok: true, value: await call() }
  } catch (error) {
    const code = codeOf(error)
    if (code === undefined) throw error // not ours: a bug or a runtime failure
    return { ok: false, code }
  }
}

/** A lost race is the one error worth retrying: the call re-reads the store, so a second try is current. */
export async function withRetry<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
  for (let n = 1; ; n += 1) {
    try {
      return await call()
    } catch (error) {
      if (codeOf(error) !== 'CONFLICT' || n >= attempts) throw error
    }
  }
}

const ref: ExperimentRef = { name: 'paywall-2026' }
const result = await attempt(() =>
  withRetry(() => admin.activateExperiment(ref, { operator: 'release-bot' })),
)
if (!result.ok) {
  // result.code is one of the stable codes: ANOTHER_EXPERIMENT_LIVE, NOT_FOUND, INVALID_STATE, ...
}
```

Two outcomes need your decision rather than a mapping. `ANOTHER_EXPERIMENT_LIVE` is a refusal, not a
race: your code asked for something the instance rules out, so surface it or switch to `swapExperiment`. And
a change that leaves the document exactly as it is resolves without writing, where the old library wrote
anyway.

## 8. Admin APIs built on the old experiment shape

An admin screen or API that returned the stored experiment as the old library kept it can be ported field by
field. State, revision and every time come from the experiment's history, which only grows; none is
stored twice.

| Old stored experiment (`mainIndex.experiments[name-id]`)                                                                                      | OpenChameleon `Experiment`                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name` (free text)                                                                                                                            | `name` (the key) and `label` (the old free text, optional)                                                                                                                                                              |
| `id`                                                                                                                                          | gone: the name is the id                                                                                                                                                                                                |
| `control`, `variations[]`: `{ name, id, data, url }`                                                                                          | `control`, `variations[]`: `{ name, data, locales }`; `url` is gone (payloads are stored once, inside the instance's document)                                                                                          |
| `variationsMap`                                                                                                                               | gone: derived on demand; find an arm by name                                                                                                                                                                            |
| `splits` (percentages; `[]` or invalid meant equal)                                                                                           | `splits` (whole-number percentages, control first, always valid and explicit)                                                                                                                                           |
| `translationsMap`, `translatedVariationsMap`                                                                                                  | each arm's `locales`: locale tag to overlay, in the payload's own shape ([section 9](#9-translations))                                                                                                                  |
| `createdAt` (milliseconds since the epoch)                                                                                                    | `createdAt`, an ISO 8601 UTC string with milliseconds, computed from the history                                                                                                                                        |
| `activatedAt` (milliseconds, last activation)                                                                                                 | `activatedAt` (ISO string, last activation; a swap that made it live counts), or `null`                                                                                                                                 |
| `activatedDeactivatedAtMap` (`{ activatedMs: deactivatedMs or null }`)                                                                        | `history`: an `activate` entry and a `deactivate` entry per period, each with its time, revision and operator; `deactivatedAt` is the last stop                                                                         |
| `archivedAt`                                                                                                                                  | `archivedAt`, set only while the experiment is archived (the old field stayed set after unarchiving)                                                                                                                    |
| `archivedUnarchivedAtMap`                                                                                                                     | `history`: `archive` and `unarchive` entries                                                                                                                                                                            |
| (no status field: live when `activeExperiment` named it; archived when it sat in `archive.json`; otherwise draft or stopped by `activatedAt`) | `state`: `draft`, `live`, `stopped` or `archived`                                                                                                                                                                       |
| (nothing)                                                                                                                                     | `revision` (starts at 1, rises with every payload or overlay change), `updatedAt`, `unit`, `continueFrom?`, and `history` entries `create`, `activate`, `deactivate`, `swap`, `update`, `label`, `archive`, `unarchive` |
| instance `template`                                                                                                                           | not stored in the bucket; it was only a shape check. The new default is the value your code served when `getVariation` returned `null` (section 1)                                                                      |
| instance `activeExperiment` (the `name-id` string)                                                                                            | `getActiveExperiment()`, or the experiment whose `state` is `live`                                                                                                                                                      |
| instance `hashSeed`, `skipTemplateValidation`                                                                                                 | each experiment has its own `seed` (the import copies `hashSeed` into it); `validate`                                                                                                                                   |

Two consequences. The old timestamps are milliseconds, the new ones are ISO strings: parse with `Date.parse` if
a client needs numbers. And the history is written at change time by the library's clock, so an experiment you
recreate by hand gets its `createdAt` from the day you recreate it. An experiment moved by
[`openchameleon import`](#16-moving-the-experiments) keeps its old times (verified in code,
`packages/cli/src/import/history-plan.ts`): `create` at the old `createdAt`; an `activate` and a `deactivate`
at the two ends of every span in `activatedDeactivatedAtMap`; when the map is empty, `activatedAt` is an open span, so an experiment that is live now gets one `activate` at `activatedAt`, and a stopped one carries no activation time, which the report names as not carried; an
`archive` and an `unarchive` at the two ends of every span in `archivedUnarchivedAtMap`, or at `archivedAt`
when an experiment filed in `archive.json` has no span that was carried. A time is carried only when it is a finite number from
1970 to year 9999 and is not later than the import; the entries are ordered by time and one that the
lifecycle would refuse from the state before it is dropped. Whatever is not carried is named per experiment
in the import's report (a missing creation time is replaced by the import time). The live experiment arrives
live, with its activation time (the import time when the old record holds no usable one); the import adds no
entry of its own. The operator of an old change was never recorded, so none is carried.

If the consumers of the old shape cannot change yet, a small function in your own code serves it from the new
state during the move. The swap case is the subtle one: a `swap` entry in an experiment's history either made
it live or stopped it, depending on whether it was live before.

```ts
import type { Experiment } from 'openchameleon'

const ms = (iso: string | null): number | null => (iso === null ? null : Date.parse(iso))

/** The old record for one experiment: ids are the names, times are milliseconds. */
export function toLegacyExperiment<T>(experiment: Experiment<T>) {
  const activatedDeactivatedAtMap: Record<string, number | null> = {}
  const archivedUnarchivedAtMap: Record<string, number | null> = {}
  let liveSince: number | null = null
  let archivedSince: number | null = null
  for (const entry of experiment.history) {
    const at = Date.parse(entry.at)
    const goesLive = entry.change === 'activate' || (entry.change === 'swap' && liveSince === null)
    const stops = entry.change === 'deactivate' || (entry.change === 'swap' && liveSince !== null)
    if (goesLive) {
      liveSince = at
      activatedDeactivatedAtMap[String(at)] = null
    } else if (stops && liveSince !== null) {
      activatedDeactivatedAtMap[String(liveSince)] = at
      liveSince = null
    } else if (entry.change === 'archive') {
      archivedSince = at
      archivedUnarchivedAtMap[String(at)] = null
    } else if (entry.change === 'unarchive' && archivedSince !== null) {
      archivedUnarchivedAtMap[String(archivedSince)] = at
      archivedSince = null
    }
  }
  return {
    name: experiment.label ?? experiment.name,
    id: experiment.name,
    control: {
      name: experiment.control.name,
      id: experiment.control.name,
      data: experiment.control.data,
    },
    variations: experiment.variations.map((arm) => ({
      name: arm.name,
      id: arm.name,
      data: arm.data,
    })),
    splits: experiment.splits,
    createdAt: Date.parse(experiment.createdAt),
    activatedAt: ms(experiment.activatedAt),
    archivedAt: ms(experiment.archivedAt),
    activatedDeactivatedAtMap,
    archivedUnarchivedAtMap,
    status: experiment.state,
  }
}

/** The old `getAllExperiments()` result, keyed by name instead of `name-id`. */
export function toLegacyIndex<T>(template: T, experiments: readonly Experiment<T>[]) {
  return {
    template,
    activeExperiment: experiments.find((experiment) => experiment.state === 'live')?.name ?? null,
    experiments: Object.fromEntries(
      experiments.map((experiment) => [experiment.name, toLegacyExperiment(experiment)]),
    ),
  }
}
```

New things an admin screen can show that the old one could not: the history with who did what
(`operator` is recorded as given and not verified), the revision a user saw (it is on every exposure), and
`updateExperiment`, which fixes a live experiment's payloads without moving anyone.

## 9. Translations

The old translation feature was never documented. Strings to translate were marked in a payload with a
`translate:` key prefix at creation; the library removed the prefix and recorded each marked string under a
path such as `cta[0].label`; each locale's translations were then uploaded as a map of those paths to
translated strings, one locale at a time, to a variation that was not live; and `getVariation(id, { locale })`
swapped in that locale's version of the variation by exact string match.

In OpenChameleon a locale is an **overlay** on the arm: a value in the payload's own shape holding only what
differs, stored on the arm in `locales`, keyed by locale tag. Objects in an overlay merge key by key into the
base payload; **an array or a plain value in the overlay replaces the base's whole**. So a path that goes
through an array (`cta[0].label`) becomes the whole `cta` array in the overlay. The arms of an experiment must
cover the same locales (`LOCALES_INCOMPLETE` otherwise); an overlay of `{}` means "the base payload".

**Which overlay a request gets.** `getVariation(id, { locale })` matches the way the library reads locale tags, not
by exact string. Verified in the serve code: the requested tag is made canonical (an underscore is read as a hyphen,
and `es-mx`, `es_MX` and `es-MX` are the same
tag, as `Intl.getCanonicalLocales` writes it, and a stored overlay's key is made canonical the same way); the arm's
overlay for that tag is used if there is one; otherwise, for a tag with a region or script (`es-MX`), the overlay
for its language alone (`es`); otherwise the arm's base payload. So `es-MX` gets an `es` overlay where the old
library, which matched the locale string exactly, served the base payload. An absent, `null`, non-string or
ill-formed locale, and one longer than 35 characters, means no locale: the base payload, with no error and no log
line. An arm with no overlays ignores the locale. Two keys in one arm that are the same tag in different spelling
(`es-MX` and `es-mx`) are refused (a write fails with `INVALID_NAME`, and a stored document with two such keys is refused when read), so convert an old locale list to canonical tags once.

A worked conversion of one variation, both ways. The old library stored this base payload, and these maps for
the Spanish locale (the `default` map is the base strings under their paths):

```js
// base payload, as stored after the translate: prefixes were removed
{ headline: { title: 'Try it free' }, bullets: { items: ['One', 'Two'] },
  cta: [{ label: 'Start' }, { label: 'Skip' }], price: 5 }

// translationsMap[variationKey].es
{ 'headline.title': 'Pruébalo gratis', 'bullets.items': ['Uno', 'Dos'],
  'cta[0].label': 'Empezar', 'cta[1].label': 'Omitir' }
```

The OpenChameleon arm is that base payload plus this overlay (`price` is absent because it is unchanged):

```json
{
  "headline": { "title": "Pruébalo gratis" },
  "bullets": { "items": ["Uno", "Dos"] },
  "cta": [{ "label": "Empezar" }, { "label": "Omitir" }]
}
```

The two directions in code, with the example above run through both:

```ts
import assert from 'node:assert/strict'
import type { JsonValue } from 'openchameleon'

type Step = string | number
type Tree = { [key: string]: JsonValue }

/** `cta[0].label` to `['cta', 0, 'label']`. */
function parsePath(path: string): Step[] {
  const steps: Step[] = []
  for (const part of path.split('.')) {
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part)
    if (match === null) throw new Error(`cannot read the path segment ${part}`)
    if (match[1] !== '') steps.push(match[1] as string)
    for (const index of (match[2] as string).matchAll(/\[(\d+)\]/g)) steps.push(Number(index[1]))
  }
  return steps
}

function child(value: JsonValue, step: Step): JsonValue {
  return Array.isArray(value)
    ? (value[step as number] as JsonValue)
    : (value as Tree)[step as string]!
}

/** Old `{ path: translated string }` map to an overlay for `base`: objects down to the first array, then the whole array. */
export function pathsToOverlay(base: JsonValue, paths: Record<string, JsonValue>): JsonValue {
  const translated = structuredClone(base)
  const overlay: Tree = {}
  for (const [path, text] of Object.entries(paths)) {
    const steps = parsePath(path)
    let node: JsonValue = translated
    for (const step of steps.slice(0, -1)) node = child(node, step)
    const last = steps[steps.length - 1] as Step
    if (Array.isArray(node)) node[last as number] = text
    else (node as Tree)[last as string] = text
    const firstIndex = steps.findIndex((step) => typeof step === 'number')
    const keys = (firstIndex === -1 ? steps : steps.slice(0, firstIndex)) as string[]
    let into = overlay
    for (const key of keys.slice(0, -1)) into = (into[key] ??= {}) as Tree
    let value: JsonValue = translated
    for (const key of keys) value = child(value, key)
    into[keys[keys.length - 1] as string] = value
  }
  return overlay
}

/** An overlay back to the old `{ path: string }` map: every string and every array of strings, by its path. */
export function overlayToPaths(overlay: JsonValue, at = ''): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  if (typeof overlay === 'string') return { [at]: overlay }
  if (Array.isArray(overlay)) {
    if (overlay.every((item) => typeof item === 'string')) return { [at]: overlay }
    overlay.forEach((item, i) => Object.assign(out, overlayToPaths(item, `${at}[${i}]`)))
  } else if (overlay !== null && typeof overlay === 'object') {
    for (const [key, item] of Object.entries(overlay))
      Object.assign(out, overlayToPaths(item, at === '' ? key : `${at}.${key}`))
  }
  return out
}

const base: JsonValue = {
  headline: { title: 'Try it free' },
  bullets: { items: ['One', 'Two'] },
  cta: [{ label: 'Start' }, { label: 'Skip' }],
  price: 5,
}
const paths = {
  'headline.title': 'Pruébalo gratis',
  'bullets.items': ['Uno', 'Dos'],
  'cta[0].label': 'Empezar',
  'cta[1].label': 'Omitir',
}
const overlay = pathsToOverlay(base, paths)
assert.deepEqual(overlay, {
  headline: { title: 'Pruébalo gratis' },
  bullets: { items: ['Uno', 'Dos'] },
  cta: [{ label: 'Empezar' }, { label: 'Omitir' }],
})
assert.deepEqual(overlayToPaths(overlay), paths)
```

Limits of the conversion: it reads the old path syntax (`a.b[0].c`), so a payload key that itself contains a
dot or a bracket is ambiguous in the old format and must be converted by hand; and `overlayToPaths` returns the
paths of every string in the overlay, which is what the old upload took.

**Editing one locale's overlay with the management calls.** The old functions (`upsertTranslationsForVariation`,
`removeTranslationsForVariation`, `getTranslationsMapForVariation`, `getAvailableTranslationsLocalesForVariation`,
`getTranslatedVariation`) are gone; to preview a locale of an arm, use `getVariation(id, { force, locale })`. Three facts decide the recipe, all verified in code. `updateExperiment`
**replaces the whole arm** it is given, base payload and every overlay, so build the arm from a current copy
and send it straight away: `chameleon.manage(name).getAllExperiments()` lists what this server last refreshed, which can be stale, so open a fresh static `OpenChameleon.manage` handle right before the write, as below. The arms of an experiment must cover the same locales, so adding or removing a
locale takes **one call that names every arm**; a call that changes one arm's locales alone is refused with
`LOCALES_INCOMPLETE` (run). And overlays can change while the experiment is live: it is a new revision, and
nobody moves.

```ts
import { OpenChameleon, type ArmInput, type JsonValue, type ManagementHandle } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

interface CurrentArm {
  readonly name: string
  readonly data: unknown
  readonly locales: { readonly [tag: string]: JsonValue }
}

function armWith(arm: CurrentArm, locales: Record<string, JsonValue>): ArmInput<JsonValue> {
  return { name: arm.name, data: arm.data as unknown as JsonValue, locales }
}

/** Set one locale's overlay on every arm of an experiment; `overlays` maps an arm name to its overlay. */
export async function setLocale(
  admin: ManagementHandle,
  experiment: string,
  locale: string,
  overlays: Readonly<Record<string, JsonValue>>,
  operator: string,
) {
  const current = admin.getAllExperiments().find((candidate) => candidate.name === experiment)
  if (current === undefined) throw new Error(`no experiment called ${experiment}`)
  const edit = (arm: CurrentArm) =>
    armWith(arm, { ...arm.locales, [locale]: overlays[arm.name] ?? {} })
  return admin.updateExperiment(
    { name: experiment },
    { control: edit(current.control), variations: current.variations.map(edit) },
    { operator },
  )
}

/** Remove one locale from every arm. */
export async function removeLocale(
  admin: ManagementHandle,
  experiment: string,
  locale: string,
  operator: string,
) {
  const current = admin.getAllExperiments().find((candidate) => candidate.name === experiment)
  if (current === undefined) throw new Error(`no experiment called ${experiment}`)
  const edit = (arm: CurrentArm) => {
    const { [locale]: _removed, ...rest } = arm.locales
    return armWith(arm, rest)
  }
  return admin.updateExperiment(
    { name: experiment },
    { control: edit(current.control), variations: current.variations.map(edit) },
    { operator },
  )
}

// Open the handle just before the change: it lists the document as it was when it was opened.
const admin = await OpenChameleon.manage('paywall', {
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
})
await setLocale(
  admin,
  'paywall-2026',
  'es',
  { control: { cta: [{ label: 'Empezar' }] }, slideshow: {} },
  'release-bot',
)
```

To list the locales an arm has, read its `locales` keys (the old `getAvailable…Locales…` function). The CLI does
the same with a file: `openchameleon update paywall paywall-2026 fix.json`, where the file holds the arms with
their `locales` ([the update command](../packages/cli/README.md#update)).

## 10. Tests

Applications tested against `aws-chameleon` by mocking the module globally (a test framework's module mock
that replaced `getInstance`) or by spying on it, because the real one talked to S3 and started a timer on
`require`. OpenChameleon has no import side effects, so there is nothing to mock out, and **there is no
in-memory adapter**. Two patterns replace the mock:

**The real library on the file adapter in a temporary folder.** The file adapter behaves like the bucket,
conditional writes included, so a test can create and activate real experiments and read real exposures.
It is for one machine only, which a test is:

```ts
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { OpenChameleon, file, type ExposureEvent } from 'openchameleon'

test('a user in the live experiment gets the arm and one exposure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'experiments-'))
  const exposures: ExposureEvent[] = []
  const chameleon = await OpenChameleon.create({
    storage: file({ dir }),
    onExposure: (event) => exposures.push(event),
  })
  try {
    const paywall = chameleon.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    await paywall.createExperiment(
      { name: 'paywall-2026' },
      { name: 'control', data: { layout: 'classic', trialDays: 7 } },
      [{ name: 'slideshow', data: { layout: 'slideshow', trialDays: 7 } }],
      [0, 100], // control gets nobody, so the arm is certain
    )
    await paywall.activateExperiment({ name: 'paywall-2026' })

    const view = paywall.getVariation('user-1')
    assert.equal(view.variation, 'slideshow')
    assert.equal(view.data.layout, 'slideshow')
    assert.equal(exposures.length, 1) // onExposure runs while getVariation runs
  } finally {
    await chameleon.close()
    await rm(dir, { recursive: true })
  }
})
```

A change made through a handle is visible to that handle at once; another handle on the same folder sees it at its
next refresh, so give a second handle a small `refreshIntervalMs`. The folder must exist before the library
starts (`mkdtemp` makes it).

**A fake for code that only calls `getVariation`.** When the code under test takes the instance, type its
parameter as the small part it uses and pass a plain object:

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Instance } from 'openchameleon'

interface Page {
  layout: string
  trialDays: number
}

function trialDays(paywall: Pick<Instance<Page>, 'getVariation'>, userId: string): number {
  return paywall.getVariation(userId).data.trialDays
}

test('the trial length comes from the variation', () => {
  const fake: Pick<Instance<Page>, 'getVariation'> = {
    getVariation: () => ({
      data: { layout: 'slideshow', trialDays: 14 },
      variation: 'slideshow',
      experiment: 'paywall-2026',
    }),
  }
  assert.equal(trialDays(fake, 'user-1'), 14)
})
```

`openchameleon/testing`, the package's testing entry point, is **not** an application test helper: it is the
conformance suite for storage adapters (`conformanceChecks`, `probeStaleWrite`). You need it only if you write
an adapter of your own; applications use the two patterns above.

## 11. Exposure

`aws-chameleon` recorded nothing about who saw what, so applications built their own: typically a record
written only when some condition held (a user's analytics consent, an opt-out flag), behind a switch of their
own, and de-duplicated so one user counted once. OpenChameleon records by construction, and it is in one
place: `onExposure` is called when a user is put in a variation and shown it, which is when `getVariation` puts an
id in an arm. The default, a forced view, an invalid id and a user in no range record nothing. Send it to your
analytics; the library sends nothing anywhere itself.

| What the application built                        | What it becomes                                                                                                                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| call the recorder after `getVariation`            | delete it: `onExposure` is called for you, with the experiment, the variation, the unit, the id, the revision and an `exposureKey`                         |
| only when a condition holds (consent, an opt-out) | decide inside `onExposure`; see the recipe below                                                                                                           |
| behind its own on/off switch                      | the same check at the top of `onExposure`                                                                                                                  |
| de-duplicate per user                             | drop repeats by `exposureKey`; the library keeps no record of who it has seen. [The usage guide's recipe](usage.md#drop-repeated-exposures) has three ways |
| staff and test accounts excluded                  | [drop them in `onExposure`](usage.md#do-not-count-staff-and-test-accounts), or use `force`, which never records                                            |

The one difference to design for is the condition. `onExposure` has no request in its arguments, but it is
called synchronously inside `getVariation` (verified in code; run), so Node's `AsyncLocalStorage` carries the
request's facts to it:

```ts
import { AsyncLocalStorage } from 'node:async_hooks'
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }
declare function handle(): void

const request = new AsyncLocalStorage<{ analyticsAllowed: boolean }>()

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
  onExposure: (event) => {
    // The old rule: record only when the request allowed it.
    if (request.getStore()?.analyticsAllowed === false) return
    analytics.track('exposure', event)
  },
})

// In the request middleware, around the code that calls getVariation:
request.run({ analyticsAllowed: true }, () => handle())
```

Call `getVariation` where the result is used, not early for every request: an exposure is recorded each time it
puts an id in an arm, so calling it early for users who never see the variation counts people who saw nothing.
Delivery is at least once and every repeat carries the same `exposureKey`, so count unique users per
variation. If the application's own rule dropped exposures for a reason other than the request (an outage of the
tracker), do not carry that over silently: a dropped exposure cannot be recovered.

## 12. Keeping users in their arm

`openchameleon import` keeps every user in the arm they had, so a running experiment moves without stopping. Both
libraries hash the id with MurmurHash3 into 10,000 positions; the import copies the instance's `hashSeed` (`1` when
none was stored) onto each experiment and writes the bucket counts that hold the same positions as the old, inclusive,
bounds, so 50/50 becomes 5,001/4,999 ([the rule and a table](../packages/cli/README.md#seed-and-counts)).

```text
 aws-chameleon   [ paywall-test, live, unchanged ..................... ]
                                  import            flip the instance
 OpenChameleon                    [ paywall-test, live, same seed and counts ........ ]
 a user's arm    control ───────────────────────────────────────────────────► control
```

What it needs from you:

- **Ids passed as text.** The old library gave every number the same arm ([section 4](#4-results)); no import can
  reproduce that.
- **No experiment change in either library after the import**, until you no longer want to go back
  ([rolling back](#rolling-back)). A change in the old library is not carried by itself: running the import again adds
  new experiments, and stops with a blocker for a live one that was stopped, replaced or edited, since it never changes
  anything in the new store. An edited experiment that is not live is reported `exists` and left as it is, and the run
  exits 1 until you `--skip` it. An instance deleted from the old store is not noticed, and stays live in the new one.
- **Proof.** `--check-ids` compares the old arm with the new one for your own ids
  ([checking with your own ids](../packages/cli/README.md#checking-with-your-own-ids)). It reads the seed and table
  from the old bucket, not from your running servers, so where your analytics recorded arms, compare a sample with
  those too.
- **What cannot be carried stops the run.** A live experiment with a table that left users out, say, means nothing is
  written ([nothing by halves](../packages/cli/README.md#nothing-by-halves)).

**An experiment you recreate by hand** is a new one: it draws a seed of its own, so its users are drawn fresh. Recreate
only between experiments, give it a new composite string ([section 5](#5-ids-stored-outside-the-library), choice A),
and do not pool the two. `continueFrom` keeps arms only from one OpenChameleon experiment to the next.

## 13. Operations

**Refresh.** The old library re-downloaded every registered instance's index (and the root index) every
`CHAMELEON_REFRESH_RATE` minutes, five by default. OpenChameleon refreshes every `refreshIntervalMs`, **30
seconds by default** (verified in code), each wait the interval within plus or minus 10 %. A change made
through the library or the CLI reaches every server within one interval plus the time a pass takes. If you want the old
cadence and request cost, set `refreshIntervalMs: 300_000`.

**What it costs.** At startup `create()` makes one listing of the store (every key under the prefix, 1,000
per call) and reads **every** instance document under it, eight at a time, including instances this process never
asks for; the old library loaded only the instances the code had registered. A refresh makes one listing and
reads only the documents whose version changed, so a refresh where nothing changed is one listing call and no
reads (verified in code; the S3 adapter's `ETag` is the version). A document holds one instance's experiments,
payloads and history inline; archived experiments stay in the document but are not held in memory. Derived
arithmetic, not measured: at the default interval a server makes 86,400 / 30 = 2,880 listing calls a day, and at the
old five minutes 288; the old library made 288 × (instances + 1) reads a day per server. **Startup and
refresh are measured only over a local folder**, not against a bucket
([limits and scale](limits-and-scale.md)). If you have many instances, measure `create()`
against your own bucket before the cutover. Give the documents a dedicated prefix or bucket, because the
listing walks every key under the prefix.

**IAM.** The library never creates a bucket.

| Role                   | aws-chameleon needed                                                                       | OpenChameleon needs                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| every server           | `s3:CreateBucket`, `s3:ListBucket`, `s3:GetObject` and `s3:PutObject` (read in its source) | `s3:GetObject` on `BUCKET/PREFIX/*` and `s3:ListBucket` on `BUCKET` with an `s3:prefix` condition of `PREFIX/*` |
| the CLI and admin code | the same                                                                                   | the same, plus `s3:PutObject` on `BUCKET/PREFIX/*`                                                              |
| creating the bucket    | every server, at startup                                                                   | a separate setup role, once ([the quickstart](usage.md#1-create-the-bucket))                                    |
| `s3:DeleteObject`      | not used                                                                                   | never granted: nothing in OpenChameleon deletes                                                                 |

After the cutover, remove `s3:CreateBucket` and the write permission from the roles that only served users; that
is the point of the move. The S3 adapter's [permissions](../packages/s3/README.md#permissions) and `expectedBucketOwner`
option are the reference.

**Watching it.** Pass a `logger` and the three hooks, and alert on `DOCUMENT_REFUSED` and `CONFIG_STALE` at least
([the usage guide](usage.md#9-watch-it-run)). The old library wrote to the console only, and its failures were
silent.

## 14. Runbooks and scripts

Runbooks and scripts that read the old bucket with the AWS CLI need the new layout in mind.

```text
 aws-chameleon                                        OpenChameleon
 ───────────────────────────────────────────          ─────────────────────────────────────
 <bucket>/index.json                                  (none: the instances are the listing)
 <bucket>/<instance>/index.json                       <bucket>/<prefix><instance>.json
   template, hashSeed, activeExperiment,                formatVersion and every experiment: arms,
   every experiment with payloads                       seed, splits, locales, history
 <bucket>/<instance>/archive.json                     (inside <instance>.json; archived experiments
                                                        are not held in memory)
 <bucket>/<instance>/<exp>-<id>/<var>-<id>.json       (none: one copy of each payload)
                                                      <bucket>/<prefix>.openchameleon-init  (the setup probe)
```

| Runbook step with the old bucket                        | Now                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `aws s3 ls s3://old/` to list instances                 | `openchameleon list` (instances, live experiment and label)                                                                           |
| read `activeExperiment` from `<instance>/index.json`    | `openchameleon list`, or `openchameleon show <instance>` (live experiment first)                                                      |
| read the experiments of an instance                     | `openchameleon show <instance>`; `--json` prints the stored document; `--state`, `--search` or a name narrow it                       |
| read `archive.json`                                     | `openchameleon show <instance>`: archived experiments come last, marked `[archived]`                                                  |
| edit `index.json` by hand to change the live experiment | `openchameleon activate`, `deactivate` or `swap`; never edit the document by hand                                                     |
| check a file before creating an experiment              | `openchameleon validate <file>`: no store, no config file, writes nothing                                                             |
| copy an older object version back to undo a change      | still works on a versioned bucket: copy the older version of `<prefix><instance>.json` back; servers pick it up at their next refresh |
| delete an instance's folder                             | deactivate, wait for every server to refresh, then delete the one file (`aws s3 rm`); see below the table                             |
| back up the instances                                   | copy the bucket's objects; a versioned bucket keeps every write                                                                       |

No command or call deletes a file. To remove an instance, deactivate its experiment, wait until every
server has refreshed (about 33 seconds with the default interval), then delete its file with your
storage tool. A store whose last file is deleted keeps serving what servers hold.

The CLI's verbs are `init`, `list`, `show`, `validate`, `create`, `update`, `activate`, `deactivate`, `archive`,
`unarchive`, `delete` and `swap`, with `--env`, `--operator` and `--yes` (a script has no terminal to confirm on,
so it passes `--yes` to `activate`, `deactivate`, `swap` and `delete`). The exit codes are 0 success, 1 refused,
2 conflict, 3 not found, 4 store unusable and 64 wrong usage. The
[CLI README](../packages/cli/README.md) has every command with its output.

**Swapping in one call.** The old way to replace the live experiment was `deactivateExperiment` then
`activateExperiment`, with a window in between in which every user got `null`. `swapExperiment` (CLI:
`openchameleon swap <instance> <from> <to>`) stops one and starts another in a single write, so no request
sees the default in between:

```sh
npx openchameleon swap paywall paywall-2026 paywall-2027 --env production --operator release-bot --yes
```

**An application's own command-line tool** that wrapped the old calls becomes a script over the static
management handle, which reads one document and starts no timer. Map the error classes to exit codes the way the
CLI does, so shell callers keep working:

```ts
import { ChameleonError, OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

/** The CLI maps by error class: conflict 2, not found 3, store problems 4, any other refusal 1. */
function exitCodeOf(error: ChameleonError): number {
  switch (error.name) {
    case 'ConflictError':
      return 2
    case 'NotFoundError':
      return 3
    case 'StartupError':
    case 'StorageError':
      return 4
    default:
      return 1 // ValidationError
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const [action, instance, experiment, replacement] = argv
  if (instance === undefined || experiment === undefined) {
    console.error(
      'usage: experiments <activate|deactivate|swap> <instance> <experiment> [replacement]',
    )
    return 64
  }
  const operator = { operator: process.env.USER ?? 'script' }
  try {
    const admin = await OpenChameleon.manage(instance, {
      storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
    })
    if (action === 'activate') await admin.activateExperiment({ name: experiment }, operator)
    else if (action === 'deactivate')
      await admin.deactivateExperiment({ name: experiment }, operator)
    else if (action === 'swap' && replacement !== undefined)
      await admin.swapExperiment({ name: experiment }, { name: replacement }, operator)
    else return 64
    return 0
  } catch (error) {
    if (!(error instanceof ChameleonError)) throw error
    console.error(`${error.code}: ${error.message}`)
    return exitCodeOf(error)
  }
}
```

## 15. Rolling out

The old library can run next to the new one. It brings its own AWS SDK (`aws-sdk`, version 2), the new
adapter brings `@aws-sdk/client-s3` (version 3): different packages with different names, so they install together
and share the process's credentials and role. The old library still starts its cron and reads its
`CHAMELEON_*` variables at `require` time, so leave them in place until it is gone.

```text
 1  new bucket, roles, init ─► 2  install both ─► 3  import the experiments (live stays live)
                                                     │
 6  remove the old library ◄─ 5  flip one instance ◄─ 4  deploy: new library started, not asked for users
    and its permissions          at a time              (prove startup, refresh, logging, permissions)
```

1. **Prepare the new store** ([section 1](#1-install-and-setup)): the bucket, the read-only server role, the
   management role, `openchameleon init`.
2. **Install the new packages** and start the library at application startup
   ([section 2](#2-handles-created-at-module-load-in-commonjs)), with the old one still serving.
3. **Import the experiments** ([section 16](#16-moving-the-experiments)); each arrives in the state it was in, so
   the live one is live in the new store. Nothing is assigned or recorded until your code calls the new
   `getVariation`. From here, make no experiment change in either library ([rolling back](#rolling-back)).
4. **Deploy and watch.** With no call to the new `getVariation` yet, the deployed code must start (`create()`
   resolves), list the instances you imported, refresh without `REFRESH_FAILED` and show no `DOCUMENT_REFUSED` or
   `INVALID_PAYLOAD`. This proves the roles, the region, the prefix and the payload shapes before a single user
   depends on them.
5. **Flip one instance at a time**, behind a switch you can flip back. While both stores hold what the import left,
   both libraries give a user the same arm, so the flip and a flip back move nobody. A list of instance names in your own configuration is enough:

```ts
declare function fromOld(
  instance: string,
  userId: string,
): { data: unknown; variation: string | null }
declare function fromNew(
  instance: string,
  userId: string,
): { data: unknown; variation: string | null }

// Instances served by OpenChameleon, e.g. EXPERIMENTS_ON_OPENCHAMELEON=paywall,checkout
const onNew = new Set((process.env.EXPERIMENTS_ON_OPENCHAMELEON ?? '').split(',').filter(Boolean))

// The import renames an instance whose old name is not a valid key; its SUMMARY lists these.
const newNames: Readonly<Record<string, string>> = { 'Check Out': 'check-out' }

export function variation(instance: string, userId: string) {
  return onNew.has(instance)
    ? fromNew(newNames[instance] ?? instance, userId)
    : fromOld(instance, userId)
}
```

The flip for an instance is adding its name to the list. Call exactly one library per request. The old library records
nothing, but if your application has its own recorder around `fromOld`, calling both would record one user twice.

6. **Soak, then end the freeze.** Stay frozen for a period your team chooses, long enough that a problem would have
   shown: at least a full cycle of your traffic, such as a week or two. Ending the freeze is deciding not to go back.
7. **Remove the old library** once every instance is on the new one and the freeze has ended: uninstall
   `aws-chameleon`, delete the `CHAMELEON_*` variables, remove `s3:CreateBucket` and the write permission from the
   serving roles, remove the compatibility shims from [section 4](#4-results) and
   [section 5](#5-ids-stored-outside-the-library) that you no longer need, and leave the old bucket in place
   (versioned) as the record of the old experiments. Keep it until nothing needs its history.

### Rolling back

Going back is taking the instance's name off the list. It moves nobody **only if nothing changed in either store since
the import**. Nothing carries a change from the new store back to the old bucket, so keep experiment changes frozen in
**both** libraries, from the import until the soak ends.

```text
 import ─► flip instances ─► soak (frozen in BOTH) ─► lift the freeze ─► remove the old library
   └──────── going back moves nobody ──────────┘   └─► no way back without re-drawing users
```

If something was changed in the new store anyway and you go back, the old library serves what its bucket still holds:

| Changed in the new store      | After going back                                                                        | To redo by hand in the old library                              |
| ----------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| an experiment was stopped     | the old library still runs it: users are in arms again                                  | deactivate it                                                   |
| an imported one was activated | the old library does not run it                                                         | activate it                                                     |
| a new experiment was started  | the old library does not know it: its users get whatever the old bucket serves, or none | create it again; it draws users afresh, so do not pool the data |
| payloads or splits changed    | users see the old ones, and a changed split moves them back                             | make the same change                                            |

Exposures your analytics received from the new library stay: for an experiment that was changed, treat the data from
both sides of the return as separate. If you wrote new names into your own data
([section 5](#5-ids-stored-outside-the-library)), the old library needs the old ones again.

## 16. Moving the experiments

`openchameleon import` moves the experiments for you: it reads the old bucket, converts what is in it with the key
rule of [section 5](#5-ids-stored-outside-the-library) and the overlays of [section 9](#9-translations), builds
each instance's document with the library (so every rule a write meets applies) and, when you ask, writes it.
Everything below was read in `packages/cli/src/commands/import.ts` and `packages/cli/src/import/`; the flags,
the report and the errors are in the
[CLI README](../packages/cli/README.md#importing-an-aws-chameleon-bucket).

```sh
openchameleon import --from-bucket old-experiments --from-prefix prod/ --env production --defaults defaults.json
```

1. **Write the defaults file.** The old `template` was only a shape check, so the import cannot know what your
   code served when `getVariation` returned `null`. `--defaults` is a JSON object from each old instance name to
   that value ([section 1](#1-install-and-setup), [section 6](#6-defaults-computed-per-request)). An instance with
   no default is reported and not imported, and a dry run lists them all, so one pass fills the file in.
2. **Run it as a dry run, with your ids.** Without `--apply` nothing is written to any store; the report lists, per
   instance and experiment, the old name and the new, the state, the seed, counts and shares carried, a status
   (`ready`, `alreadyImported`, `nothing`, `skipped` with the reason, `exists`, `leftOut`) and its warnings. Add `--check-ids ids.txt` (one
   id per line, UTF-8) to compare the old arm and payloads with the new ones; it exits 1 when anything differs. It never
   prints a payload, a translation, a default, an old template or an id.
3. **Read the report.** It ends with a `SUMMARY` that says what to do, with the flag to paste; add those flags to every
   later run.
4. **Run it again with `--apply` and `--map <path>`.** The map, `<path>.json` and `<path>.csv`
   ([section 5](#5-ids-stored-outside-the-library)), refuses to overwrite an existing file, so a second `--apply` needs a
   new name. Keep it under version control until the last row that needs it is gone. While any live experiment cannot be carried exactly, nothing is written and the
   report says what to do; `--skip <old instance>` or `--skip <old instance>/<old name-id>` leaves something out on
   purpose. The command exits 0 only when everything asked for is carried or already there, as a dry run does. The
   report ends with a summary, and the CLI README has
   [the whole day step by step](../packages/cli/README.md#the-day-step-by-step). To change anything old, copy the bucket
   to a folder on a disk that keeps upper and lower case, edit the copy and import it with `--from-dir`; every later run then reads that copy too. Each instance's document is created
   only if it does not exist; when the target already holds one, the new experiments are added after those already in
   it, against the version read, so nothing already there changes. A second run reports `alreadyImported` and
   succeeds; a different experiment under the same name is `exists` and never overwritten, and a live experiment in the
   new store that the old one does not serve blocks the run. A rerun never changes, stops or overwrites anything. A write
   that loses to
   another writer is built again from the document now there, up to three times (then exit 2).
5. **Flip your code** ([section 15](#15-rolling-out)).

**What it carries.** Names (made keys; the old text is kept as the `label`), arms and payloads, the seed, the split as
bucket counts (the equal split when the old library ran one: no table, a table of another length, or one starting with
`0`), the state (the live experiment arrives live), translations as overlays, an arm with no translation for a locale another arm
has gets `{}`, and the history with the old times ([section 8](#8-admin-apis-built-on-the-old-experiment-shape)).

**Proof on every run.** Apart from the converter, the import reads the old store's JSON again and compares it with the
finished documents: every live experiment keeps the same arm for every text id of 1 to 256 bytes, and every arm the same
payload for the base and every old locale tag. An instance listed as live and missing from the source, an unreadable
`archive.json`, or a source with no root `index.json` stops the run.

**Payload shapes.** A payload must have the shape of the default, unless your code passes its own `validate` to
`getInstance`; say so with `--custom-validate <old instance>`, and then the code must pass it or every user gets the
default. A changed default is also what users see whenever no experiment is live.

**What it does not carry.** The `template` and `skipTemplateValidation` (the default comes from `--defaults`), the
ids (the name is the id; they are in the map), `variationsMap` and the variation files (they repeat what the instance
index holds), any old time the new format cannot hold, the operator of an old change, the arm of an id your code passed
as a number or one over 256 bytes, and a locale that had texts but no finished translation, which nobody was served.
Translations are taken from `translatedVariationsMap`, which is what users were served. Old locale tags that are not
canonical or have no region are noted per instance, because the new library falls back from a region to its language
and the old one matched the tag exactly.

**The state each experiment arrives in** (verified in `convert.ts` and `history-plan.ts`):

- live now (the instance index names it and it is not archived): `live`, with its activation time, or the import time
  when the old record holds no usable one (with a note);
- live earlier but not now, with a closed span in `activatedDeactivatedAtMap`: `stopped`; with only an `activatedAt` and
  no map, no activation is carried (an open span cannot be true of an experiment that is not live), so it is a
  `draft`, and the report says it was stopped, arrives as a draft, and names the time as not carried;
- never activated: a `draft`, except that one archived and then unarchived is `stopped`, because the lifecycle makes an
  unarchived experiment stopped (with a warning);
- filed in `archive.json`: `archived`.

**What it touches.** It never changes or deletes an object it reads in the old bucket: the old store is opened
through a reader that can only list and get. It writes only through the target store (the usual `--env`,
`--bucket` and `--prefix` flags), and only with `--apply`; the target can be the same bucket as the old one under
another prefix. The old credentials need `s3:GetObject` and `s3:ListBucket`. `--from-dir` reads a local copy
(`aws s3 sync`), regular files only, if you would rather not give the command any access to the old bucket.

**Doing it by hand.** For a handful of experiments, when you cannot run the CLI against the old bucket and no user
needs to keep an arm, you can recreate each one yourself, as below. This path **draws users fresh** and keeps no old times: the history is written by the library's clock.
Take the old `<instance>/index.json` and `<instance>/archive.json` (`aws s3 cp s3://old-bucket/paywall/index.json .`),
decide which experiments move (a live experiment and any never-activated draft usually do), and convert each one
with the function below. It turns an old experiment into the arguments of `createExperiment`: free-text names
become keys (the old title is kept as the label), arms keep their payloads, translations become overlays, and the
old composite strings go into the map. An old `splits` that is empty or does not match the arms was an equal split
at run time, so it becomes an explicit one; for three arms 33/33/34 is not exact, and the function gives the extra
point to the first arms. `createExperiment` writes a draft; nothing is live and nobody is assigned.

```ts
import { readFileSync } from 'node:fs'
import { OpenChameleon, type ArmInput, type ExperimentSpec, type JsonValue } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare function toKey(text: string): string
declare function uniqueKey(text: string, taken: Set<string>): string
declare function pathsToOverlay(base: JsonValue, paths: Record<string, JsonValue>): JsonValue

interface OldArm {
  name: string
  id: string | number
  data: JsonValue
}

/** One entry of `experiments` in the old `<instance>/index.json` (or `archive.json`). */
interface OldExperiment {
  name: string
  id: string | number
  control: OldArm
  variations: OldArm[]
  splits: number[]
  /** `${arm.name}-${arm.id}` to locale (`default` or a tag) to the old path map. */
  translationsMap?: Record<string, Record<string, Record<string, JsonValue>>>
}

export interface Converted {
  spec: ExperimentSpec
  control: ArmInput<JsonValue>
  variations: ArmInput<JsonValue>[]
  splits: number[]
  /** For the section 5 map: the old composite strings. */
  legacy: { experiment: string; variations: Record<string, string> }
}

/** Whole-number percentages for `arms` arms, the extra points going to the first arms. */
export function equalSplits(arms: number): number[] {
  const each = Math.floor(100 / arms)
  const extra = 100 - each * arms
  return Array.from({ length: arms }, (_, i) => each + (i < extra ? 1 : 0))
}

export function convert(old: OldExperiment, takenExperiments: Set<string>): Converted {
  const armKeys = new Set<string>()
  const oldArms = [old.control, ...old.variations]
  const legacy: Converted['legacy'] = { experiment: `${old.name}-${old.id}`, variations: {} }

  const arms = oldArms.map((arm): ArmInput<JsonValue> => {
    const name = uniqueKey(arm.name, armKeys)
    legacy.variations[name] = `${arm.name}-${arm.id}`
    const maps = old.translationsMap?.[`${arm.name}-${arm.id}`] ?? {}
    const locales: Record<string, JsonValue> = {}
    for (const [locale, paths] of Object.entries(maps)) {
      if (locale !== 'default') locales[locale] = pathsToOverlay(arm.data, paths)
    }
    return { name, data: arm.data, locales }
  })

  // The arms of an experiment must cover the same locales; an overlay of {} means the base payload.
  const every = new Set(arms.flatMap((arm) => Object.keys(arm.locales ?? {})))
  const covered = arms.map((arm) => ({
    ...arm,
    locales: Object.fromEntries([...every].map((tag) => [tag, arm.locales?.[tag] ?? {}])),
  }))

  const splits = old.splits.length === arms.length ? old.splits : equalSplits(arms.length)
  const [control, ...variations] = covered as [ArmInput<JsonValue>, ...ArmInput<JsonValue>[]]
  return {
    spec: { name: uniqueKey(old.name, takenExperiments), label: old.name },
    control,
    variations,
    splits,
    legacy,
  }
}

// By hand: recreate every experiment of one old instance as a draft, and print the map for section 5.
const old = JSON.parse(readFileSync('paywall-index.json', 'utf8')) as {
  experiments: Record<string, OldExperiment>
}
const admin = await OpenChameleon.manage('paywall', {
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
})
const taken = new Set<string>()
// Only the experiments worth moving, by their old names (drafts and the live one, say).
const moving = new Set(['Paywall Test (2020)'])
for (const experiment of Object.values(old.experiments).filter((experiment) =>
  moving.has(experiment.name),
)) {
  const made = convert(experiment, taken)
  await admin.createExperiment(made.spec, made.control, made.variations, made.splits, {
    operator: 'migration',
  })
  console.log(JSON.stringify({ [made.spec.name]: made.legacy }))
}
```

`toKey`, `uniqueKey` and `pathsToOverlay` are the functions from sections 5 and 9, declared here so each block
stands alone. The conversion cannot validate payloads against your default (a management handle has none);
every server checks a payload when it loads it, and the deployment watch in [section 15](#15-rolling-out) is
where a mismatch shows (`INVALID_PAYLOAD`).

The same can be done by hand with the CLI for a small number of experiments: write each as an experiment file
(`name`, `label`, `control`, `variations`, `splits`, optional `locales` on each arm), `openchameleon validate` it,
then `openchameleon create <instance> <file> --env production`
([the file format](../packages/cli/README.md#validate)).

## Every old call, and where it went

Every export and instance member of `aws-chameleon` 2.0.4 (read in its source), against the new library:

| aws-chameleon                                                                                                                                                                 | OpenChameleon                                                                                       | Section                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `require('aws-chameleon')` (starts a cron, checks and creates the bucket, loads the root index)                                                                               | `await OpenChameleon.create(...)`; importing does nothing; no bucket is ever created                | [1](#1-install-and-setup)                                                     |
| `getInstance(name, template, options)`                                                                                                                                        | `chameleon.getInstance(name, { default, validate? })`                                               | [1](#1-install-and-setup), [2](#2-handles-created-at-module-load-in-commonjs) |
| `getInstance(name)` with no template, for management                                                                                                                          | `chameleon.manage(name)` or `OpenChameleon.manage(name, { storage })`                               | [3](#3-management-code-that-called-the-instance-getter-without-a-template)    |
| `options.hash_seed`                                                                                                                                                           | a seed per experiment; the import copies the old value into each experiment it moves                | [12](#12-keeping-users-in-their-arm)                                          |
| `options.skip_template_validation`                                                                                                                                            | `validate`                                                                                          | [1](#1-install-and-setup)                                                     |
| `getAllInstances()` (async)                                                                                                                                                   | `chameleon.getAllInstances()` (synchronous array, as of the last refresh)                           | [3](#3-management-code-that-called-the-instance-getter-without-a-template)    |
| `getActiveInstances()` (async; read a root index that could be wrong)                                                                                                         | `chameleon.getActiveInstances()` (derived from the documents)                                       | [3](#3-management-code-that-called-the-instance-getter-without-a-template)    |
| `getAllInstancesAndMetaData()`                                                                                                                                                | gone: it always threw                                                                               | [What is gone](#what-is-gone)                                                 |
| `deleteInstance()` (a stub, not exported)                                                                                                                                     | gone: delete the instance's file with your storage tool                                             | [14](#14-runbooks-and-scripts)                                                |
| `backupInstance()` (did not exist)                                                                                                                                            | gone: copy the bucket's objects; a versioned bucket keeps every write                               | [14](#14-runbooks-and-scripts)                                                |
| `instance.getVariation(id, options, experiment, variation)`                                                                                                                   | `instance.getVariation(id, { locale?, force? })`                                                    | [4](#4-results)                                                               |
| `instance.createExperiment(experiment, control, variations, splits)`                                                                                                          | the same order: `createExperiment(spec, control, variations, splits, { operator?, continueFrom? })` | [7](#7-writes-and-errors), [16](#16-moving-the-experiments)                   |
| `instance.activateExperiment(e)`, `deactivateExperiment(e)`                                                                                                                   | the same, with `{ name }` and `{ operator? }`; plus `swapExperiment`                                | [7](#7-writes-and-errors), [14](#14-runbooks-and-scripts)                     |
| `instance.archiveExperiment(e)`, `unarchiveExperiment(e)`                                                                                                                     | the same; archiving the live one is refused; unarchiving gives `stopped`                            | [7](#7-writes-and-errors)                                                     |
| `instance.deleteExperiment(e)` (a stub)                                                                                                                                       | works, for archived experiments                                                                     | [7](#7-writes-and-errors)                                                     |
| `instance.getAllExperiments()` (async; `{ template, activeExperiment, experiments }`)                                                                                         | synchronous array of experiments                                                                    | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `instance.getAllArchivedExperiments()` (async; `{ template, experiments }`)                                                                                                   | `Promise` of an array; reads the store now                                                          | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `instance.getActiveExperiment()` (async; null when none)                                                                                                                      | synchronous; the experiment or `null`                                                               | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `instance.getActiveExperimentVariations()` (a stub)                                                                                                                           | gone: `getActiveExperiment()` has the arms                                                          | [What is gone](#what-is-gone)                                                 |
| `upsertTranslationsForVariation`, `removeTranslationsForVariation`, `getTranslationsMapForVariation`, `getAvailableTranslationsLocalesForVariation`, `getTranslatedVariation` | locale overlays on an arm through `createExperiment` and `updateExperiment`                         | [9](#9-translations)                                                          |
| `translate:` key prefix                                                                                                                                                       | gone: write the overlay in the payload's shape                                                      | [9](#9-translations)                                                          |
| `instance.isInitialized`, `reinitializeMainIndex()`                                                                                                                           | gone: await `create()`; set `refreshIntervalMs` (there is no call that forces a reload)             | [2](#2-handles-created-at-module-load-in-commonjs)                            |
| `instance.instanceName`                                                                                                                                                       | `instance.name`                                                                                     | [4](#4-results)                                                               |
| `instance.mainIndex`, `instance.archiveIndex` (internal state)                                                                                                                | gone: use the listings                                                                              | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `CHAMELEON_S3_BUCKET_NAME`, `CHAMELEON_REFRESH_RATE`                                                                                                                          | `create()` options                                                                                  | [1](#1-install-and-setup)                                                     |
| the bucket layout                                                                                                                                                             | one document per instance                                                                           | [14](#14-runbooks-and-scripts)                                                |
| a 10-experiment limit per instance                                                                                                                                            | no count limit; a 1 MiB document ceiling by default                                                 | [7](#7-writes-and-errors), [13](#13-operations)                               |
| no exposure record                                                                                                                                                            | `onExposure`                                                                                        | [11](#11-exposure)                                                            |

## What is gone

Nothing here has a replacement because it never worked, was a stub, or was a flaw:

- `getAllInstancesAndMetaData()` read a field that does not exist on its entries and always threw.
- `getActiveExperimentVariations()` and the old `deleteExperiment()` returned `{}` and did nothing;
  `deleteInstance()` and `backupInstance()` were marked to do in the old README and are not in the new
  library. An instance is only its file: copy it with your storage tool; to delete it, deactivate, wait
  until every server has refreshed (about 33 seconds with the default interval), then delete the file. A
  store whose last file is deleted keeps serving what servers hold.
- The per-instance seed (`hash_seed`; `openchameleon import` copies it into the experiments it moves): it correlated users across experiments (every user held the same
  bucket position in every experiment of an instance) and, when changed, silently re-randomised everyone.
- The silent replacement of invalid splits by an equal split, the 10-experiment cap, the rejection of `0`,
  `false` and `""` as payloads, the bucket created at import, and the `null` that meant five different things.
- Tooling the old library never had: the library computes no statistics and keeps no counts (you join the
  exposures to your analytics; analysis is planned as a separate, later package), and there is no visual editor or
  heatmap.

What a migrating application might need and OpenChameleon does not do: it cannot reproduce the arm the old library gave
an id passed as a number ([section 12](#12-keeping-users-in-their-arm)), and the import cannot carry an old time the new
format cannot hold ([section 8](#8-admin-apis-built-on-the-old-experiment-shape)).

## What was run

Verified by running the built packages (`openchameleon` and `@openchameleon/s3`, both through their CommonJS
builds) with the file adapter on a temporary folder: that a top-level `index.json` makes `create()` reject with
`INVALID_DOCUMENT`; that the CommonJS build of each package loads and that `s3()` builds an adapter without
touching the network; the error code of each write refusal marked "run" in [section 7](#7-writes-and-errors); that
`locale: null` and the id `0` are accepted; that `data` is frozen at every depth and a write to it is silently
ignored in a sloppy-mode file; that `AsyncLocalStorage` reaches `onExposure`; that adding a locale to one arm of a
live experiment is refused with `LOCALES_INCOMPLETE` and to every arm in one call is accepted as a new revision;
that `swapExperiment` writes a `swap` entry with `with` on both experiments, and `deactivatedAt` and `activatedAt`
come out equal. Not run: anything about `aws-chameleon` itself (read in its source only), any call against a real
S3 bucket, and the refresh timing ([section 13](#13-operations)).
