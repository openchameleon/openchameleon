---
'openchameleon': patch
---

`getVariation` is several times faster, with the same assignments, payloads and exposure events. Calls that serve one arm in one language now return the same frozen result object.
