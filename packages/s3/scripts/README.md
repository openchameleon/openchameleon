# packages/s3/scripts

Status: implemented; not yet run against MinIO.

The scripts someone runs for the S3 adapter. One lives here: `minio-conformance.mjs`, which runs the
adapter conformance suite and the stale-write probe against a real S3-compatible store, a throwaway
MinIO in Docker. It is not part of `pnpm check`, because it needs Docker. The `s3 conformance (MinIO)`
job of CI runs it on every pull request.

## Table of contents

- [minio-conformance.mjs](#minio-conformancemjs)

## minio-conformance.mjs

```text
Figure — one run

  pnpm test:s3:minio (repository root)          CI: pnpm -r run build, then this script
     │  builds every package first
     ▼
  docker info ── fails ──► "Docker is not running…"   exit 2   (Docker is never started for you)
     │ ok
     ▼
  image here already? ── no ──► docker pull, 3 tries 10 s apart ── all fail ──► "could not be pulled"  exit 1
     │
     ▼
  docker run  <image>  on 127.0.0.1:<random port>, random throwaway credentials
     │
     ▼
  wait for /minio/health/live (up to 30 s) ── not ready ──► "MinIO did not become ready…" + its log   exit 1
     │
     ▼
  print the MinIO release; create the bucket openchameleon-test
     │
     ├─► every conformance check, each on its own adapter prefix (run-1/, run-2/, …)   ok / FAIL per check
     ├─► the stale-write probe, on an adapter with prefix probe/                       ok / FAIL
     │
     └─► the control: every check again with IfMatch and IfNoneMatch taken off each write (control-N/)
           the checks that need the condition must FAIL; a plain write-and-read must still pass
     │
     ▼
  always: docker rm -f -v the container (also on Ctrl-C and SIGTERM)
```

Run it from the repository root, with Docker already running:

```text
pnpm test:s3:minio
```

The image is `cgr.dev/chainguard/minio`, Chainguard's build of MinIO from source, because MinIO's own image
cannot be pulled without a login. It is pinned by digest, which holds MinIO `RELEASE.2026-12-21T00-09-29Z`
(`sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7`, the digest `latest` had on
2026-12-25). Chainguard publishes only `latest` free of charge and does not say how long an older digest stays
pullable; if this one stops resolving, pin the current one in the script and run it again. To use another
image, set `MINIO_IMAGE`.

A sound run ends like this (expected, from the script; the release line is what the image reports):

```text
26 of 26 checks passed

control: the same adapter with its write condition removed must fail
ok    failed, as it must: create on an existing key answers conflict and leaves the bytes unchanged
…
MinIO: every check passed
```

### What it stores

Only a throwaway container and the bucket inside it, both removed when the run ends. The pulled image
stays in Docker's local store. The credentials
are random, made for this run only, passed to Docker through the environment by name (never on a
command line) and printed nowhere (they are blanked in the container log it shows on a failed start). The client's endpoint is the local port, so the script cannot
reach a real bucket.

### What it proves

It is the only check of the adapter against a real store. It confirms the conditional writes
(`If-Match`, `If-None-Match: *`) and the answer to a conditional write on a missing key, which the
in-memory client in `pnpm check` can only imitate. It does not show how AWS S3 or another store
behaves. Run it before relying on a change to the adapter or to the MinIO image.

### What a failure looks like

| Output                                                     | Exit | Meaning                                                    | What to do                                        |
| ---------------------------------------------------------- | ---- | ---------------------------------------------------------- | ------------------------------------------------- |
| `Docker is not running. Start it yourself…`                | 2    | `docker info` failed, or there is no `docker`              | start Docker, then run it again                   |
| `docker pull failed (try N of 3): …`                       | none | one try failed; Docker's own message follows               | nothing, unless every try fails                   |
| `The image could not be pulled after 3 tries.`             | 1    | the registry refused or could not be reached               | read Docker's messages; pin a current digest      |
| `MinIO did not become ready in 30 seconds.` and its log    | 1    | the container never answered its health check              | read the log; check the image                     |
| `FAIL  <check name>` and its message                       | 1    | the store or the adapter broke a conformance rule          | read the message; compare with the suite's README |
| `FAIL  the stale-write probe: <problem>: …`                | 1    | the store accepted a write with a stale version            | that store cannot be used for management writes   |
| `FAIL  control: '<check>' passed without the condition`    | 1    | the check does not detect a missing condition any more     | fix the check before trusting a green run         |
| `FAIL  control: there is no check named '<check>'`         | 1    | a conformance check was renamed or removed                 | update the names in the script                    |
| `FAIL  control: '<check>' did not pass, so the failures …` | 1    | the control could not write and read, so it proves nothing | read the message                                  |
| `test:s3:minio failed: <message>`                          | 1    | anything else went wrong (for example `docker run`)        | read the message; the container is still removed  |
| `MinIO: every check passed`                                | 0    | the suite and the probe passed, and the control failed     | nothing                                           |

### What has been run

As of 2026-12-25 the script has been tried only against a stand-in for `docker` and an in-memory store,
which shows its own logic: the retry, the report, and that both an adapter without its condition and a store
that ignores it turn the run red. The pinned digest was resolved from the registry and its MinIO release read
from the image's package list, without running the image.
