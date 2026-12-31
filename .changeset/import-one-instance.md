---
'@openchameleon/cli': minor
---

`openchameleon import --only <old instance>` moves some instances of an `aws-chameleon` store and leaves the others for later; `--map` then adds to the map that is there. The JSON map gains `source` and `target` fields.
