---
'@openchameleon/s3': patch
'openchameleon': patch
'@openchameleon/cli': patch
---

The S3 adapter's `write` answers `tooLarge` when the store refuses the body for its size (`EntityTooLarge` or an HTTP 413). When the store refuses a management write for its size, the `DOCUMENT_TOO_LARGE` message says the store's own limit is lower than `maxDocumentBytes`, since a higher `maxDocumentBytes` cannot help. For the CLI, a write the store refuses for its size exits 1 (refused, `DOCUMENT_TOO_LARGE`), not 4 (store unusable).
