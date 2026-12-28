---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

An emptied or wrong store is logged (`STORE_EMPTY`), and a running server keeps serving its last copy; `startup: 'serve-defaults'`
serves what it can read; new log codes `STORE_EMPTY`, `INSTANCE_REMOVED` and `INSTANCE_NOT_FOUND`; a read that never
answers no longer holds back the others; an S3 body cut short is a failed read.

Stored documents have a tighter limit: at most 500,000 payload values across locales, counting every object member and
array element of each variation's payload, at any depth, times that variation's locale overlays that have keys.
