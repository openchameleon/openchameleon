---
'openchameleon': minor
---

The first release of the library. It assigns each user to a variation deterministically, from the user's id, a salt per experiment and a split table, the same on every server. `OpenChameleon.create` loads the experiment files from your storage into memory and re-reads them on a timer, and `getInstance(...).getVariation(id)` answers synchronously from memory, with locale overlays and a QA `force`. Each assignment records one exposure through `onExposure`, called when a user is put in a variation and shown it, with a key that lets your pipeline drop repeats. The management calls create, change, activate, swap, archive and delete experiments with compare-and-set writes, and `OpenChameleon.manage` serves scripts and CI. `file()` stores documents in a folder, `openchameleon/adapter-kit` is for writing a storage adapter, and `openchameleon/testing` is the conformance suite every adapter must pass.
