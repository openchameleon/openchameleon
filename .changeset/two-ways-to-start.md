---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking: the `startup` option and the `onStart`, `onRefresh` and `onError` hooks are gone, and the log code
`HOOK_FAILED` is now `LISTENER_FAILED`. Use `await OpenChameleon.create()` to start loaded, or
`OpenChameleon.createInBackground()` to start at once on your defaults, with `chameleon.waitUntilReady()` and
`chameleon.on('ready' | 'change' | 'refresh' | 'error', listener)`. New log code `NOT_READY`.
Both are ready only when everything the store lists has been loaded, and `create()` also rejects for a link or a
folder named like a document.
