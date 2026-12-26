---
'openchameleon': minor
'@openchameleon/cli': minor
---

Add `chameleon.status()` (`ready`, `lastGoodRefreshAt` and each held instance's `configVersion`, from memory;
`ready` turns true, and stays true, once the store has answered and a document it listed was loaded, or it listed none),
`openchameleon explain <instance> <id>`, the split, time and operator of each live experiment in `openchameleon list`,
and `OPENCHAMELEON_OPERATOR` as the operator when `--operator` is not given. For scripts: a write that records a
history and names nobody now writes one line on standard error; `import` and `delete` write none.
