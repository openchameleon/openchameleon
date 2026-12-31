# Privacy

What OpenChameleon's packages and command line send, store and log, and where a user id goes, so you can place it in your own
privacy review.

> **Scope:** the three packages (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`) and this repository's workflows.
> **Status:** release 0.3.1; living. This is engineering guidance, not legal advice, and no certification of
> any kind. It states what the code does (each claim below is checked against the source) and where your own choices decide
> the rest; whether your use is lawful is a question for your own counsel.

- [In short](#in-short)
- [What each package does on the network](#what-each-package-does-on-the-network)
- [What is stored, and where](#what-is-stored-and-where)
- [Where a user id goes](#where-a-user-id-goes)
- [What is logged](#what-is-logged)
- [This repository](#this-repository)
- [Your side of it](#your-side-of-it)

## In short

```text
  your server process                                         your storage
  ┌───────────────────────────────────┐  documents (read)   ┌─────────────────┐
  │ openchameleon  ── assigns in RAM  │◄───────────────────►│ S3 bucket, S3-  │
  │ @openchameleon/s3 (only network)  │  documents (write)  │ compatible store│
  │                                   │                     │ or local folder │
  │ getVariation(id) ─► onExposure ───┼──► your analytics   └─────────────────┘
  └───────────────────────────────────┘     (your function)
        nothing goes to the authors or any third party
```

- **The libraries and the command line send nothing to the authors or to any third party.** There is no telemetry, no usage
  ping, no update check and no crash report. The only network traffic is `@openchameleon/s3` talking to the bucket and endpoint
  you name.
- **No user id is stored by the library.** An id is hashed in memory to pick a variation. It leaves the library only in the
  exposure event, which is handed to the `onExposure` function you write, or returned to your code by `peekVariation`.
- **You are the controller of whatever you do with that event.** OpenChameleon has no hosted service, so there is no data
  processing agreement to sign with the project: no data reaches it.

## What each package does on the network

| Package                   | Network use                                                                                                                                                                                                                                                                                                                                                                                                                                             | Evidence                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openchameleon` (library) | None. It imports only `node:crypto`, `node:fs`, `node:fs/promises`, `node:path` and `node:timers/promises`, has no runtime dependency, and no install script.                                                                                                                                                                                                                                                                                           | the imports under `packages/openchameleon/src`; `packages/openchameleon/package.json` has no `dependencies` and no install-time script                                                                                                                                                                                                                                                                   |
| `@openchameleon/s3`       | Requests to the bucket (and endpoint, when you give one): `GetObject`, `PutObject` and `ListObjectsV2` only (the read-only reader the import uses sends the first and last), through `@aws-sdk/client-s3`.                                                                                                                                                                                                                                              | `packages/s3/src/s3-adapter.ts` and `s3-reader.ts` (the three commands, and `newClient`, which sets only the region, the endpoint and the timeouts)                                                                                                                                                                                                                                                      |
| `@openchameleon/cli`      | None of its own. Every command that reaches a store goes through `@openchameleon/s3`, to the bucket or endpoint you pass or put in the config file. It reads one environment variable itself, `OPENCHAMELEON_OPERATOR`: a name you choose to have recorded in an experiment's history, in your own bucket. `explain` takes a user id as an argument: it sends and records it nowhere and does not print it, but your shell's history keeps the command. | the imports under `packages/cli/src` (no HTTP, socket or `fetch` use: `node:path`, `node:fs`, `node:fs/promises`, `node:util`, `node:stream`, `node:readline` and the two sibling packages; `@openchameleon/s3` is reached in `storage.ts` and `import/s3-source.ts`); `process.env` is handed over in `bin.ts` and only `OPENCHAMELEON_OPERATOR` is read, in `run.ts`; `commands/explain.ts` for the id |
| Any adapter you write     | Whatever it does.                                                                                                                                                                                                                                                                                                                                                                                                                                       | not in this repository                                                                                                                                                                                                                                                                                                                                                                                   |

Two points that rest on `@aws-sdk/client-s3` and not on this repository's code (inferred from the SDK's documentation, not
checked here):

- Where the AWS credentials come from. `newClient` passes none, so the SDK finds them its own way (environment, a profile, or a
  role), which for a role can mean a request to the cloud provider's metadata or token service.
- What headers each request carries, such as the SDK's user-agent string. OpenChameleon adds none of its own, except one option: when you set `expectedBucketOwner` (the bucket owner's account id), it is
  sent as `ExpectedBucketOwner` on every request (`packages/s3/src/s3-adapter.ts`, the option's doc comment and its use).

The command line refuses an endpoint that holds a user name or password and warns on one that is not HTTPS and not on this
machine (`packages/cli/src/config/load.ts`, `parseEndpoint` and `endpointAdvice`).

## What is stored, and where

- **Experiment documents** in the store you choose: the instance's experiments, their variations and payloads, bucket splits and
  settings, and a history of changes, written by you or by the command line, plus a random per-experiment seed the library
  generates (`randomInt` in `packages/openchameleon/src/runtime/management.ts`). A document holds no user id: its fields are
  those of `StoredExperiment` and `HistoryEntry` in `packages/openchameleon/src/core/document.ts` and `history.ts`, and
  assignment reads an id but never writes one (`packages/openchameleon/src/runtime/serve.ts`). The payloads, an
  experiment's `label` and `notes`, and the optional `operator` on a history entry (who made the change) are free text you
  supply, so keep personal data out of them; `operator` is a person's name if you put one there.
- **One probe object**, `.openchameleon-init`, written by `openchameleon init` to test that the store refuses a stale write; it
  holds no user data (`packages/openchameleon/src/storage/README.md`, "The probe key").
- **In memory**, the last good copy of each document, which is how a request is answered with no I/O.
- **On local disk**, by the file adapter, the same documents in the folder you name, with short-lived `.lock` and temporary
  files beside them while a write is in progress. A crash can leave a hidden temporary file, or an empty `.<name>.json.lock.stale-<id>` file, which the next write of that document removes once it is 10 seconds old (`packages/openchameleon/src/storage/file-adapter.ts`, and the write sequence
  in `packages/openchameleon/src/storage/README.md`); and, by the command line's `import --map <path>`, two local files
  (`<path>.json` and `<path>.csv`) that map the old experiment, arm and instance names and ids to the new ones
  (`packages/cli/src/commands/import.ts`, `packages/cli/src/import/report.ts`, `mapJson`). They hold experiment names, not user
  data; the JSON file also names the old bucket and prefix (or folder) and the store written to. `import` reads its source, an old bucket or a local folder, and never writes to it
  (`packages/cli/src/import/source.ts`).

Residency follows the store you wire: a document lives in your bucket's region, and an instance reads it from wherever your
process runs.

## Where a user id goes

The id you pass to `getVariation` is any stable string (a user id, a device id, a session id). It is checked, hashed and mapped to
a bucket in memory, and then:

- it is carried in the **exposure event** (`unitId`, and `exposureKey`, which contains it) to your `onExposure` function, which
  is called when a user is put in a variation and shown it. The function is yours: the library keeps no queue and sends the
  event nowhere else (`packages/openchameleon/src/runtime/exposure.ts`, `types.ts`);
- `peekVariation` returns the same event to your code as `exposure`: plain data that holds the id. It is `null` for the
  default, a forced view and an invalid id. If you put it on a queue or in a database, that copy is yours to protect and
  delete, and it does not pass through your `onExposure` filters unless your code sends it through them
  ([send it from another server](guide/usage.md#send-it-from-another-server));
- `openchameleon import --check-ids <file>` reads ids from your file to compare arms; it keeps and prints none of them
  (`packages/cli/src/import/verify.ts`, `checkIds`);
- it is **not** in any log line or `error` event: the line for an id the library cannot bucket carries only the id's type
  (`idType`, in `packages/openchameleon/src/runtime/serve.ts`), and a failure of `onExposure` carries only the error's name and
  code, never its message (`exposure.ts`, `failureFields`).

So the privacy of an id is decided by what you pass in. If all you have is an email address or other personal data, **hash it in
your own code first**; the usage guide shows how ([`guide/usage.md`](guide/usage.md)). The event also carries the instance name,
the experiment key, the variation, the revision, a document hash and a timestamp, none of which is about a person.

## What is logged

The library writes lines to the logger you pass, or to the console when you pass none (`console.info`, `console.warn` and
`console.error` in `packages/openchameleon/src/runtime/runtime.ts`), and raises the `error` event for warnings and errors. A line carries
a code, an instance name and counts or names, never an id, a payload, a locale or a note; the codes and their fields are tabulated in
[`packages/openchameleon/src/runtime/README.md`](packages/openchameleon/src/runtime/README.md). The command line writes its
results and questions to standard output and standard error.

## This repository

- **The repository holds no site, no analytics script and no tracking.** Its documents are Markdown, and nothing in its
  workflows sends data to a service other than GitHub and, for a release, the npm registry and the public Sigstore services. `adapters.yml` also downloads the image of its test server from `cgr.dev`,
  Chainguard's registry.
- **The workflows** (`.github/workflows/`) are `ci.yml` (build and test), `adapters.yml` (the storage adapters on Windows and
  against a test server), `api-surface-base.yml` and `pr-text.yml` (checks of a pull request), `codeql.yml` (code scanning, results kept in this
  repository's Security tab) and `release.yml` (publishes the packages to the npm registry from a tag, after a maintainer
  approves it; it publishes with `npm publish --provenance` and holds `id-token: write`, so npm sends a signed provenance
  attestation about the build, through the public Sigstore services (its certificate authority and transparency log), where
  it is public: the statement says which repository, commit and workflow built the tarballs, and holds no user data
  (`.github/workflows/release.yml`, the `publish` job)). The one secret the build reads beyond the token GitHub provides, `LEAK_SCAN_EXTRA`, holds search terms for the
  scan that keeps private pointers out of public files; it is not sent anywhere.
- **GitHub** handles what you post here (issues, pull requests, discussions, reports) under its own terms; keep a report free of
  real user ids, document contents, bucket names and credentials, and report a vulnerability privately as
  [`SECURITY.md`](SECURITY.md) says.

## Your side of it

OpenChameleon gives you mechanisms; the policy is yours.

| You decide                         | What to do                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| What an id is                      | A random user or session id, or a hash of personal data, never the personal data itself                            |
| Where `onExposure` sends the event | Your analytics, under your own retention and deletion rules; the library cannot recall an event it has handed over |
| Where the documents live           | A bucket or folder in the region you need; the least-privilege policies are in [`guide/usage.md`](guide/usage.md)  |
| Who can write the store            | Whoever can write it changes what is served, by design ([`SECURITY.md`](SECURITY.md), "What is out of scope")      |

A deletion request for a person concerns your analytics and your own systems: the library holds no record of them to erase.
