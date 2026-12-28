---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking. `openchameleon import` keeps every user in their arm: a live experiment arrives live with the old seed and
exact bucket counts, proven on every run, and nothing is written while any live one cannot be carried. Running it again
is safe and changes nothing already in the store. A dry run and `--apply` share one exit rule, the report ends with what
to do, and `--check-ids`, `--skip` and `--custom-validate` are new. A `--skip` or `--custom-validate` that names nothing in
the old store is a usage error, as is a `--skip` that could mean two experiments. A `--skip` is offered only for what it
leaves out, and a line that takes a live experiment with it names it. A name that is a valid key already keeps it, and
the summary names every live experiment left out and every renamed instance that had one. With `--from-dir`, unlisted
experiment folders and symbolic links are warnings. A locale tag with `_` is read as `-`. Old data past a limit (nesting depth, an experiment whose translations would
multiply past what a document holds, a locale tag over 35 characters) is refused by name or not carried.
