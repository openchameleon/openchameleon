---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking. `openchameleon import` keeps every user in their arm: a live experiment arrives live with the old seed and
exact bucket counts, proven on every run, and nothing is written while any live one cannot be carried. Running it again
is safe and changes nothing already in the store. A dry run and `--apply` share one exit rule, the report ends with what
to do, and `--check-ids`, `--skip` and `--custom-validate` are new. A `--skip` or `--custom-validate` that names nothing in
the old store is a usage error, and the summary names every live experiment left out. A locale tag with `_` is read as `-`.
