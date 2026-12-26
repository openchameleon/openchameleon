---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

An emptied or wrong store is logged (`STORE_EMPTY`) and the last copy keeps serving; `startup: 'serve-defaults'`
serves what it can read; new log codes `STORE_EMPTY`, `INSTANCE_REMOVED` and `INSTANCE_NOT_FOUND`; a document whose
locales would multiply its payload past a limit is refused; an S3 body cut short is a failed read.
