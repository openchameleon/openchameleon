---
'openchameleon': patch
---

The file adapter works while another process reads the document on Windows: Windows refuses to replace a file that is open, so the write is tried again for up to half a second instead of failing with an access error.
