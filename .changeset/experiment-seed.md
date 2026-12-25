---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking. Assignment changes for every experiment (algorithm 2: a random 32-bit seed per experiment replaces the salt and
goes into the hash itself). Documents written by 0.2.0 are refused (the document format is 2). `continueFrom` takes no
splits: it copies the earlier experiment's seed and stored split.
