---
'@openchameleon/cli': minor
---

First release of the OpenChameleon command line, for Node.js 22 or later. The `openchameleon` command works on the experiments in your S3 bucket from a terminal, a script or a CI job:

- `init` checks that the store is reachable and honours conditional writes.
- `list`, `show` and `validate` read, and write nothing.
- `create`, `update`, `activate`, `deactivate`, `archive`, `unarchive`, `delete` and `swap` change experiments, each as one safe write.
- `import` moves an `aws-chameleon` bucket over: it reads the old bucket without ever changing it, converts and validates the experiments, and reports what it would create. It writes to your new store only with `--apply`.

Configuration comes from `openchameleon.config.json` or flags, and never holds credentials. See the [package README](https://github.com/openchameleon/openchameleon/blob/main/packages/cli/README.md), the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md) and the [migration guide](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md).
