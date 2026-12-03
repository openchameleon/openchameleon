# openchameleon

## 0.1.0

### Minor Changes

- d73cd6f: First release of OpenChameleon, an open-source, server-side A/B/n experimentation library for Node.js 22 or later. Experiment configuration lives in storage you own, every server keeps it in memory, and `getVariation(id)` answers synchronously on the request path with no network call.
  
  - **Deterministic assignment.** A user's id, a salt per experiment and a split table decide the variation, the same on every server. The method is specified, with test vectors, in the [assignment guide](https://github.com/openchameleon/openchameleon/blob/main/guide/assignment.md).
  - **Name the part under test, not the experiment.** `OpenChameleon.create` loads the experiment files and re-reads them on a timer. Your code calls `getInstance('paywall', { default })` and gets a typed, frozen payload, so experiments change without a deploy. Locale overlays and a QA `force` are supported.
  - **Exposures with a key to drop repeats.** `onExposure` is called when a user is put in a variation and shown it, and every repeat of the same exposure carries the same key, so your pipeline can drop duplicates.
  - **Manage experiments from code.** Create, update, activate, deactivate, swap, archive and delete experiments with compare-and-set writes, so two people changing one instance cannot overwrite each other. `OpenChameleon.manage` serves scripts and CI.
  - **Pluggable storage.** `file()` keeps documents in a folder, `openchameleon/adapter-kit` is for writing a storage adapter, and `openchameleon/testing` is the conformance suite every adapter must pass. For Amazon S3 use `@openchameleon/s3`.
  - **Startup choices and hooks.** Fail fast or serve defaults when the store is down at startup, and hook into start, refresh and error events.
  
  It is not a drop-in upgrade from `aws-chameleon`: the API, storage layout and hashing are new. See the [README](https://github.com/openchameleon/openchameleon/blob/main/README.md), the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md) and the [migration guide](https://github.com/openchameleon/openchameleon/blob/main/guide/migrating-from-aws-chameleon.md). The public surface may still change in a minor release before 1.0.
