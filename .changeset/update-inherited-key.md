---
'@openchameleon/cli': patch
---

`openchameleon update` no longer writes a change and then ends with an unexpected error, when a long payload loses a key named like a built-in method (`toString`).
