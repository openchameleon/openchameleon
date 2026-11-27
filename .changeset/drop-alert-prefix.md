---
'openchameleon': minor
---

The alert events carry no `prefix` field. The `REFRESH_FAILED`, `CONFIG_STALE` and `CONFIG_RECOVERED` log lines and the `onError` payload leave it out, because a storage adapter keeps its root to itself; code that reads `prefix` from them gets `undefined`.
