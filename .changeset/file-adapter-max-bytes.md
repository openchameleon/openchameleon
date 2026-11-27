---
'openchameleon': patch
'@openchameleon/s3': patch
'@openchameleon/cli': patch
---

The file adapter's `read` and `list`, and the S3 adapter's `read`, answer `failed` for a `maxBytes` that is not a positive whole number (`NaN`, zero, a negative, a fraction), so a bad bound can neither read every file as zero bytes nor leave a body unbounded. `read` also refuses `Infinity`; `list` accepts no limit or `Infinity`. The storage README lists the file adapter's known limits and says that an adapter that wraps another must pass `list`'s options through whole, and the CLI's internal pinned store does.
