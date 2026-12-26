---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking. `openchameleon import` keeps every user in their arm: a live experiment arrives live with the old seed and
exact bucket counts, nothing is written while any live one cannot be carried, a second run succeeds, and `--skip` and
`--check-ids` are new. The import now proves every live experiment on every run, takes translations from what users were served, stops on an incomplete copy or unreadable archive, and adds `--custom-validate`. A locale tag with `_` is read as `-`.
