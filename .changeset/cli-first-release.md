---
'@openchameleon/cli': minor
---

First release of the OpenChameleon command line, for Node.js 22 or later. The `openchameleon` command works on the experiments in your S3 or S3-compatible store from a terminal, a script or a CI job:

- `init` checks that the store is reachable and honours conditional writes. It writes one small probe object, `.openchameleon-init`, and touches no experiment.
- `list`, `show` and `validate` read, and write nothing. `show <instance>` prints every experiment; `--state <live|draft|stopped|archived>` and `--search <text>` (name or label, any case) filter them, and `show <instance> <experiment>` prints one. With `--json`, a name or a filter prints the stored document with its `experiments` list narrowed to the matches.
- `create`, `update`, `activate`, `deactivate`, `archive`, `unarchive`, `delete` and `swap` change experiments, each as one safe write.
- `import` moves an `aws-chameleon` bucket over: it reads the old bucket without ever changing it, converts and validates the experiments, and reports what it would create. It writes to your new store only with `--apply`; `--map` saves a local map of old names to new.

Configuration comes from `openchameleon.config.json` or flags, and never holds credentials. See the [package README](https://github.com/openchameleon/openchameleon/blob/main/packages/cli/README.md), the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md) and the [migration guide](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md).
