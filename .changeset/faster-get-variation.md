---
'openchameleon': patch
---

`getVariation` is faster, with the same assignments, payloads and exposure events: about 3.5 times for a live experiment with ASCII ids (4 to 5 times on one instance or with short ids), about 1.8 times with a requested locale, and about the same for other ids and calls. The frozen result object is now shared per arm and language until the next refresh; a forced view still makes a new one.
