---
'@openchameleon/s3': minor
---

Add the Amazon S3 storage adapter, `s3({ bucket, prefix?, client?, region?, expectedBucketOwner? })`: every write sends a condition (`If-Match` on a known version, `If-None-Match: *` for a new document), so two people changing the same instance cannot silently overwrite each other; reads are bounded by a size limit; listings are paged; and a store that ignores the condition is caught by `init`'s stale-write probe.
