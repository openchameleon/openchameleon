# OpenChameleon 🦎

[![npm](https://img.shields.io/npm/v/openchameleon?logo=npm)](https://www.npmjs.com/package/openchameleon)
[![CI](https://github.com/openchameleon/openchameleon/actions/workflows/ci.yml/badge.svg)](https://github.com/openchameleon/openchameleon/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/node/v/openchameleon)](https://nodejs.org)

> **The open-source server-side A/B testing framework.**
> Zero infrastructure, assignment from memory. Test your backend logic — and your AI features.

Define experiments and variations in code, assign users deterministically, and read the assignment
from memory on every request — with experiment configuration stored durably in cloud object storage
you already run.

```bash
npm install openchameleon
```

**Status: 🌱 Release 0.2.0.** The library, the S3 storage adapter (`@openchameleon/s3`), the
command line (`@openchameleon/cli`) and the [guides](guide/README.md) are on npm and tested, and their public
surfaces may still change in a minor release before 1.0. The [package reference](packages/openchameleon/README.md)
lists every call, and the [roadmap](ROADMAP.md) says what the first release holds and what comes after it.

## Table of contents

- [Successor to `aws-chameleon`](#successor-to-aws-chameleon)
- [What it is not](#what-it-is-not)
- [Where to look](#where-to-look)
- [Conventions](#conventions)

## Successor to `aws-chameleon`

OpenChameleon replaces [`aws-chameleon`](https://www.npmjs.com/package/aws-chameleon), the S3-backed
A/B/n testing library it grew out of. `aws-chameleon` is no longer developed, and it will be marked
deprecated on npm when OpenChameleon reaches 1.0.0.

OpenChameleon keeps the idea: experiment configuration lives in a bucket you own, is read into
memory and assigned in-process, and your code names the part of the product under test rather than
the experiment, so experiments change without a deploy. Everything underneath is rebuilt. It is
**not** a drop-in upgrade: the API, the storage layout and the assignment hashing are all new, so
the library reads no `aws-chameleon` bucket (the command line's one-time `import` reads one, read only, and
converts its experiments), and users are re-randomized when an experiment moves across. The
[migration guide](guide/migrating-from-aws-chameleon.md) maps every `aws-chameleon` call to its replacement and
walks through the move.

## What it is not

Not a marketer's tool: there is no visual editor, no heatmaps, no session replay and no surveys. OpenChameleon is a
library for engineers: experiments are defined, assigned and changed from server code and the command line.

## Where to look

| Doc                                                                              | What it is                                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [`guide/usage.md`](guide/usage.md)                                               | The usage guide: create the bucket, run `openchameleon init`, a first experiment, and the recipe book               |
| [`guide/migrating-from-aws-chameleon.md`](guide/migrating-from-aws-chameleon.md) | The migration guide from `aws-chameleon`: every call, the stored ids, the experiments and the rollout               |
| [`guide/api-reference.md`](guide/api-reference.md)                               | The API reference: every export, option, command, exit code, error code and log code, linked to the package READMEs |
| [`guide/assignment.md`](guide/assignment.md)                                     | How an id becomes a variation, specified for a port to another language, with its conformance vectors               |
| [`guide/limits-and-scale.md`](guide/limits-and-scale.md)                         | What grows with traffic and fleet size, the measured speed and memory, and the cost of the bucket requests          |
| [`guide/README.md`](guide/README.md)                                             | The index of the guides                                                                                             |
| [`ROADMAP.md`](ROADMAP.md)                                                       | What the first release holds, what comes next, and how releases work                                                |
| [`RELEASING.md`](RELEASING.md)                                                   | How a release is cut: the version bump, the tag, the approval and the one-time setup                                |
| [`CHANGELOG.md`](CHANGELOG.md)                                                   | What changed in each version                                                                                        |
| [`packages/openchameleon/README.md`](packages/openchameleon/README.md)           | The library reference: every call, option, error code and log code                                                  |
| [`packages/s3/README.md`](packages/s3/README.md)                                 | The S3 storage adapter                                                                                              |
| [`packages/cli/README.md`](packages/cli/README.md)                               | The command line                                                                                                    |
| [`CONTRIBUTING.md`](CONTRIBUTING.md)                                             | How to set up, what the checks run, and how a change is reviewed and merged                                         |
| [`SECURITY.md`](SECURITY.md)                                                     | How to report a vulnerability privately, and what is in scope                                                       |
| [`PRIVACY.md`](PRIVACY.md)                                                       | What the packages and the command line send, store and log, and where a user id goes                                |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)                                       | The community's standards                                                                                           |

## Conventions

**License:** Apache-2.0.

It is built to a strict engineering baseline: TypeScript (strict), linting and formatting with zero
warnings, tests under each package's `tests/` mirroring its `src/`, and CI running the same gates — **a fresh clone must
pass `pnpm install` and then `pnpm check`, which runs lint, lint:arch, format:check, check:docs, check:vectors, check:changeset, check:release, typecheck, test, test:release, build, api:surface:check, smoke, check:tarballs, check:leaks and check:examples, with no manual setup.** That baseline
is in place and green. [`CONTRIBUTING.md`](CONTRIBUTING.md) is the one source for setting up (Node.js, `python3` and the pinned pnpm), for
what each gate checks and for how a change is merged.
