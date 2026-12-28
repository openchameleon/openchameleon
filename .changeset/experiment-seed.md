---
'openchameleon': minor
'@openchameleon/s3': minor
'@openchameleon/cli': minor
---

Breaking. Upgrading from 0.2.0:

- **Every experiment assigns users differently** (assignment algorithm 2: a random 32-bit seed per experiment replaces
  the salt and goes into the hash itself). `algorithmVersion` in exposure events is now 2.
- **Documents written by 0.2.0 are refused** (the document format is 2), so `create()` rejects at startup (with
  `startup: 'serve-defaults'` it starts and those instances serve their defaults) until each one is moved out of
  the store's folder. Before upgrading, finish running
  experiments and save each instance's document with the 0.2.0 CLI (`openchameleon show <instance> --json`, which
  includes the payloads) or a copy of the file, keep it, and move the document out: servers still on 0.2.0 then serve
  their defaults.
- **Then upgrade everything that reads or writes the store together.**
- **Create the experiments again under new names.** The same instance, experiment, arm and id give the same
  `exposureKey` as before, so your analytics would drop the new exposures as repeats. `openchameleon import` helps only
  for experiments that came from `aws-chameleon`; it keeps their names, and a live one arrives live, so if it ran on
  0.2.0, create a new name with `continueFrom` the imported one and `openchameleon swap <instance> <imported> <new>`.
  Do the import, the create and the swap before the 0.3.0 servers start, with the 0.3.0 command line and into a
  fresh prefix that only the 0.3.0 servers will read: exposures of the imported name carry the
  0.2.0 keys, and your analytics would drop them.
- **`continueFrom` takes no splits**: it copies the earlier experiment's seed and stored split, so pass `undefined`
  for `splits`. It cannot reach an experiment in a 0.2.0 document.
- `updateExperiment` accepts a result's `splits` handed back exactly, as unchanged.
