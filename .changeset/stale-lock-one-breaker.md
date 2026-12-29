---
'openchameleon': patch
---

With the file adapter, only one writer breaks the lock that a crashed writer left, so two that arrive together can no
longer both write.
