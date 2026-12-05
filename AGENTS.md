# AGENTS.md — OpenChameleon

> The operating manual for AI agents working in this repository. `CLAUDE.md` is a symlink to this file, so every
> agent reads the same one: edit `AGENTS.md`, never the link. It says how to work here; how the library behaves is in
> the docs it links to.

OpenChameleon is an open-source, **server-side-first A/B/n experimentation** library for Node.js: experiment
configuration lives in cloud object storage, and variation assignment happens in memory on the request path. It is a
ground-up successor to `aws-chameleon`, with no backwards compatibility; the
[migration guide](guide/migrating-from-aws-chameleon.md) says how to move over.

Start with the [README](README.md), then the [usage guide](guide/usage.md), the
[assignment specification and its vectors](guide/assignment.md) and the
[storage adapter contract](packages/openchameleon/src/storage/README.md). [`ROADMAP.md`](ROADMAP.md) is what has shipped and what is
next. How to contribute: [`CONTRIBUTING.md`](CONTRIBUTING.md); how to report a vulnerability:
[`SECURITY.md`](SECURITY.md).

## Table of contents

- [Repository layout](#repository-layout)
- [Principles](#principles)
- [Working process and conventions](#working-process-and-conventions)
- [Invariants](#invariants)

## Repository layout

A pnpm workspace of three packages, released at one version: `packages/openchameleon` (`openchameleon`: assignment,
documents, the experiment lifecycle, the runtime and `onExposure`, the file adapter and the adapter conformance kit),
`packages/s3` (`@openchameleon/s3`: the S3 storage adapter) and `packages/cli` (`@openchameleon/cli`: the
`openchameleon` command). Tests live under each package's `tests/`, mirroring its `src/`; the gates live in
`scripts/` and `scripts/checks/`, each with a README.

## Principles

- **SOLID** — single responsibility; extend by composition and new adapters, not edits; substitutable
  implementations proven by one conformance suite; small interfaces; depend on abstractions (inject the storage
  adapter, `Clock`, `Random`).
- **DRY** — one source of truth; derive state, don't duplicate it; reuse before adding.
- **KISS / YAGNI** — the simplest thing that works, for today's requirement. Over-engineering is a failure.
- **Fail fast, typed errors** — validate at boundaries; typed errors over thrown strings; never silently swallow.
- **Security by default** — stored bytes are untrusted (safe parse, size cap); least privilege; never log keys,
  personal data or payloads.
- **Determinism where it matters** — a pure, storage-agnostic core: no I/O, time, randomness or cloud SDK,
  lint-enforced.
- **Readable over clever; leave it cleaner** — delete dead code and assets.

## Working process and conventions

**Ask before consequential decisions.** For a choice that is hard to reverse or outward-facing — the public API and
exports, the stored document format, the assignment function, dependencies, architecture — present the options with
their trade-offs and a recommendation, and get agreement before building. Decide reversible details yourself and say
which ones you chose, so they can be vetoed.

1. **A branch per change, docs included**; nothing goes straight to `main`, and every pull request waits for the
   maintainer's approval before it merges. Squash-merge, then delete the branch.
2. **Build with tests, not after** — no untested code; tests are deterministic and named after the spec rule or
   invariant they prove; bucketing and concurrency get property tests.
3. **`pnpm check` runs every gate, and CI runs the same ones.** A fresh clone passes `pnpm install` then
   `pnpm check`. A new gate goes into `scripts.check` and CI in the same change.
4. **Review adversarially, before merge**: parallel reviewers, one lens each (correctness end to end, bug-hunt,
   security, scale and performance, code quality, testing quality, docs fidelity); a separate run of `pnpm check` on
   a pinned copy is the check, never the author's own report. Real findings are fixed in the same change or recorded
   with a severity and where they go.
5. **Keep the docs current in the same change** — the guides, the package READMEs, [`ROADMAP.md`](ROADMAP.md) and a
   changeset for anything shipped. A README sits beside every module and every script someone runs: what it does,
   how its parts connect, what it stores, worked examples, every error and what a user sees. Code comments explain
   behaviour and why, briefly.
6. **No pointer a reader cannot reach** — public text links only to public places and carries no bare internal id;
   removing a citation means rewriting the sentence.
7. **Never `--no-verify`**, never bypass a hook; never a `Co-Authored-By` or any AI-attribution line in a commit,
   pull request or doc.
8. **Strict TypeScript**; discriminated unions over class hierarchies; `readonly` state; pluggable seams behind
   explicit interfaces, each with a conformance suite. **The core imports no cloud SDK** — `lint:arch` enforces it.
9. **No backwards compatibility** with `aws-chameleon`: its data is not read by the library and no shim is kept; its
   API's shape and names stay wherever no flaw forces a change.
10. **Agent history is working history**, not documentation: conclusions land in tracked docs.

Releases are automated and human-gated: a changeset for the bump, an `[Unreleased]` entry in `CHANGELOG.md`, a pushed version
tag, and a publish behind a protected environment — see [`RELEASING.md`](RELEASING.md).

## Invariants

- **Byte-stable bucketing**: the assignment function is specified — one canonical hash, a salt per experiment and the
  id rule — and published with cross-language conformance vectors; changing it is a breaking, versioned event.
- **Exposure logging by construction**: an id put in an arm records one exposure, with a key that lets repeats be
  dropped; the default, a forced view and an invalid id never record one. Wherever `onExposure` is documented, it
  says what it signifies: it is called when a user is put in a variation and shown it, so the team can send it to its
  analytics.
- **Correctness lives in this library**: bucketing, exposure, statistics and governance are part of the open-source
  core, under its licence.
