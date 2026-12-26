---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking. `openchameleon import` keeps every user in their arm: a live experiment arrives live with the old seed and
exact bucket counts, nothing is written while any live one cannot be carried, a second run succeeds, and `--skip` and
`--check-ids` are new. The import now proves every live experiment on every run, takes translations from what users were served, stops on an incomplete copy or unreadable archive, and adds `--custom-validate`. A locale tag with `_` is read as `-`. A rerun changes nothing and blocks where the new store has a live experiment the old one no longer
serves; a dry run and `--apply` share one exit rule; `--skip` also takes `<instance>/<name-id>`; the report ends with a
summary of what to do.
