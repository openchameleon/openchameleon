---
'openchameleon': minor
---

`create()` takes a new option, `startup: 'serve-defaults'`, so an outage of the store while an app boots does not stop it. When the first read fails with `STORE_UNREACHABLE` or `STORE_ACCESS_DENIED`, `create()` resolves, every `getVariation` answers the default you gave `getInstance` with no exposure recorded, and the refresh keeps retrying on its schedule. The first pass that reads every document switches to the stored experiments and calls `onStart`. `REFRESH_FAILED`, `CONFIG_STALE` and `CONFIG_RECOVERED` tell the team as they do for any failing refresh. An invalid or newer document and invalid options still reject. The first read is bounded at 5 seconds under this option, so a hung store resolves `create()` within 5 s; the default, `'fail-fast'`, keeps the full deadline.
