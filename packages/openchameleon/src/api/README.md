# api

The public facade of the `openchameleon` package: `OpenChameleon.create(options)`, which starts the
runtime with the real clock and the real random source and resolves to a `Chameleon`
(`getInstance`, `manage`, `getAllInstances`, `getActiveInstances`, `status`, `refreshInstance`, `releaseInstance`,
`waitUntilReady`, `on`, `off`, `close`), and `createInBackground(options)`, which returns the same object at once and loads
behind it. Each instance has `getVariation` and the management calls. It also holds the static `OpenChameleon.manage(name,
{ storage })`, the management handle for code that serves nothing. Everything it does is in
[`../runtime`](../runtime/README.md); this folder holds only the entry point so the runtime stays
testable with a fake clock.

Status: built; living.

```
 OpenChameleon.create(options)             ──► Runtime.start(options)               (real clock, Math.random)
 OpenChameleon.createInBackground(options) ──► Runtime.startInBackground(options)   (the same)
 OpenChameleon.manage(name, options)  ──► openManagement(name, options)    (reads <name>.json once;
                                                                            no listing, no timer, no warning)
```

## Table of contents

- [What it does](#what-it-does)
- [Worked example](#worked-example)

## What it does

- Importing the package does nothing; `create` and `createInBackground` do the work.
- `create` rejects with `StartupError` when the store cannot be reached or read, or a stored document
  is invalid; the codes and their causes are in the runtime README. `createInBackground` throws only for
  invalid options and serves the default of whatever is not loaded yet.
- The public types (`CreateOptions`, `Chameleon`, `Instance`, `InstanceOptions`, `Logger`, the events'
  payload types and the log codes) are defined in `runtime/types.ts` and exported from the package
  entry.
- `getVariation(id, { locale, force })` is on every instance; how it works is in the runtime README.
- `peekVariation(id, { locale, force })` is beside it: the same answer, with the exposure held back until the caller
  records it.
- `onExposure` is called when a user is put in a variation and shown it, so the team can send it to
  its analytics; the event and its rules are in the runtime README (Exposure).
- The management calls (`createExperiment`, `updateExperiment`, `activateExperiment`,
  `deactivateExperiment`, `swapExperiment`, `archiveExperiment`, `unarchiveExperiment`,
  `deleteExperiment`, `getActiveExperiment`, `getAllExperiments`, `getAllArchivedExperiments`, `readExperiments`) are on
  every instance, on `chameleon.manage(name)` and on the handle the static `manage` resolves to. The two
  `manage` calls take an optional `default` and `validate`, which check the payloads written. Each
  change reads the document from the store and writes it back with compare-and-set; how, and every
  error, is in the runtime README (Management).
- `OpenChameleon.manage` rejects with `StartupError` (`STORE_UNREACHABLE`, `STORE_ACCESS_DENIED`,
  `UNKNOWN_FORMAT_VERSION`, `INVALID_DOCUMENT`) when that one document cannot be read, and with
  `INVALID_NAME` for a bad name. It is for the CLI, admin scripts and CI jobs; an app that serves and
  manages in one process uses `chameleon.manage(name)` or an instance.

## Worked example

```ts
import { OpenChameleon, file } from 'openchameleon'

const chameleon = await OpenChameleon.create({ storage: file({ dir: './experiments' }) })
const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })
const v = paywall.getVariation(user.id, { locale: 'es-MX' })
v.data.layout // typed from the default; deep-frozen
v.variation // 'slideshow', or null when the user is in no experiment
await chameleon.close() // scripts and tests exit cleanly

// A script with no default and no server: one document read, no timer, no warning.
const admin = await OpenChameleon.manage('paywall', { storage: file({ dir: './experiments' }) })
await admin.activateExperiment({ name: 'paywall-2026' }, { operator: 'sk' }) // resolves to the new state
```
