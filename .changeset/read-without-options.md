---
'openchameleon': patch
'@openchameleon/s3': patch
---

The file adapter's `read` and the S3 adapter's `read` answer `failed` when a JavaScript caller passes no options, not by rejecting with a `TypeError`.
