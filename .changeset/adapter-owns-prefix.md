---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

A storage adapter owns its prefix. The library gives an adapter keys relative to its root (`paywall.json`, and `list('')`), and `s3({ bucket, prefix })` stores and lists under its prefix itself, so `OpenChameleon.create` and `OpenChameleon.manage` work over a prefixed S3 adapter.
`openchameleon/adapter-kit` and `openchameleon/testing` follow from that: `instanceKey(name)`, `instanceNameFromKey(key)`, `probeKey()` and `probeStaleWrite(adapter)` take no prefix, and the conformance factory returns `{ adapter, cleanup? }`.
A custom adapter that prepends nothing works as it is; one that expects the library to pass its prefix must prepend it itself.
