# scripts/provenance

Status: implemented; living.

`pnpm` here is a shim. The release workflow's publish job puts this folder first on `PATH`, so every
`pnpm` call made while publishing lands in it, including the ones a task runner makes with a filtered
environment.

```text
Figure — what the shim does with a call (expected)

 pnpm <args> ──► provenance/pnpm ──► finds the next `pnpm` on PATH (never itself)
                      │
                      ├─ first non-option word is `publish` ──► real pnpm <args> --provenance
                      │                                          (unless --provenance is already there)
                      └─ anything else ───────────────────────► real pnpm <args>, unchanged
```

## Table of contents

- [Why](#why)
- [What it stores](#what-it-stores)
- [Errors](#errors)

## Why

pnpm 12 asks for provenance only through the `--provenance` flag; the `NPM_CONFIG_PROVENANCE` variable npm
read is ignored. Left to decide for itself, pnpm attaches provenance when publishing through trusted
publishing, but if its lookup fails it warns and publishes the tarball unsigned, which cannot be undone.
`changeset publish` runs `pnpm publish` with no way to pass a flag, so the shim adds it: a failed
attestation then fails the publish.

The command is the first argument that is not an option or the value of `--filter`, `-F`, `--dir`, `-C` or
`--workspace-dir`, so `pnpm -r publish` and `pnpm --filter x publish` count as publishes and
`pnpm --filter publish build` does not.

## What it stores

Nothing. It reads `PATH` and the arguments.

## Errors

| Message                                              | Meaning                                     | What to do                                  |
| ---------------------------------------------------- | ------------------------------------------- | ------------------------------------------- |
| `provenance shim: no pnpm on PATH besides this shim` | no real `pnpm` after this folder (exit 127) | the job's pnpm setup step did not run first |

Its tests are in `tests/scripts/provenance-shim.test.mjs`, against a stub `pnpm` that echoes its arguments.
