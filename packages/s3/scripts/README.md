# packages/s3/scripts

Status: implemented; not yet run against MinIO.

The scripts someone runs for the S3 adapter. One lives here: `minio-conformance.mjs`, which runs the
adapter conformance suite and the stale-write probe against a real S3-compatible store, a throwaway
MinIO in Docker. It is not part of `pnpm check`, because it needs Docker.

## Table of contents

- [minio-conformance.mjs](#minio-conformancemjs)

## minio-conformance.mjs

```text
Figure — one run

  pnpm test:s3:minio (repository root)
     │  builds every package first
     ▼
  docker info ── fails ──► "Docker is not running…"   exit 2   (Docker is never started for you)
     │ ok
     ▼
  docker run --rm  minio/minio  on 127.0.0.1:<random port>, random throwaway credentials
     │
     ▼
  wait for /minio/health/live (up to 30 s) ── not ready ──► "MinIO did not become ready…"   exit 1
     │
     ▼
  create the bucket openchameleon-test
     │
     ├─► every conformance check, each on its own adapter prefix (run-1/, run-2/, …)   ok / FAIL per check
     └─► the stale-write probe, on an adapter with prefix probe/                                     ok / FAIL
     │
     ▼
  always: docker rm -f the container (also on Ctrl-C and SIGTERM)
```

Run it from the repository root, with Docker already running:

```text
pnpm test:s3:minio
```

To use another image than `minio/minio`, set `MINIO_IMAGE`, for example to a pinned release tag.

### What it stores

Only a throwaway container and the bucket inside it, both removed when the run ends. The credentials
are random, made for this run only, passed to Docker through the environment by name (never on a
command line) and printed nowhere. The client's endpoint is the local port, so the script cannot
reach a real bucket.

### What it proves

It is the only check of the adapter against a real store. It confirms the conditional writes
(`If-Match`, `If-None-Match: *`) and the answer to a conditional write on a missing key, which the
in-memory client in `pnpm check` can only imitate. Run it before relying on a change to the adapter or to the MinIO image, and pin the
image tag that passed.

### What a failure looks like

| Output                                      | Exit | Meaning                                             | What to do                                        |
| ------------------------------------------- | ---- | --------------------------------------------------- | ------------------------------------------------- |
| `Docker is not running. Start it yourself…` | 2    | `docker info` failed                                | start Docker, then run it again                   |
| `MinIO did not become ready in 30 seconds.` | 1    | the container never answered its health check       | check the image and that the port is not blocked  |
| `FAIL  <check name>` and its message        | 1    | the store or the adapter broke a conformance rule   | read the message; compare with the suite's README |
| `FAIL  the stale-write probe: <problem>: …` | 1    | the store accepted a write with a stale version     | that store cannot be used for management writes   |
| `test:s3:minio failed: <message>`           | 1    | anything else went wrong (for example `docker run`) | read the message; the container is still removed  |
| `MinIO: every check passed`                 | 0    | the suite and the probe passed against MinIO        | nothing                                           |
