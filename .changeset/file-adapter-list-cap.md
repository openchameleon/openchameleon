---
'openchameleon': patch
---

The file adapter does not read a file larger than `maxDocumentBytes` when it lists the folder: a stray oversized document is refused with its own error — at a refresh only that instance is refused and the rest keep serving; at startup `create()` rejects with `INVALID_DOCUMENT` naming it — so it costs no memory on every refresh and cannot fail every listing and startup with `STORE_UNREACHABLE` once it passes 2 GiB. A storage adapter's `list` takes an optional `{ maxBytes }` for this.

The file adapter reports anything named like a document that is not a regular file (a link, a folder, a device) rather than silently ignoring it: its listing result has an optional `skipped` list of keys, and the runtime logs each as `DOCUMENT_REFUSED` with the check `not-a-regular-file`, at its `error` level, at most once per instance per minute, treating the name as absent while serving every other instance.
