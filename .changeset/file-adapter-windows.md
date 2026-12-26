---
'openchameleon': patch
---

The file adapter works on Windows with several processes on one folder. Windows refuses for a moment to replace a file that is open or to create one that is being deleted, so each such call is made again for up to half a second instead of failing.
