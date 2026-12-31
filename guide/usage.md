# OpenChameleon usage guide

> **Purpose:** take you from an empty AWS account to a running experiment, then show how to do the
> things the library leaves to your own code.
> **Scope:** the quickstart (the bucket, `openchameleon init`, the library, the CLI) and the recipe
> book. The call-by-call record is each package's README: [`openchameleon`](../packages/openchameleon/README.md),
> [`@openchameleon/s3`](../packages/s3/README.md) and [`@openchameleon/cli`](../packages/cli/README.md).
> The [API reference](api-reference.md) indexes every export, option, command, exit code, error code and log code, and links each
> package README for the detail; the types also ship with the packages, and your editor shows them.
> **Status:** release 0.4.0: the packages are on npm, and these commands install them. Every `ts` block in this guide is compiled against the code in this repository
> (`pnpm check:examples`); shell blocks are not run by any check.

## Table of contents

- [How the pieces fit](#how-the-pieces-fit)
- [Quickstart](#quickstart)
  - [1. Create the bucket](#1-create-the-bucket)
  - [2. Point the CLI at it and run init](#2-point-the-cli-at-it-and-run-init)
  - [3. Install](#3-install)
  - [4. Start the library](#4-start-the-library)
  - [5. Name the part of the product under test](#5-name-the-part-of-the-product-under-test)
  - [6. Send exposures to your analytics](#6-send-exposures-to-your-analytics)
  - [7. Create and activate an experiment](#7-create-and-activate-an-experiment)
  - [8. Read the result](#8-read-the-result)
  - [9. Watch it run](#9-watch-it-run)
  - [10. Shut down](#10-shut-down)
- [Look now, record later](#look-now-record-later)
  - [Look only](#look-only)
  - [Record when it is shown](#record-when-it-is-shown)
  - [A check that only one arm needs](#a-check-that-only-one-arm-needs)
  - [Send it from another server](#send-it-from-another-server)
- [Recipe book](#recipe-book)
  - [Drop repeated exposures](#drop-repeated-exposures)
  - [Do not count staff and test accounts](#do-not-count-staff-and-test-accounts)
  - [Build the default per request](#build-the-default-per-request)
  - [Run a setup step before activating](#run-a-setup-step-before-activating)
  - [Serve and manage in one process](#serve-and-manage-in-one-process)
  - [Test on a temporary folder](#test-on-a-temporary-folder)
  - [List instances that exist only in code](#list-instances-that-exist-only-in-code)
  - [Remove an instance's file](#remove-an-instances-file)
  - [Convert YAML experiment files to JSON](#convert-yaml-experiment-files-to-json)
  - [Ship a winner](#ship-a-winner)
  - [Keep one identity across login](#keep-one-identity-across-login)
  - [Undo a change or restore a deleted file](#undo-a-change-or-restore-a-deleted-file)
  - [Start and stop at a set time](#start-and-stop-at-a-set-time)
  - [Which arm for a list of ids](#which-arm-for-a-list-of-ids)
  - [Send something once](#send-something-once)
  - [One instance for each campaign](#one-instance-for-each-campaign)
- [When something goes wrong](#when-something-goes-wrong)

## How the pieces fit

```text
 your team                      your bucket (the only shared state)              every server
 ──────────                     ───────────────────────────────────              ────────────
 openchameleon CLI  ── write ─► <prefix>/paywall.json   one JSON file per   ◄── read + list ── OpenChameleon.create()
 (or admin code)                <prefix>/checkout.json   instance                               │  keeps the files in memory,
                                <prefix>/.openchameleon-init  (setup probe)                     │  re-reads them every 30 s
                                                                                                ▼
                                                                          instance.getVariation(id)   no I/O, no await
                                                                                                │
                                                                                                ▼
                                                                          onExposure(event) ─► your analytics
```

- An **instance** names a part of your product that you want to test, such as `paywall`. Your code
  asks the instance for what to show; it never names an experiment.
- An **experiment** lives in the instance's JSON file, with its variations, split and history. One
  experiment is live per instance at a time.
- A **default** lives in your code. It is what users get when no experiment is live, and its shape is
  the shape every stored payload must have.
- The library sends nothing anywhere except to the bucket you configured and to the functions you
  pass in.

Every experiment shuffles users its own way:
[why every experiment has its own seed](assignment.md#why-every-experiment-has-its-own-seed).

## Quickstart

You need Node.js 22 or later, an AWS account, the AWS CLI and, for real use, a bucket (step 1).
[Try it with no AWS](../packages/openchameleon/README.md#how-it-works) first. Every step below is one you do once,
except steps 4 to 6, which are your application's code. The `ts` blocks are TypeScript ES modules; a `declare` line
stands for an object you already have, so delete it in JavaScript.

```text
 1 bucket ─► 2 init ─► 3 install ─► 4 create() ─► 5 getInstance ─► 6 onExposure ─► 7 CLI: create, activate
                                                                                          │
                                                          10 close() ◄─ 9 watch ◄─ 8 read the result
```

### 1. Create the bucket

OpenChameleon never creates infrastructure, so the bucket is yours to create, and it is the first
thing you do. Create it **private, versioned and encrypted**. These commands only show the shape;
pick your own bucket name and region, and run them with credentials that may create buckets (a
separate setup role, not the one your servers use).

```sh
BUCKET=acme-experiments
REGION=eu-west-1
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
```

Create the bucket with access control lists switched off, so the bucket policy and IAM are the only
way in:

```sh
aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" --create-bucket-configuration "LocationConstraint=$REGION" --object-ownership BucketOwnerEnforced
```

For `us-east-1`, leave out `--create-bucket-configuration`. Every later command passes
`--expected-bucket-owner`, so a mistyped bucket name that another account owns is refused instead of
configured.

**Private.** Block every kind of public access, so that no later policy or ACL mistake can publish
your experiment configuration:

```sh
aws s3api put-public-access-block --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

**Versioned.** Every write keeps the file it replaced, so a bad change can be undone by copying an
older version back, and a deleted file is recoverable:

```sh
aws s3api put-bucket-versioning --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --versioning-configuration Status=Enabled
```

**Encrypted.** Files are encrypted at rest with S3-managed keys. AWS's documentation says it
encrypts new objects this way by default; saying it explicitly keeps the choice visible and is the place
to switch to a KMS key (`SSEAlgorithm` `aws:kms` with a `KMSMasterKeyID`) if your policies need one. With
a KMS key, the roles that read need `kms:Decrypt` on it, the roles that write also need
`kms:GenerateDataKey`, and `"BucketKeyEnabled": true` cuts the KMS requests; with S3-managed keys, as
here, neither applies:

```sh
aws s3api put-bucket-encryption --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
```

**HTTPS only.** Refuse any request that is not encrypted in transit:

```sh
cat > bucket-policy.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyInsecureTransport",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": ["arn:aws:s3:::$BUCKET", "arn:aws:s3:::$BUCKET/*"],
      "Condition": { "Bool": { "aws:SecureTransport": "false" } }
    }
  ]
}
EOF
```

```sh
aws s3api put-bucket-policy --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --policy file://bucket-policy.json
```

Check what you set:

```sh
aws s3api get-public-access-block --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID"
aws s3api get-bucket-versioning --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID"
aws s3api get-bucket-encryption --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID"
aws s3api get-bucket-policy --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID"
```

Then decide who may touch it. Servers only read and list. People and scripts that change experiments
also write. Nothing in OpenChameleon deletes, so grant no `s3:DeleteObject` to either:

| Role                                | Actions                                                                                                         |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| every server (the request path)     | `s3:GetObject` on `BUCKET/PREFIX/*` and `s3:ListBucket` on `BUCKET` with an `s3:prefix` condition of `PREFIX/*` |
| the CLI and admin code (management) | the same, plus `s3:PutObject` on `BUCKET/PREFIX/*`                                                              |
| `openchameleon init`                | the management role: it writes one probe file                                                                   |

The [S3 adapter README](../packages/s3/README.md#permissions) lists the same permissions and one command to check them
with, before you create the first experiment. The adapter's
`expectedBucketOwner` option does for the library what the flag does above.

### 2. Point the CLI at it and run init

The `openchameleon` command comes from its own package. Install it in your app's folder first:

```sh
npm install --save-dev @openchameleon/cli
```

The CLI reads `openchameleon.config.json` in the current folder. It holds where the files live, never
credentials; those come from the AWS SDK's usual sources (environment, profile or role).

```json
{
  "environments": {
    "production": { "bucket": "acme-experiments", "region": "eu-west-1", "prefix": "prod/" }
  }
}
```

Run `init` once, after the bucket exists and before anything is written to it:

```sh
npx openchameleon init --env production
```

```text
ok: the store is reachable and honours conditional writes
.openchameleon-init was written and stays in the store (nothing in OpenChameleon needs delete permission)
no instance document was touched
```

What it checks, and why it matters: changes are written with a condition ("only if nobody else wrote
since I read"), so two people changing the same instance cannot silently overwrite each other. A
store that accepts a write while ignoring the condition would lose one of two simultaneous changes.
`init` proves that your store enforces it: it writes its own probe file, updates it, then tries to
write with the version it just replaced, which must be refused. It also proves the bucket is
reachable and your credentials may read, list and write under the prefix.

What it leaves behind: one small file, `.openchameleon-init`, under your prefix. It stays, because
removing it would need delete permission; servers ignore it. It never touches an instance file, so a
store that fails the probe loses nothing. Running it again is safe.

| Exit code | Meaning                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | the store is reachable and honours conditional writes                                                                                         |
| 4         | the store could not be used: unreachable (a wrong bucket name or region, or a timeout), access refused, or a store that ignores the condition |
| 64        | wrong usage: no config file, a config file with a credential field, or several environments and no `--env`                                    |

The CLI has no `expectedBucketOwner` setting; the library's S3 adapter does (step 4).

### 3. Install

```sh
npm install openchameleon @openchameleon/s3
```

The CLI is already installed from step 2. `@openchameleon/s3` brings the AWS SDK v3 S3 client; nobody who
uses another store carries it. Both libraries ship ESM and CommonJS builds with their types.

### 4. Start the library

`create()` loads every instance's file and **resolves only once the configuration is in memory**, so
there is no moment in which a call returns nothing useful. **Open your port after it**, and no user ever gets the default because
a server was still starting. If the bucket cannot be reached or read it rejects with a `StartupError`.

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void } // your analytics client

export const chameleon = await OpenChameleon.create({
  storage: s3({
    bucket: 'acme-experiments',
    prefix: 'prod/',
    region: 'eu-west-1',
    expectedBucketOwner: '111122223333', // your AWS account id
  }),
  onExposure: (event) => analytics.track('exposure', event),
})
```

The adapter owns the prefix: the library asks it for `paywall.json` and the adapter stores that at
`prod/paywall.json`. Importing the package does nothing; only `create()` reads the bucket. Credentials
and, without `region`, the region come from the AWS SDK's default chain. Every `create()` option is in
the table below.

| Option              | Meaning                                                                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`           | Required. Where the files live: `s3(...)` or `file({ dir })`.                                                                                              |
| `onExposure`        | Where exposures go (step 6). Without it, a warning is logged at startup and nothing is recorded.                                                           |
| `logger`            | Any object with `info`, `warn` and `error` methods; `console`, pino and winston fit. Default: the console.                                                 |
| `instances`         | The [only instances to hold](#one-instance-for-each-campaign); `[]` for none until asked. Default: every instance in the store.                            |
| `refreshIntervalMs` | How often the bucket is re-read. Default 30 seconds.                                                                                                       |
| `maxDocumentBytes`  | The largest instance file read or written. Default 1 MiB.                                                                                                  |
| `maxLocaleValues`   | The most payload values in one instance file: each arm's payload values times its translated languages, archived experiments not counted. Default 500,000. |

**If your application must not wait.** `OpenChameleon.createInBackground()` takes the same options and returns at once. It loads in the
background: until an instance is loaded, `getVariation` answers the default you gave `getInstance` for it, no exposure is recorded, and
the log says `NOT_READY` once. `await chameleon.waitUntilReady()` or the `ready` event tells you when everything is loaded. If the bucket cannot be read it keeps
trying at each refresh; a file that is refused (invalid, or another format version) leaves only its own instance on the default.

**[Start and deploy](start-and-deploy.md)** is the playbook: Express, health checks, sharing one object between files, what
happens during a release or a restart, and when the store is down.

**Give the experiments a bucket or prefix of their own.** Every `<name>.json` directly under it that
fits the instance name rule is read as a document, so a foreign file there is refused, and `create()` then
rejects at the next start.

**After a change, servers differ for a while.** Each server re-reads the store on its own timer, so
for up to about 33 seconds (the interval plus its 10 % jitter, plus the time a refresh takes) some
serve the old configuration and some the new:

```
 12:00:00  you activate paywall-2026
 12:00:05  u1 ─► server A (not refreshed)   default, no exposure
 12:00:12  u1 ─► server B (refreshed)       slideshow, exposure recorded
 12:00:20  u1 ─► server A                   default again, no exposure
 12:00:33  every server has refreshed       slideshow from now on
```

The same user can flicker between the default and their arm after an activation or a deactivation,
and can be exposed to both experiments around a swap. The assignment itself never differs between
servers. After a deactivation or swap, exposures of the old experiment can still arrive for up to that long.
[What to leave out of the analysis](trustworthy-results.md#the-minutes-around-a-change).

Each refresh makes one listing call per 1,000 keys under the prefix and downloads only files that changed.
A bucket listing returns up to 1,000 keys per call and walks every key under the prefix, so give the
documents a dedicated prefix or bucket to keep it small. A client you pass in to the S3 adapter gets no
timeouts from the adapter: it keeps its own. The file adapter reads and hashes every file up to
`maxDocumentBytes` on each refresh and never reads a larger one. A
change made by the CLI reaches every server within one interval, and an instance created after the
server started is picked up the same way, unless the `instances` option leaves it out.

### 5. Name the part of the product under test

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string }
declare function render(page: { layout: string; trialDays: number }): void

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

// where the result is used, in the request handler:
const view = paywall.getVariation(user.id)
render(view.data)
```

- **The default** is what everyone gets when no experiment is live, so a brand-new instance, or one
  whose experiment you stopped, needs no special case. Its shape is the shape every payload must have:
  each key the default has must be present in a payload with a value of the same kind, and extra keys
  are allowed. For a different rule, pass your own `validate` type guard, which replaces the shape
  check.
- `getInstance` is called again with the same name and default and returns the same instance; with a
  different default it throws `DEFAULT_MISMATCH`. Put the instance in one shared module.
- `getVariation` is **synchronous and in memory**: no I/O, no `await`. It never returns `null` and
  never throws for anything about the data or the store.
- **The id** is any stable string for what you are testing on, usually a user. Use a UUID. If all you
  have is an email or other personal data, hash it in your own code first, with a secret key, because the
  id travels in every exposure to your analytics:
  `paywall.getVariation(createHmac('sha256', idKey).update(email.trim().toLowerCase()).digest('hex'))`
  ([with what care](trustworthy-results.md#who-is-counted)). An id
  must be a non-empty string of at most 256 UTF-8 bytes (a safe integer is turned into its digits);
  anything else is not bucketed, the default is served and `INVALID_ID` is logged.
- **Whoever controls the id controls the arm.** Pass an id from the authenticated session, never one the
  request supplies.
- **Call `getVariation` where the result is used**, not early in middleware for every request, or you
  count users who never saw the variation and dilute the result.
- The result is `{ data, variation, experiment }`. `variation` is `null`, and `data` is the default,
  whenever the user is in no experiment; `null` is never control. `data` is frozen, typed from the
  default.

### 6. Send exposures to your analytics

`onExposure` is called when a user is put in a variation and shown it. Send it to your analytics. It
is the half of an experiment's data that only the library knows: who was put in which arm. What those
users then did is already in your analytics, and the two joined answer "did it win?".

```ts
import { OpenChameleon, type ExposureEvent } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }

function recordExposure(event: ExposureEvent): void {
  analytics.track('exposure', {
    instance: event.instance,
    experiment: event.experiment,
    variation: event.variation,
    unit: event.unit,
    unitId: event.unitId,
    revision: event.revision,
    exposureKey: event.exposureKey,
    timestamp: event.timestamp,
  })
}

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: recordExposure,
})
```

What to know about it:

- It is called **every time** `getVariation` puts an id in an arm, so a user served on every request
  produces one call per request. All of them carry the same `exposureKey`. The library keeps no record
  of who it has recorded; [dropping repeats](#drop-repeated-exposures) is a recipe. To ask first and record only once
  the variation is shown, see [Look now, record later](#look-now-record-later).
- It is never called for the default, for a forced (QA) view or for an invalid id.
- It never carries the payload, the locale or anything about the user beyond the id you passed.
- If it throws or rejects, the error is caught and logged as `ON_EXPOSURE_FAILED`; it never reaches the
  request. A missing `onExposure` logs one `EXPOSURES_NOT_RECORDED` warning at startup.
- Nothing is retried: an event your code loses is gone, unless that user is served again. Repeats of one
  exposure share an `exposureKey`.
- It runs inside the request, so it must only hand the event over and do no slow or blocking work. The
  request does not wait for a promise it returns, but an `async` function runs up to its first `await`
  inside the request. So put the event in a list and send it from there.

**[Send exposures](send-exposures.md)** has that code, ready to copy and run by this repository's tests: a sender that works in batches, tries again,
says what it dropped and finishes at shutdown; how to send to an HTTP address; and a table that drops repeats by itself. If your analytics client has a
queue of its own, the example above is all you need.

The event fields are `schemaVersion`, `instance`, `experiment`, `variation`, `unit`, `unitId`,
`revision`, `configVersion`, `algorithmVersion`, `timestamp` and `exposureKey`; the S3 and package
READMEs and your editor's hover text carry the rest.

### 7. Create and activate an experiment

An experiment is one JSON file. The names (the experiment, its variations and the instance) are 1 to
64 characters of lowercase letters, digits, `_` and `-`; the `label` is free text for people. Each
arm's `data` must have the default's shape. `splits` are whole-number percentages, control first,
adding up to 100.

```json
{
  "name": "paywall-2026",
  "label": "Paywall test, 2026",
  "control": { "name": "control", "data": { "layout": "classic", "trialDays": 7 } },
  "variations": [{ "name": "slideshow", "data": { "layout": "slideshow", "trialDays": 7 } }],
  "splits": [50, 50]
}
```

The file may also carry `notes`, a few short texts for people and tools (what it should improve, who owns it, a
link), for example `"notes": { "owner": "growth" }`; `create` and `update` take `--note key=value` too, and they are
never used when serving ([Notes on an experiment](../packages/openchameleon/README.md#notes-on-an-experiment)).

**Before the first change of a note, be sure that you will not go back to 0.3.x: removing the notes does not undo it.
Move every server and every tool to 0.4.0 first.**
[What 0.3.x does with notes](../packages/openchameleon/README.md#notes-on-an-experiment).

Save it as `experiment.json`. Beside it, save as `default.json` the value your code passes as `default`, so that
the arms are checked against it here and not first on your servers:

```json
{ "layout": "classic", "trialDays": 7 }
```

```sh
npx openchameleon validate experiment.json --default default.json
```

```sh
npx openchameleon create paywall experiment.json --default default.json --env production --operator alice
```

```sh
npx openchameleon activate paywall paywall-2026 --env production --operator alice
```

- `validate` runs the checks `create` makes, writes nothing and needs no config file or bucket. `--default`
  works on `create`, `update` and `explain` too
  ([how](../packages/cli/README.md#checking-against-your-codes-default)). Every server checks a payload
  when it loads it, and a payload that fails is not served (users get the default and `INVALID_PAYLOAD`
  is logged). In your own scripts and admin tools, give `manage` your `default` or `validate` to have it
  [checked when written](../packages/openchameleon/README.md#check-payloads-on-a-handle-that-does-not-serve).
- `create` writes a **draft**. Nothing is live, and nothing asks for a confirmation. The first
  `create` on an instance makes its file.
- `activate` makes the draft live, so it shows what will change and asks `Apply this change? [y/N]`.
  `deactivate` and `swap` ask the same way. In a script or CI, where there is no terminal to ask, pass
  `--yes`; without it the command refuses and writes nothing.
- `--operator` is the name recorded in the experiment's history. It is not verified. Without the flag the
  CLI uses `OPENCHAMELEON_OPERATOR`; with neither, the write goes ahead and a line on standard error says
  the history will name nobody.

**To stop a test now:** `npx openchameleon deactivate paywall paywall-2026 --env production --operator alice`.
Every server serves the default within about 33 seconds.

The same calls exist in code, for scripts and admin tools; run them instead of the commands above, not after. `createExperiment` takes the experiment's
name, control, variations and splits, and every write takes an optional `{ operator, expectedVersion }`:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

await paywall.createExperiment(
  { name: 'paywall-2026', label: 'Paywall test, 2026' },
  { name: 'control', data: { layout: 'classic', trialDays: 7 } },
  [{ name: 'slideshow', data: { layout: 'slideshow', trialDays: 7 } }],
  [50, 50],
  { operator: 'alice' },
)
await paywall.activateExperiment({ name: 'paywall-2026' }, { operator: 'alice' })
```

A change made through the library or the CLI is one write, checked against the version it read. If
someone else wrote first you get `CONFLICT` (CLI exit code 2): nothing was applied, so run it again.

A call reads the document when it is called, so it applies to whatever is stored then. To apply a
change only if the document is still the one a person was shown, read it with `readExperiments()` and
pass the version it returns as `expectedVersion`. A document that changed in between is refused as
`CONFLICT` and nothing is written, even if the change would have been refused or would have changed
nothing on the newer document. `null` is the version of an instance with no document yet.

```ts
import type { Chameleon, ChameleonError } from 'openchameleon'

declare const chameleon: Chameleon

const admin = chameleon.manage('paywall')

// Read: the experiments you show a person, and the version of the document they came from.
const { version, experiments } = await admin.readExperiments()
experiments.map((experiment) => `${experiment.name}: ${experiment.state}`)

// Change: apply it only if the document is still that version.
try {
  await admin.deactivateExperiment(
    { name: 'paywall-2026' },
    { operator: 'alice', expectedVersion: version },
  )
} catch (error) {
  if ((error as ChameleonError).code === 'CONFLICT') {
    // Someone wrote after the read: nothing was applied. Read again, show the new state, ask again.
    await admin.readExperiments()
  } else {
    throw error
  }
}
```

Other lifecycle calls are `updateExperiment`, `deactivateExperiment`, `swapExperiment`,
`archiveExperiment`, `unarchiveExperiment` and `deleteExperiment`, each with a CLI command of the same
name; the [CLI README](../packages/cli/README.md#changing-experiments) shows them all.

### 8. Read the result

Two different things are meant by this.

**What a user got.** After the refresh, the live experiment's arms are served:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string }

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

const view = paywall.getVariation(user.id, { locale: 'es-MX' })
view.variation // 'slideshow', or null when the user is in no experiment
view.experiment // 'paywall-2026', or null
view.data // the payload, or the default
```

To see what the bucket holds, read it with the CLI:

```sh
npx openchameleon list --env production
```

```sh
npx openchameleon show paywall --env production
```

```sh
npx openchameleon explain paywall user-42 --env production
```

`list` shows every instance and its live experiment, with its split, since when it is live and who made it
so; `explain` says which arm one id gets, and records nothing; `show` shows each experiment's state, revision,
splits, times and full history. `show paywall --state live` or `--search <text>` narrows the list,
and `show paywall <experiment>` prints one experiment. In code, `paywall.getActiveExperiment()` and
`paywall.getAllExperiments()` return the same, and `chameleon.getAllInstances()` and
`chameleon.getActiveInstances()` list instances.

**Whether it won.** The library does not compute statistics and keeps no counts. The exposures you
sent in step 6 and the outcomes already in your analytics are joined on the user's id:

```text
 onExposure events ──┐                                      per experiment, per variation:
  (who got which arm) ├──► your analytics, joined on id ──►  unique users exposed
 outcome events ─────┘    (unitId = the id you passed)      unique users who then converted
 (signup, purchase, ...)
```

Count unique users per `variation` within an `experiment`, from `unitId`, which makes repeated
exposures harmless; `revision` says which payload version a user was served, so an analysis can start at a fix.
Before you believe the numbers, read [Results you can trust](trustworthy-results.md): check the split, and
decide the length of the experiment before you start it.

### 9. Watch it run

The library writes a line, with a stable `code`, to your logger whenever something needs attention. Pass
`logger`, listen to the events and alert on them:

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const alerts: { send(code: string, where: string): void }
declare const metrics: { gauge(name: string, value: number): void }

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: () => {},
  logger: console,
})

chameleon.on('ready', ({ instances }) => metrics.gauge('chameleon.instances', instances.length))
chameleon.on('change', ({ changed, removed }) =>
  console.info('experiments changed', { changed, removed }),
)
chameleon.on('error', ({ code, instance }) => {
  if (code === 'DOCUMENT_REFUSED' || code === 'CONFIG_STALE' || code === 'STORE_EMPTY')
    alerts.send(code, instance ?? 'store')
})
```

(The empty `onExposure` only keeps this example short; a real application sends exposures.)

Alert at least on these three. The others are `INSTANCE_REMOVED`, `INSTANCE_NOT_FOUND`,
`REFRESH_FAILED` (the first failed refresh of a streak), `CONFIG_RECOVERED`, `INVALID_PAYLOAD`,
`INVALID_ID`, `EXPOSURES_NOT_RECORDED`, `ON_EXPOSURE_FAILED`, `LISTENER_FAILED`, `INSTANCE_NOT_LOADED` (an instance is used that the `instances` option leaves out) and `NOT_READY` (a request got the default before everything
was loaded: [start and deploy](start-and-deploy.md)).

| Code                 | What it means                                                                                                                                             | What to do                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `DOCUMENT_REFUSED`   | a stored instance file is invalid and is not served; users get the last good copy, or the default where there is none                                     | read the message, fix the file or the change                                                |
| `CONFIG_STALE`       | no refresh has fully succeeded for 10 intervals (5 minutes by default; a refresh that refused a document counts); servers keep serving the last good copy | `instances` names the ones at fault when only some are; else check the store and its access |
| `STORE_EMPTY`        | no file was found in the store though this server holds some (error), or it became ready with none (warn)                                                 | check the bucket, prefix or folder, and restore deleted files                               |
| `INSTANCE_REMOVED`   | one instance's file is gone; it serves its default                                                                                                        | restore the file, unless you removed it                                                     |
| `INSTANCE_NOT_FOUND` | your code asked for an instance with no file (info)                                                                                                       | expected before its first experiment; otherwise check the name                              |

When the bucket cannot be read, serving never stops: servers keep the last good copy however old.

| Event     | When                                                                              | What you get                           |
| --------- | --------------------------------------------------------------------------------- | -------------------------------------- |
| `ready`   | once, when the experiments are loaded; a listener added later is still told       | `instances`: names and versions        |
| `change`  | once ready, after a refresh in which experiments changed, appeared or went        | `changed`, `removed`: instance names   |
| `refresh` | after every refresh that read what it needed, so you can alert when it goes quiet | the same, often two empty lists        |
| `error`   | for every warning and error line but `LISTENER_FAILED`; never an id or a payload  | `code`, `level`, `instance`, `message` |

`off(event, listener)` removes a listener. An `error` event nobody listens to does nothing: the line is in your log.

**Ask the server what it holds.** `chameleon.status()` answers from memory, without touching the store, so it
suits a health endpoint. `ready` is true once everything the store lists has been loaded, the rule by which `create()`
resolves (a new store is ready, and `STORE_EMPTY` says so in the log;
[with `instances`](start-and-deploy.md#when-a-server-holds-only-some-instances) it is about those only). From then on it stays true, so a bad file or an
outage later never takes your servers out. It says nothing about one particular instance; `instances` does:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

/** A readiness probe: false until this server has loaded everything the store lists. */
export const ready = (): boolean => chameleon.status().ready

/** For a page that must not open without these. False until each has its first experiment, so not on a new store. */
export function hasWhatItNeeds(needed: readonly string[] = ['paywall']): boolean {
  const held = new Set(chameleon.status().instances.map(({ name }) => name))
  return needed.every((name) => held.has(name))
}

/** For an alert only: true when no refresh has fully succeeded for ten refresh intervals. */
export function stale(now = Date.now(), refreshIntervalMs = 30_000): boolean {
  const { lastGoodRefreshAt } = chameleon.status()
  return lastGoodRefreshAt === null || now - Date.parse(lastGoodRefreshAt) > 10 * refreshIntervalMs
}

/** To compare across servers: the same value for an instance means the same document. */
export const versions = () => chameleon.status().instances
```

`lastGoodRefreshAt` is when the last refresh that fully succeeded started, so a refresh that could not read the
store or a file, or refused one, does not move it. Alert on its age and never take servers out on it: one
refused document stops it on every server at once while the other experiments stay current. After you change an
experiment, the change is out when every server reports a `configVersion` for that instance other than the one
before the change, all of them the same, and none has logged `INVALID_PAYLOAD`. That last part holds only for
servers that have called `getInstance` for the instance: a server checks payloads for no other.

A server made with `createInBackground()` while the store is down, or while one file in it is broken, is not ready until
that is repaired. If serving the default is acceptable, do not gate traffic on `ready`. A wrong prefix lists as empty, so
`ready` turns true there: alert on `STORE_EMPTY`, or check `instances`.

### 10. Shut down

A `record()` of a [peek](#look-now-record-later) still calls `onExposure` after `close()`, so record before you close
whatever `onExposure` sends with.

`close()` stops the refresh timer, so a script or a test exits cleanly. The timer never holds a process
open on its own, but close it anyway when you shut down. If your app already has a shutdown path, call
`close()` there, after the server stops taking requests; the handler below is for an app with none, since
a `SIGTERM` listener replaces Node's default exit:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

process.on('SIGTERM', () => {
  void chameleon.close().then(() => process.exit(0))
})
```

## Look now, record later

`getVariation` records an exposure in the same call that puts the id in an arm. `peekVariation` answers the same, and
records nothing until your code says so. Use it where the user is not shown the variation at the moment you ask.

It takes the arguments of `getVariation` and returns three things:

| Field      | What it is                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `view`     | what `getVariation` would have returned                                                                            |
| `exposure` | the event as plain data, stamped with the time of the peek; `null` for the default, a forced view or an invalid id |
| `record()` | calls `onExposure` with that event, stamped with the time of this call; at most once for each peek; never throws   |

`record()` records what was served at the peek (that experiment, arm, revision and `configVersion`), even when the
experiment has been stopped, changed or replaced in between.

Two rules keep the result true:

- **A user who is peeked and never recorded, by this or any other call, is left out of the result.** Look only where
  nothing is tested by looking.
- **Recording must not depend on the arm.** Record in every arm at the same moment, the control included, or the groups
  are no longer comparable. "Record when the new layout is drawn" counts one group and not the other.

### Look only

A help text says where a button is, to a user who may be in a test of it. Reading the help is not seeing the test, so
nothing is recorded:

```ts
import type { Instance } from 'openchameleon'

export function helpText(menu: Instance<{ place: string }>, userId: string): string {
  const { view } = menu.peekVariation(userId)
  return `You find Export in the ${view.data.place}.`
}
```

### Record when it is shown

A product page asks before it knows whether it will show the button. A product that is sold out has no button in any
arm, so no arm counts that visit:

```ts
import type { Instance } from 'openchameleon'

export function buyButton(
  page: Instance<{ label: string }>,
  userId: string,
  product: { inStock: boolean },
): string | null {
  const { view, record } = page.peekVariation(userId)
  if (!product.inStock) return null
  record()
  return view.data.label
}
```

The condition is the same for every arm. A condition that reads `view` to decide would not be.

### A check that only one arm needs

One-click payment needs a saved card; the old button does not. If only the arm with one-click runs that check, the
visits without a card drop out of that arm alone. It is then left with the users who have saved a card, who buy more
anyway, and the result is biased. Run the same check in every arm, before looking at which arm it is, and record on its
result in every arm.

Right:

```ts
import type { Instance } from 'openchameleon'

export function payButton(
  page: Instance<{ oneClick: boolean }>,
  user: { id: string; hasSavedCard: boolean },
): string {
  const { view, record } = page.peekVariation(user.id)
  if (!user.hasSavedCard) return 'Checkout' // asked of everybody: no arm counts this visit
  record()
  return view.data.oneClick ? 'Pay now' : 'Checkout'
}
```

Wrong:

```ts
import type { Instance } from 'openchameleon'

export function payButton(
  page: Instance<{ oneClick: boolean }>,
  user: { id: string; hasSavedCard: boolean },
): string {
  const { view, record } = page.peekVariation(user.id)
  if (view.data.oneClick && !user.hasSavedCard) return 'Checkout' // only one arm loses this visit
  record()
  return view.data.oneClick ? 'Pay now' : 'Checkout'
}
```

### Send it from another server

An email campaign picks the arm on one server, and another one sends the email later. `record()` works only where the
peek was made, so keep `exposure` with the email: it is plain JSON.

A queued exposure does not pass through `onExposure` by itself. Put what you do with an exposure in one function, such
as leaving out staff or users without consent, and have both `onExposure` and the mail worker call it. Otherwise the
queued ones skip your filters.

```text
Figure: an exposure that travels with its email (expected)

 server A: builds the email                        server B: sends it
 peekVariation(userId) ─► view ─► subject
          └─ exposure ─► queued with the email ──► send the mail ─► exposure + timestamp = now ─┐
                         (nothing is recorded yet)                                              ▼
 onExposure, on any server ──────────────────────────────────────────────────────► handle ─► your analytics
```

```ts
import type { ExposureEvent, Instance } from 'openchameleon'

export type Handle = (event: ExposureEvent) => Promise<void>

/** Everything that happens to an exposure. Give it to `create` as `onExposure`, and call it for queued ones. */
export function exposureHandler(
  staff: ReadonlySet<string>,
  analytics: { send(event: ExposureEvent): Promise<void> },
): Handle {
  return async (event) => {
    if (staff.has(event.unitId)) return
    await analytics.send(event)
  }
}

export interface Email {
  readonly to: string
  readonly subject: string
  readonly exposure: ExposureEvent | null
}

/** On the server that builds the email. */
export async function queueEmail(
  campaign: Instance<{ subject: string }>,
  user: { id: string; email: string },
  queue: { add(email: Email): Promise<void> },
): Promise<void> {
  const { view, exposure } = campaign.peekVariation(user.id)
  await queue.add({ to: user.email, subject: view.data.subject, exposure })
}

/** On the server that sends it. It needs the email from the queue, and no `openchameleon` object. */
export async function sendQueuedEmail(
  email: Email,
  mailer: { send(to: string, subject: string): Promise<void> },
  handle: Handle,
): Promise<void> {
  await mailer.send(email.to, email.subject)
  if (email.exposure === null) return
  try {
    await handle({ ...email.exposure, timestamp: new Date().toISOString() })
  } catch (error) {
    // The mail has gone: failing the job here would send it again.
    console.error('exposure not sent', (error as Error).name)
  }
}
```

- **When to record.** When the variation can change whether the mail arrives (a subject line and a spam filter), record
  when you send, as above. Counted on delivery, the arms would be counted differently, and the lost mails would be
  missing from the result. Record on delivery, by calling `handle` when your mail provider reports it, only when the
  variation cannot change the delivery.
- Set `timestamp` to the time you record. Left as it is, it says when the email was built.
- A job that runs twice gives two events with one `exposureKey`, to be
  [dropped like any repeat](#drop-repeated-exposures).
- The event holds the id you passed. Keep it in the queue only as your privacy rules allow.

## Recipe book

The library stays light and keeps no per-user state, so these are left to your code. Each is a few lines.

### Drop repeated exposures

`onExposure` is called on every `getVariation` that puts an id in an arm, and by every `record()` of a
[peek](#look-now-record-later). Every repeat carries the
same `exposureKey` (a JSON array of instance, experiment, variation and unit id, with no time or
revision). Three ways to drop repeats, from the least to the most shared.

**Mark a repeat after sending, not before.** The library retries nothing. A key marked before the send,
with a send that then fails, is never sent again. Marked after, the next request of that user tries again;
two requests that arrive while the first send is under way both send, which counting unique users absorbs.
The request does not wait for the returned promise.

`send` must resolve only when the analytics service has the event. If you queue events, as in
[Send exposures](send-exposures.md), mark the keys of a batch after its `send` resolves: an event whose key is marked
when it is queued is lost if the batch fails. Each send in progress is held in memory, so limit how many run at once. To tell users of a fixed payload from the others, put
`event.revision` in the key too.

**In the process.** A set of keys sent so far; bound it, because it grows with the number of users:

```ts
import { OpenChameleon, type ExposureEvent } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { send(event: ExposureEvent): Promise<void> } // resolves once accepted

const sent = new Set<string>()

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: async (event) => {
    if (sent.has(event.exposureKey)) return
    await analytics.send(event) // a rejection is logged as ON_EXPOSURE_FAILED, and nothing is marked
    if (sent.size >= 50_000) sent.clear()
    sent.add(event.exposureKey)
  },
})
```

Each process records a user once, until the set is cleared, so a user served by two servers is
recorded twice, and your analytics must count unique users anyway.

**In a shared store.** Look the key up, send, then store it with a time to live. Once one server has sent a
user's event, the others do not send it again for 24 hours:

```ts
import { OpenChameleon, type ExposureEvent } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { send(event: ExposureEvent): Promise<void> }
declare const redis: {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options: { EX: number }): Promise<unknown>
}

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: async (event) => {
    const key = `exposure:${event.exposureKey}`
    let done = false
    try {
      done = (await redis.get(key)) !== null
    } catch {
      // the store is down: send anyway; a repeat is harmless, a lost exposure is not
    }
    if (done) return
    await analytics.send(event)
    await redis.set(key, '1', { EX: 86_400 })
  },
})
```

A user seen again after the time to live is recorded again, so this too relies on unique-user counts
downstream. Never drop an exposure silently: if the store fails, record it.

**Downstream.** Send every event and let the analytics tool count unique users per variation by
`unitId`. This is the simplest and needs no state at all; it costs one event per request.

### Do not count staff and test accounts

The library has no per-call "do not record" option. A forced view never records, and everything else
records. So drop staff and test accounts inside `onExposure`, by `event.unitId`:

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }
declare const internalIds: ReadonlySet<string>

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'acme-experiments', prefix: 'prod/', region: 'eu-west-1' }),
  onExposure: (event) => {
    if (internalIds.has(event.unitId)) return
    analytics.track('exposure', event)
  },
})
```

The ids in that set are the ids you pass to `getVariation`, so a hashed email is hashed the same way
here. These users are still assigned an arm and see it; only the record is dropped.

To let staff or QA look at a particular variation, use `force`: it serves that variation of that
experiment, in any state a server holds (draft, live or stopped), says `forced: true` in the result
and **never records an exposure**. Set it on the server, and only after checking the requester may
preview; never from a value an end user can send. An override that names nothing that can be served
throws `FORCE_UNRESOLVED`, the one time `getVariation` throws, and never falls back to bucketing:

```ts
import { ValidationError, type Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; canPreview: boolean }
declare const requestedVariation: string | undefined

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

function paywallFor(): { layout: string; trialDays: number } {
  if (user.canPreview && requestedVariation !== undefined) {
    try {
      return paywall.getVariation(user.id, {
        force: { experiment: 'paywall-2026', variation: requestedVariation },
      }).data
    } catch (error) {
      if (!(error instanceof ValidationError && error.code === 'FORCE_UNRESOLVED')) throw error
    }
  }
  return paywall.getVariation(user.id).data
}
```

### Build the default per request

The default is fixed when you call `getInstance`; there is no default function. When the default depends
on the request, branch on `variation`, which is `null` whenever the user is in no experiment:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; country: string }
declare function buildDefault(country: string): { layout: string; trialDays: number }

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

const view = paywall.getVariation(user.id)
const page = view.variation ? view.data : buildDefault(user.country)
```

Keep the instance's default in the same shape as `buildDefault`'s result, because it sets the shape
every stored payload must match.

### Run a setup step before activating

If an experiment needs something prepared first, such as registering it in an analytics tool, do it,
**then** call `activateExperiment`. The library has no hook before a management change, and servers
start exposing users within one refresh of the activation:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const registry: {
  register(experiment: string, variations: readonly string[]): Promise<void>
}

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

await registry.register('paywall-2026', ['control', 'slideshow'])
await paywall.activateExperiment({ name: 'paywall-2026' }, { operator: 'alice' })
```

Do the step first so that no exposure arrives at a tool that does not know the experiment yet. And
never drop an exposure silently in `onExposure` because a step is missing: let a failure throw (the
library logs `ON_EXPOSURE_FAILED`) or log it yourself.

### Serve and manage in one process

Keep the credentials that serve separate from the ones that write. Call `create()` twice, one with a
read-only credential and one with a read-write credential, and use the second only for management.
This recipe builds its own `S3Client`, so the app needs `@aws-sdk/client-s3` as a dependency of its own
(`npm install @aws-sdk/client-s3`):

```ts
import { S3Client } from '@aws-sdk/client-s3'
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }

const bucket = 'acme-experiments'
const prefix = 'prod/'
const region = 'eu-west-1'

export const serving = await OpenChameleon.create({
  storage: s3({ bucket, prefix, region }),
  onExposure: (event) => analytics.track('exposure', event),
})

export const admin = await OpenChameleon.create({
  storage: s3({ bucket, prefix, client: new S3Client({ region, profile: 'experiments-admin' }) }),
  onExposure: () => {},
})

await admin.manage('paywall').deactivateExperiment({ name: 'paywall-2026' }, { operator: 'alice' })
```

The second handle serves nothing, so it only calls `manage(name)` and never `getVariation`; its empty
`onExposure` just silences the startup warning. Both handles read the same bucket, so a change through
`admin` reaches `serving` at its next refresh. Code that has no `chameleon` at all can use
`await OpenChameleon.manage(name, { storage })` instead, which reads only that one instance's file and
starts no timer.

### Test on a temporary folder

There is no in-memory adapter. Tests and scripts use the file adapter on a temporary folder, which
behaves like the bucket, compare-and-set included. It is for one machine only, not a network file
system. It never reads anything that is not a regular file (a link, a folder, a device): `create()` rejects when one has a
document's name, and a running server logs `DOCUMENT_REFUSED`. So mount or copy real files; a Kubernetes ConfigMap or
Secret mount is made of links:

```ts
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenChameleon, file, type ExposureEvent } from 'openchameleon'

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
    [50, 50],
  )
  await paywall.activateExperiment({ name: 'paywall-2026' })
  const view = paywall.getVariation('user-1')
  console.log(view.variation, exposures.length)
} finally {
  await chameleon.close()
  await rm(dir, { recursive: true })
}
```

A change made through the same handle is visible to that handle at once; another handle on the folder
sees it at its next refresh, so pass a small `refreshIntervalMs` when a test needs one. `onExposure` is
called while `getVariation` runs, so `exposures` already holds the event on the next line; work that an
async handler of your own starts may finish later. The folder starts empty, so `STORE_EMPTY` and
`INSTANCE_NOT_FOUND` in the log are expected here.

### List instances that exist only in code

`getAllInstances()` lists instances that have a file in storage. An instance you declared in code whose
file does not exist yet, or no longer does, is not in it. With the `instances` option it lists only the ones held. A
console that shows both merges its own list:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const declared = ['paywall', 'checkout', 'onboarding']
const stored = new Set(chameleon.getAllInstances())
const live = new Set(chameleon.getActiveInstances())

const rows = [...new Set([...declared, ...stored])].sort().map((name) => ({
  name,
  inCode: declared.includes(name),
  inStorage: stored.has(name),
  hasLiveExperiment: live.has(name),
}))
```

### Remove an instance's file

An instance is only its file, so removing it is a storage operation. No OpenChameleon command or call
deletes a file, which is why the roles above never need `s3:DeleteObject`. Use a credential that has
it, for this one task:

```sh
aws s3 rm "s3://$BUCKET/prod/paywall.json"
```

**Deactivate its experiment, wait until every server has refreshed (about 33 seconds with the default
interval), then delete.** Servers then already serve the default. A store whose last file is deleted
keeps serving what servers hold: a server cannot tell that from a wrong bucket, so it logs
`STORE_EMPTY` until it restarts.

**If the last file is gone while its experiment was live**, servers go on putting users in it, and `deactivate`
answers `NOT_FOUND`. Restart them, or write any instance's file (`create`): the next refresh then drops the one that
is gone.

On a versioned bucket this leaves a delete marker and keeps the older versions, so the file can be
recovered. Where other files remain, servers drop the instance at their next refresh; code that still asks for it serves its
default. If you only want one experiment gone, not the instance, use `archive` and then `delete` on
that experiment: that rewrites the instance's file and needs no delete permission.

### Convert YAML experiment files to JSON

Experiment files are JSON. YAML's implicit types can change values (a YAML 1.1 parser reads `no` as
`false`, and an unquoted `1.10` is a number that can become `1.1`), and inside a payload that changes
what users see, so the CLI does not read YAML. If your team writes it, convert it with one command and
check the result:

```sh
yq -o json experiment.yml > experiment.json
```

```sh
npx openchameleon validate experiment.json
```

Quote any value that must stay a string (`"no"`, `"1.10"`), and read `experiment.json` before you
`create` it. `yq` here is the Go tool of that name.

### Ship a winner

There is no "ship" state. There are two ways, and neither moves anyone mid-experiment.

**Make the winner the code default, then stop the experiment.** This is the usual way. Change the default
in your code to the winning payload, deploy, and only then deactivate, so nobody falls back to the old
default when the experiment stops:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'slideshow', trialDays: 7 },
})

await paywall.deactivateExperiment({ name: 'paywall-2026' }, { operator: 'alice' })
```

Stopped experiments stay in the file as history; `archive` them when you want them out of every
server's memory.

**Without a deploy: swap in an experiment that gives the winner every user.** Create a new experiment
whose split gives the winning arm 100%, and swap it in for the live one in a single write, so no
request sees the default in between. Here the winner is `slideshow`, so control gets 0:

```json
{
  "name": "paywall-2026-ship",
  "label": "Paywall: slideshow for everyone",
  "control": { "name": "control", "data": { "layout": "classic", "trialDays": 7 } },
  "variations": [{ "name": "slideshow", "data": { "layout": "slideshow", "trialDays": 7 } }],
  "splits": [0, 100]
}
```

Save it as `ship.json`, then:

```sh
npx openchameleon create paywall ship.json --env production --operator alice
```

```sh
npx openchameleon swap paywall paywall-2026 paywall-2026-ship --env production --operator alice
```

`swap` asks for a yes, as `activate` does: a script or CI job passes `--yes`.

Do not use `continueFrom` here: it copies the earlier experiment's split and takes none of its own, so
it cannot give one arm every user. The new experiment draws a seed of its own, but with every bucket
on `slideshow` everyone gets it. Users are exposed under the new experiment, so your analysis should
ignore it. Make the winner the code default later, when you next deploy.

### Keep one identity across login

Assignment is a pure function of the id, so **any change of id can change the arm**. A visitor
assigned under an anonymous id who then logs in and is assigned under their account id is a different
unit, with about even odds of landing in a different arm in a two-arm test, in the middle of a funnel.
The library has no alias or merge call, so keep one id for the whole funnel:

- Mint a stable id when the visitor is first seen (a first-party cookie or a device id).
- At signup or login, store that same id on the account, and keep passing it to `getVariation` for that
  person from then on.
- Set the experiment's `unit` to what that id identifies (`visitor`, `account`, `device`; `user` is the
  default), because every exposure carries it and analysis joins on it: `"unit": "visitor"` in the
  experiment file, or `createExperiment({ name, label, unit: 'visitor' }, …)` in code.

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const request: {
  account: { experimentId: string } | null
  visitorCookie: string
}

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

const id = request.account?.experimentId ?? request.visitorCookie
const view = paywall.getVariation(id)
```

Accounts created before you adopted this, which only have an account id, keep using that id. Your
analytics can still join the anonymous events and the account's by its own alias, but that does not
move the arm: the arm follows the id you passed to `getVariation`.

### Undo a change or restore a deleted file

An instance is one file, so undoing a change means putting an earlier copy of the file back. This needs the
bucket's [versioning](#1-create-the-bucket); without it, the only way back is a copy you took.

**Before a risky change,** take that copy. The answer names the `VersionId` you would go back to:

```sh
aws s3api get-object --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --key prod/paywall.json paywall.before.json
```

**Runbook.** `BUCKET` and `ACCOUNT_ID` are as in [step 1](#1-create-the-bucket). You need
`s3:ListBucketVersions`, `s3:GetObjectVersion`, `s3:GetObject` and `s3:PutObject`, and no permission to delete.
The `aws` commands here are **not run by us**: they are written from the AWS CLI's documentation, and the
`--if-match` options need a recent AWS CLI version 2. Try them once on a test bucket before you need them.

```text
 1 stop other changes ─► 2 list versions ─► 3 fetch one ─► 4 check it ─► 5 write it back ─► 6 confirm
```

1. **Stop other changes.** Tell the team and pause scheduled jobs. In a hurry to stop a bad experiment and the
   file is sound? `openchameleon deactivate` is enough; you are done.
2. **Note the current ETag, then list the versions,** newest first. For a deleted file the first command fails with a
   404, and the list shows a delete marker as the latest entry:

   ```sh
   CURRENT=$(aws s3api head-object --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --key prod/paywall.json --query ETag --output text)
   aws s3api list-object-versions --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --prefix prod/paywall.json
   ```

3. **Fetch the last good one** into a folder of its own, with `GOOD` set to its `VersionId`:

   ```sh
   mkdir -p restore
   aws s3api get-object --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --key prod/paywall.json --version-id "$GOOD" restore/paywall.json
   ```

4. **Check it** before anything reads it. This script opens the file as the library does, and prints what it
   holds; a file it cannot use throws, with the reason. Run it from the folder that holds `restore/`:

   ```ts
   import { OpenChameleon, file } from 'openchameleon'

   const handle = await OpenChameleon.manage('paywall', { storage: file({ dir: './restore' }) })
   const { experiments } = await handle.readExperiments()
   for (const experiment of experiments) {
     console.log(experiment.name, experiment.state, experiment.splits)
   }
   ```

   ```text
   paywall-2026 live [ 50, 50 ]
   ```

5. **Write it back**, on the condition that nobody has written since step 2. For a file that exists, name the ETag you
   noted there:

   ```sh
   aws s3api put-object --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --key prod/paywall.json --body restore/paywall.json --content-type application/json --if-match "$CURRENT"
   ```

   For a deleted file there is no ETag to name. Write it only if there is still no file:

   ```sh
   aws s3api put-object --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT_ID" --key prod/paywall.json --body restore/paywall.json --content-type application/json --if-none-match '*'
   ```

   A `PreconditionFailed`, a `ConditionalRequestConflict` or a 404 means that somebody else wrote or deleted in between:
   start again at step 2.

6. **Confirm.** `npx openchameleon show paywall --env production` shows the experiments. Servers take the file at
   their next refresh, within about 33 seconds by default. Each then reports, in `chameleon.status()`, a
   `configVersion` for `paywall` equal to the SHA-256 of the file you wrote (`shasum -a 256 restore/paywall.json`).

What a restore brings back and what it does not:

- The whole file as it was: every experiment, its state, seed and history. Users get the arms they had then, and
  an experiment that was live in that copy is live again at once.
- Changes made after that version are gone from the file, history included. They remain as versions in the bucket.
- Exposures already sent stay in your analytics. Note the times of the bad change and the restore, and
  [leave that period out](trustworthy-results.md#the-minutes-around-a-change).
- `revision` goes back too, so the next payload change reuses a number that the bad change already had. Tell the two apart
  by `configVersion` or by time. If your duplicate check has `revision` in its key, clear its keys after a restore; otherwise the
  next change is dropped as a repeat for users who had the bad one.
- An experiment created after that version is gone. Create it again **under a new name**: it draws a new seed, and one name
  would then hold two different draws.
- A version written in an earlier format than your release reads is refused (`UNKNOWN_FORMAT_VERSION`).

**With the file adapter** there are no versions, so the copy is the way back:
`cp experiments/paywall.json paywall.before.json`, and to restore, `cp paywall.before.json experiments/paywall.json`.
We ran this against a running server: it took the restored file at its next refresh, both after a change and after
the file had been removed, and reported the same `configVersion` as before.

### Start and stop at a set time

The library has no schedule of its own. Run the CLI from your scheduler. Save this as `start.sh` in the folder
that holds `openchameleon.config.json` and the installed CLI:

```sh
#!/bin/sh
cd "$(dirname "$0")" || exit 1
run() { npx --no-install openchameleon activate paywall paywall-2026 --env production --operator scheduler --yes; }
run
code=$?
# 2 means someone else wrote at the same moment and nothing was applied: try once more
[ "$code" -ne 2 ] || { sleep 5; run; code=$?; }
exit "$code"
```

With cron, at 09:00 on 4 January in the machine's time zone:

```text
0 9 4 1 * sh /srv/experiments/start.sh >>/srv/experiments/schedule.log 2>&1
```

For the stop, make `stop.sh` the same with `deactivate` and give it its own line.

- `--yes` is required: there is no terminal to ask on.
- Create the experiment beforehand. The job only activates it.
- The job needs the [management role](#1-create-the-bucket)'s credentials, and `npx` on its `PATH`, which is short under cron.
- A cron line with a date runs again next year. Remove it afterwards.
- A second run exits 1 (`INVALID_STATE`, the experiment is already live) and changes nothing. Any code but 0 should reach a person: the line above only writes to a log, so have something watch it.
- Servers follow at their next refresh, so the change is complete up to about 33 seconds later.

We ran `start.sh` twice over a temporary folder standing in for the bucket (exit 0, then exit 1); we did not run it under cron.

### Which arm for a list of ids

For a support question, or to pick test accounts, ask `openchameleon explain` for each id. It records nothing.
Save as `arms.sh`; it needs [`jq`](https://jqlang.org):

```sh
#!/bin/sh
# usage: sh arms.sh <instance> <environment> < ids.txt
# one line per id: the id, a tab, the arm ("-" when the user gets the default)
while IFS= read -r id || [ -n "$id" ]; do
  [ -n "$id" ] || continue
  out=$(npx --no-install openchameleon explain "$1" --env "$2" --json -- "$id"); code=$?
  # an id the library refuses still has a "variation" in the answer; any other failure has none: say why and stop
  arm=$(printf '%s' "$out" | jq -er 'if has("variation") then .variation // "-" else error(.error.message) end') || {
    [ "$code" -ne 0 ] || code=1
    exit "$code"
  }
  printf '%s\t%s\n' "$id" "$arm"
done
```

```sh
sh arms.sh paywall production < ids.txt
```

```text
user-1	control
user-2	control
user-3	slideshow
```

Ids are used exactly as written, so strip Windows line endings from the file first. Each id starts a process
that reads the instance's file again, and shows up in the machine's list of processes, so this is for tens or
hundreds of ids. The answer is for the document as it is now, not as it was on an earlier day.

For many ids, or outside Node, compute the assignment yourself from the experiment's seed and split
(`show paywall --json`) with the [assignment specification](assignment.md), and check your code against its
vectors. In Node, `getVariation` on a handle created without `onExposure` records nothing either.

### Send something once

A page can show the default for half a minute after a test starts. An email, a push message or a letter cannot be shown again, so whoever sends it must know that
it answers from the right document. Two calls do that: the one that starts the test says which version of the document has it, and each server makes sure it holds that version.

```text
Figure: one send, from start to the last record (expected)

 admin              sender                        any server (builds)              mail server
 activate ────────► keeps configVersion "9f1c…"
  { configVersion } next 1,000 people ──────────► refreshInstance(name, version)
                                                  peekVariation for each
                                                  queue: mail + exposure ────────► send ─► record the exposure
                    next 1,000 …                  (with instances, idle for an hour:
                                                   releaseInstance)
```

1. Make every change to the instance, then activate, and keep the `configVersion` the call returns.
2. For each group of people, on whichever server gets it: `refreshInstance` with that version, and go on only when the
   version held is the same.
3. Choose with `getVariation`, which records at once, or with `peekVariation`, and
   [record when the message is sent](#send-it-from-another-server).
4. Where each campaign has its own instance, [hold only those being sent](#one-instance-for-each-campaign).

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

/** The subject line for each user, from exactly the test this send was started with. */
export async function subjects(campaign: string, configVersion: string, userIds: string[]) {
  const held = await chameleon.refreshInstance(campaign, { configVersion })
  if (held.configVersion !== configVersion) {
    throw new Error('the campaign changed after the send began: stop, and look at it')
  }
  const instance = chameleon.getInstance(campaign, { default: { subject: 'News for you' } })
  return userIds.map((id) => {
    const { data, variation } = instance.getVariation(id)
    // The right document, and still the default: the test was stopped, or its payload does not fit this code.
    if (variation === null) throw new Error('no variation: stop, and look at the log')
    return { id, subject: data.subject }
  })
}
```

- Whoever starts the send can also read the version later: `(await admin.readExperiments()).configVersion`.
- Calling it for every group of people costs nothing: once a server holds the version, no request is made.
- Any change to the instance makes a new version, a label included. Make them before the send or after it.
- When the store cannot be read, `refreshInstance` rejects and nothing should go out yet: try the same group of people again. Everybody keeps their arm.
- `getVariation` records the exposure when the subject is chosen. To record it when the email is sent, on whichever server sends it, use
  [`peekVariation`](#look-now-record-later).

**When a check fails half way,** some groups have gone out and some have not. The library does not know which: your job
keeps that.

| What you see                  | What happened                                                     | What to do                                                                         |
| ----------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `refreshInstance` rejects     | the store cannot be read, or the document is refused              | send nothing for this group; try it again. A refused document needs a repair first |
| another `configVersion`       | the instance changed after the send began                         | stop every sender, and read the history with `openchameleon show`                  |
| `variation` is `null` for all | the experiment is not live, or its payload does not fit your code | stop, and look for `INVALID_PAYLOAD` in the log                                    |
| `variation` is `null` for one | that id is invalid (`INVALID_ID`)                                 | correct or skip that person                                                        |

- **Only a label, a note or another experiment changed:** take the new version from `readExperiments()` and send the rest
  with it. Arms do not move.
- **The payload changed:** the rest would get other texts than the first groups. Decide that on purpose.
- **The test was stopped or replaced:** the rest are not part of the same test. Do not add the two up.
- A group that runs twice records twice with the same `exposureKey`, so count unique users.
- In the example above, an invalid id part way through a group throws after the people before it were counted, although
  nothing was sent to them. Recording at the send, with `peekVariation`, avoids that.

### One instance for each campaign

Each campaign that has a test gets an instance of its own, so their results never mix. After a year there are thousands, and a server needs only the ones being sent. Keep them apart from
the instances of the product, under a prefix (or in a folder) of their own, and let the servers that send hold only what they are sending:

```text
Figure: two places, two ways to load (expected)

 experiments/            checkout.json  search.json  …          the product's servers: create({ storage })
 experiments-campaigns/  campaign-1.json … campaign-6000.json   the ones that send:    create({ storage, instances: [] })
                                                                  refreshInstance ─► send ─► releaseInstance
```

```ts
import { file, OpenChameleon } from 'openchameleon'

const campaigns = await OpenChameleon.create({
  storage: file({ dir: './experiments-campaigns' }),
  instances: [],
  onExposure: (event) => console.log(event),
})

/** When each campaign was last used on this server. */
const lastUsed = new Map<string, number>()

/** For each group of people, on whichever server gets it. */
export async function subjectsFor(campaign: string, configVersion: string, userIds: string[]) {
  lastUsed.set(campaign, Date.now())
  const held = await campaigns.refreshInstance(campaign, { configVersion })
  if (held.configVersion !== configVersion) throw new Error('the campaign changed: stop')
  const instance = campaigns.getInstance(campaign, { default: { subject: 'News for you' } })
  return userIds.map((id) => {
    const { data, variation } = instance.getVariation(id)
    if (variation === null) throw new Error('no variation: stop, and look at the log')
    return { id, subject: data.subject }
  })
}

/** Every minute: let go of the campaigns that nobody has asked for in an hour. */
setInterval(() => {
  for (const [campaign, at] of lastUsed) {
    if (Date.now() - at < 3_600_000) continue
    campaigns.releaseInstance(campaign)
    lastUsed.delete(campaign)
  }
}, 60_000).unref()
```

- **Each server lets go by itself**, after a time without work. A message "this campaign is finished" would reach one server behind a load balancer, not all of them. A group that comes later takes the campaign on again.
- Do not call `releaseInstance` after each group: another group may be in the middle of using the campaign.
- What is never let go is read at every refresh until the server restarts. A thousand forgotten campaigns cost each server about $35 a month in requests on Amazon S3
  ([derived](limits-and-scale.md#all-instances-or-only-some): 1,000 reads × 86,400 refreshes).
- Do not delete the documents of finished campaigns: they are the record of what was sent, and they cost nothing while nobody holds them.
- With thousands of names, `openchameleon list` still reads them all: it is meant for people.

## When something goes wrong

**Who changed the store?** The history inside a document is written by whoever writes the document,
so it is a convenience, not an audit log. To see who wrote to the bucket, turn on S3 server access
logs or CloudTrail data events for it (data events are off by default and cost extra).

**Everyone gets the default.** Run `openchameleon list --env production`: no live experiment means it was never
activated (nothing is logged for this). A live one: check that your server has the same bucket and prefix and the
same instance name (with the `instances` option, that the name is in it or was read by `refreshInstance`), wait 33 seconds,
and look for `INVALID_PAYLOAD`, `INSTANCE_NOT_LOADED`, `INVALID_ID`, `INSTANCE_NOT_FOUND`,
`STORE_EMPTY`, `INSTANCE_REMOVED` or `DOCUMENT_REFUSED` in the log.

At startup, `create()` and `OpenChameleon.manage` reject with a `StartupError`; the CLI exits 4.

| Code                     | Usual cause                                                                                                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `STORE_UNREACHABLE`      | a wrong bucket name or region (S3 reports both the same way), a folder that does not exist (`file()` never creates it), no network, a timeout                                                                                                                                                    |
| `STORE_ACCESS_DENIED`    | no credentials found, expired credentials, a missing `s3:GetObject` or `s3:ListBucket`, or a bucket owned by another account when `expectedBucketOwner` is set                                                                                                                                   |
| `UNKNOWN_FORMAT_VERSION` | a stored file has another format version. Newer: upgrade the server. Written by an earlier release: move it out of the store's folder and keep it, then create its experiments again under new names, so that their exposure keys are new (or import them again if they came from aws-chameleon) |
| `INVALID_DOCUMENT`       | a stored file is invalid, or a link or a folder has its name; the message says which. A 0.3.x server or tool also says it for a document in which a note was changed ([going back](start-and-deploy.md#upgrade-from-03x-to-040-and-go-back))                                                     |

After startup, a management call can reject with `CONFLICT` (someone wrote first, or the document is no longer the `expectedVersion` you named; run it again),
`NOT_FOUND`, `EXPERIMENT_EXISTS`, `ANOTHER_EXPERIMENT_LIVE` (deactivate or swap), `INVALID_STATE`,
`DOCUMENT_TOO_LARGE` (for locales that would multiply the payloads past the limit, use fewer locales or smaller payloads, archive old experiments, or raise `maxLocaleValues` in code on every server and writer: the CLI is fixed at 500,000. A stored file already over it can only be read with a higher limit; else delete archived experiments, or raise `maxDocumentBytes` in code on every server and
writer: the CLI is capped at 1 MiB. Where not even archiving fits, archive and delete with a `manage` handle with a larger one, one call right after the other. When the store itself refused the write, raise the store's limit instead) and the other
typed errors. `INVALID_PAYLOAD` also refuses a `create` or `update` that does not fit the `default` or `validate` given to
`manage`, and `INVALID_NAME` a note past [its limits](../packages/openchameleon/README.md#notes-on-an-experiment).
`refreshInstance` rejects with `STORAGE_FAILED` when it cannot read, and with `CLOSED` after `close()`. Every error is a `ChameleonError` with a stable `code`, so branch on `code`. The CLI's
exit codes are 0 success, 1 refused, 2 conflict, 3 not found, 4 store unusable and 64 wrong usage.
