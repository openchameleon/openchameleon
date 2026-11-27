---
'openchameleon': patch
---

The file adapter does not let two writers in when they find the same stale lock left by a crashed writer. Breaking a stale lock moves it aside and checks that it is the very file judged stale, so a second writer cannot remove the fresh lock the first one just made; a lock that is not the stale one is put back (by a new lock at the path where the filesystem has no hard links) and that write answers `conflict`. A copy of a lock left by a breaker that died is removed by the next write once it is 10 seconds old.
