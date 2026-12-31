# OpenChameleon 🦎

[![npm](https://img.shields.io/npm/v/openchameleon?logo=npm)](https://www.npmjs.com/package/openchameleon)
[![CI](https://github.com/openchameleon/openchameleon/actions/workflows/ci.yml/badge.svg)](https://github.com/openchameleon/openchameleon/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/node/v/openchameleon)](https://nodejs.org)

> **The open-source server-side A/B testing framework.**
> No server or database to run, only a bucket you own. Assignment from memory. Test your backend logic — and your AI features.

Define experiments and variations in code, assign users deterministically, and read the assignment
from memory on every request — with experiment configuration stored durably in cloud object storage
you already run.

```bash
npm install openchameleon
```

**Try it with no AWS:** the library's [first run](packages/openchameleon/README.md#how-it-works) is one file that
prints a result. You need Node.js 22 or later, and for real use a bucket.

**Status: 🌱 Release 0.3.1.** The library, the S3 storage adapter (`@openchameleon/s3`) and the
command line (`@openchameleon/cli`) are on npm and tested, and their public surfaces may still change in a minor
release before 1.0. These pages are from `main`, which can be ahead of that release: read
[the pages as released in 0.3.1](https://github.com/openchameleon/openchameleon/tree/v0.3.1) for what you install. The [package reference](packages/openchameleon/README.md)
lists every call, and the [roadmap](ROADMAP.md) says what each release holds and what comes next.

## Table of contents

- [When to use it, and when not](#when-to-use-it-and-when-not)
- [Successor to `aws-chameleon`](#successor-to-aws-chameleon)
- [What it is not](#what-it-is-not)
- [Where to look](#where-to-look)
- [Conventions](#conventions)

## When to use it, and when not

**It is good at** testing what your server does: a different algorithm, prompt, price or layout payload, chosen in your
own process with no network call on the request path. You change experiments without a deploy, the configuration stays
in your bucket, and each exposure (who was shown which variation) goes to your own analytics.

**Use something else if:**

- you want a dashboard and statistics out of the box: this library assigns users and hands you each exposure, and the analysis is yours;
- you need targeting rules (by country, plan or other attributes): there are none, so your code decides who is in the test;
- your tests run only in the browser: this is a Node.js library for servers;
- a change must reach every server within a second: servers re-read the bucket every 30 seconds by default, nothing is
  pushed, and a much shorter interval means many more list requests. For something sent only once, such as an email, a
  server can [read that one instance at once](guide/usage.md#send-something-once).

## Successor to `aws-chameleon`

OpenChameleon replaces [`aws-chameleon`](https://www.npmjs.com/package/aws-chameleon), the S3-backed
A/B/n testing library it grew out of. `aws-chameleon` is no longer developed, and it will be marked
deprecated on npm when OpenChameleon reaches 1.0.0.

OpenChameleon keeps the idea: experiment configuration lives in a bucket you own, is read into
memory and assigned in-process, and your code names the part of the product under test rather than
the experiment, so experiments change without a deploy. Everything underneath is rebuilt. It is
**not** a drop-in upgrade: the API, the storage layout and the assignment hashing are all new, so
the library reads no `aws-chameleon` bucket (the command line's one-time `import` reads one, read only, and
converts its experiments). The
[migration guide](guide/migrating-from-aws-chameleon.md) maps every `aws-chameleon` call to its replacement and
walks through the move.

## What it is not

Not a marketer's tool: there is no visual editor, no heatmaps, no session replay and no surveys. OpenChameleon is a
library for engineers: experiments are defined, assigned and changed from server code and the command line.

## Where to look

| Doc                                                                              | What it is                                                                        |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [`guide/usage.md`](guide/usage.md)                                               | Set up a bucket, run a first experiment, and the recipe book                      |
| [`guide/start-and-deploy.md`](guide/start-and-deploy.md)                         | Start a server so that nobody gets the default by mistake, and release it         |
| [`guide/send-exposures.md`](guide/send-exposures.md)                             | Send each exposure to your analytics or your database: batches, retries, shutdown |
| [`guide/migrating-from-aws-chameleon.md`](guide/migrating-from-aws-chameleon.md) | The move from `aws-chameleon`                                                     |
| [`packages/openchameleon/README.md`](packages/openchameleon/README.md)           | The library: every call, option, error code and log code                          |
| [`packages/s3/README.md`](packages/s3/README.md)                                 | The S3 storage adapter                                                            |
| [`packages/cli/README.md`](packages/cli/README.md)                               | The command line                                                                  |
| [`guide/code-map.md`](guide/code-map.md)                                         | Every folder and source file, and where to look for a task                        |
| [`guide/README.md`](guide/README.md)                                             | Every other guide: API reference, assignment, results you can trust, limits       |

Common tasks, step by step:

- **I send emails or messages once:** [send something once, from many servers](guide/usage.md#send-something-once).
- **I have thousands of instances:** [hold only the ones a server needs](guide/limits-and-scale.md#change-running-servers-to-hold-only-some).
- **I want to look without counting:** [look now, record later](guide/usage.md#look-now-record-later).
- **I move from `aws-chameleon` step by step:** [one instance at a time](guide/migrating-from-aws-chameleon.md#moving-one-instance-at-a-time).
- **I run 0.3.x:** [upgrade to 0.4.0, and go back](guide/start-and-deploy.md#upgrade-from-03x-to-040-and-go-back).

Also: [roadmap](ROADMAP.md), [changelog](CHANGELOG.md), [contributing](CONTRIBUTING.md), [security](SECURITY.md),
[privacy](PRIVACY.md), [code of conduct](CODE_OF_CONDUCT.md) and [releasing](RELEASING.md).

## Conventions

**License:** Apache-2.0. A fresh clone passes `pnpm install` and then `pnpm check`;
[`CONTRIBUTING.md`](CONTRIBUTING.md) says how to set up, what each gate checks and how a change is merged.
