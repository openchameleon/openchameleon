---
'@openchameleon/cli': minor
---

Add `--default <file.json>` to `openchameleon validate`, `create`, `update` and `explain`, to check payloads against the
value your code passes as `default`, as a server does. Without it, `create` and `update` with a file say on standard
error that the payload was not checked.
