---
'@openchameleon/s3': minor
---

Add `s3Reader()`, read-only access to every object under a prefix whatever its key, for a tool that has to look at a bucket the adapter does not own (the adapter only touches `<name>.json` keys at its root, so it cannot list or read the one-folder-per-instance layout of the earlier `aws-chameleon` library). It takes the adapter's options, offers `list()` and `read(key, maxBytes)` with typed results and the adapter's failure kinds, and sends only `ListObjectsV2` and `GetObject`, so it cannot change the bucket.
