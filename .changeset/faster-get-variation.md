---
'openchameleon': patch
---

`getVariation` is faster, with the same assignments, payloads and exposure events: about 3.5 times for a live experiment with ASCII ids over many instances (more on one instance or with short ids), and about 1.5 times with a requested locale such as `es-MX` or an id that is not ASCII. Other calls take about as long as before. The frozen result object is now shared per arm and language until that instance's document changes; a forced view still makes a new one.
