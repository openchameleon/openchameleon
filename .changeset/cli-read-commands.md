---
'@openchameleon/cli': minor
'@openchameleon/s3': minor
---

Add the `openchameleon` command with its read-only commands (`validate`, `show` and `list`), an `openchameleon.config.json` file with named environments, `--json` output that escapes terminal-control and bidirectional characters, and exit codes. An endpoint with a user name or password is refused. `s3()` also takes an `endpoint` for R2, MinIO and local stores, gives the client it builds a connection timeout (3 seconds) and a request timeout (10 seconds), and answers `failed` to a listing that is not an S3 listing.
