# Migrating from `aws-chameleon` to OpenChameleon

> **Purpose:** move a production application from `aws-chameleon` to OpenChameleon: the install, every
> call site, the data your own code keeps about experiments, the experiments themselves and the one day
> on which you switch.
> **Scope:** an engineer who runs `aws-chameleon` 2.0.4 (the last release) today. The library reads no
> `aws-chameleon` bucket and keeps no compatibility shim; the command line's one-time `import` reads an old
> bucket, read only, and converts its experiments. So moving is a plan to follow, carried out in one
> release, or [one instance at a time](#moving-one-instance-at-a-time). How to use OpenChameleon once you are on it is the [usage guide](usage.md); the call-by-call
> record is each package's README: [`openchameleon`](../packages/openchameleon/README.md),
> [`@openchameleon/s3`](../packages/s3/README.md) and [`@openchameleon/cli`](../packages/cli/README.md).
> **Status:** release 0.4.0: `openchameleon`, `@openchameleon/s3` and `@openchameleon/cli` are on npm. **The
> one-day move needs 0.3.0 or later:** the 0.2.0 import does not bring a live experiment over live. Check `npx @openchameleon/cli --version` before you
> plan the day.
> **How to read the claims:** "verified in code" means read in the source of `openchameleon`,
> `@openchameleon/s3` or `@openchameleon/cli` on `main`; where it says "run", it was also executed
> against the built packages with the file adapter. What `aws-chameleon` does is read in the source of
> its published 2.0.4 package, and was executed only in the rehearsal under [What was run](#what-was-run). A figure is labelled measured, derived (arithmetic
> on a formula in the code) or expected. Every `ts` block here is compiled against this repository by
> `pnpm check:examples`; `js`, shell, SQL and JSON blocks are illustrative and are not checked.

## Table of contents

- [The one-day move](#the-one-day-move): [before](#before-the-day), [the day](#the-day),
  [rolling back](#rolling-back), [an emergency stop](#stopping-an-experiment-during-the-freeze), [old names](#keep-the-old-names-in-events-and-comparisons),
  [what can go wrong](#what-can-go-wrong)
- [Moving one instance at a time](#moving-one-instance-at-a-time): [the one place that knows](#one-place-that-knows),
  [freezing](#freeze-one-instance), [the steps](#the-steps-for-one-instance), [going back](#going-back-for-one-instance),
  [when the old library can go](#when-the-old-library-can-go)
- [What changes at a glance](#what-changes-at-a-glance)
- [1. Install and setup](#1-install-and-setup)
- [2. Handles created at module load in CommonJS](#2-handles-created-at-module-load-in-commonjs)
- [3. Management code that called the instance getter without a template](#3-management-code-that-called-the-instance-getter-without-a-template)
- [4. Results](#4-results)
- [5. Ids stored outside the library](#5-ids-stored-outside-the-library)
- [6. Defaults computed per request](#6-defaults-computed-per-request)
- [7. Writes and errors](#7-writes-and-errors)
- [8. Admin APIs built on the old experiment shape](#8-admin-apis-built-on-the-old-experiment-shape)
- [9. Translations](#9-translations)
- [10. Tests](#10-tests)
- [11. Exposure](#11-exposure)
- [12. Keeping users in their arm](#12-keeping-users-in-their-arm)
- [13. Operations](#13-operations)
- [14. Runbooks and scripts](#14-runbooks-and-scripts)
- [15. Moving the experiments](#15-moving-the-experiments)
- [Every old call, and where it went](#every-old-call-and-where-it-went)
- [What is gone](#what-is-gone)
- [What was run](#what-was-run)

## The one-day move

```text
 which way? (expected)

 few instances, and everyone can stop editing for a day ──► the one-day move            (this section)
 many instances, or a small first step                  ──► one instance at a time      (0.4.0 or later)
```

[Moving one instance at a time](#moving-one-instance-at-a-time) says when to choose it and lists its steps.

One release swaps the libraries. Every server moves with that release: no instance is moved on its own,
and no code asks both libraries. Users keep their arms because the import copies each live experiment's seed
and split ([section 12](#12-keeping-users-in-their-arm)).

```text
 expected (the plan; see "What was run")

 before   port the code on a branch, not deployed ─► find numeric ids ─► write defaults.json
          ─► rehearse the import into a throwaway prefix

 the day  1 freeze experiment edits
          2 import into a FRESH prefix (the old bucket is only read; exit 0)
          3 check real ids: arm, payload, locale
          4 deploy the release WITHOUT aws-chameleon
          5 watch
          6 soak, still frozen
          7 unfreeze  ◄── point of no return

 rollback (steps 1 to 6): redeploy the previous release. The old bucket is as it was, users keep their arms.
```

### Before the day

1. **Wire the new store.** A bucket, a read-only server role and a management role
   ([section 1](#1-install-and-setup), [section 13](#13-operations)), and `openchameleon.config.json` for the command
   ([configuration](../packages/cli/README.md#configuration)). **Choose the day's prefix now**, such as `live-2026-01-15/`: give both roles that prefix and a spare
   one for a second attempt, and the management role the rehearsal's too, and write the day's prefix in the config file; `--prefix` overrides it for the rehearsal. Keep the old bucket, its
   permissions and the `CHAMELEON_*` variables until after step 7: the previous release needs them. **If production runs a Node.js
   older than 22, upgrade it first, in a release of its own,** so that the day changes one thing. List everything else that
   reads or writes the old bucket (workers, scheduled jobs, admin tools, other repositories): what is left behind stops seeing edits after step 7.
2. **Port the code** on a branch and do not deploy it: install and startup
   ([sections 1](#1-install-and-setup) and [2](#2-handles-created-at-module-load-in-commonjs)), each instance's
   default ([sections 1](#1-install-and-setup) and [6](#6-defaults-computed-per-request)), result fields
   ([section 4](#4-results)), exposure ([section 11](#11-exposure)), stored names
   ([section 5](#5-ids-stored-outside-the-library)), management code
   ([sections 3](#3-management-code-that-called-the-instance-getter-without-a-template), [7](#7-writes-and-errors),
   [8](#8-admin-apis-built-on-the-old-experiment-shape), [9](#9-translations) and
   [14](#14-runbooks-and-scripts)) and tests ([section 10](#10-tests)). Include the
   [name mapping](#keep-the-old-names-in-events-and-comparisons).
3. **Find numeric ids.** The old library gave every number the same arm; the new one hashes its digits, so those
   users are spread over the arms and no import can prevent it. **If a live experiment is fed numbers, end it in the old library before
   the freeze and start a new one after step 7:** it never split those users, and moving it would mix two assignments. List the call
   sites, follow each wrapper back to its callers, and check the type of the first argument:

   ```sh
   grep -rn "getVariation(" --include='*.js' --include='*.ts' --exclude-dir=node_modules .
   ```

   Look for an integer database key, `Number(...)`, `parseInt(...)`, a unary `+`, and a number read from a JSON
   body. If you cannot tell from the code, log `typeof id` in the running release for a day. Look too for ids that are
   objects or longer than 256 bytes: those users now get the default.

4. **Write `defaults.json`**: for each old instance name, the value your code served when `getVariation`
   returned `null` ([section 1](#1-install-and-setup)).
5. **Save what the old library answers**, for real ids in the locales your app really sends. Deploy this logging to the
   running release some days before, one file per instance, or take the arms your analytics recorded and leave `data` out. Pass no
   `locale` key when there is none: `{ locale: undefined }` makes the old library answer `null`. Keep the
   template and options as they are: the old library saves its index when it starts, and options change the stored seed.

   ```js
   // in the old release, where `paywall` is your old handle and it has finished loading
   const r = paywall.getVariation(id, locale ? { locale } : {})
   const answer = {
     id,
     locale,
     variation_name: r ? r.variation_name : null,
     data: r ? r.data : fallback, // what your code served instead; leave data out if that is computed per request
   }
   fs.appendFileSync('old-answers-paywall.jsonl', `${JSON.stringify(answer)}\n`)
   ```

   **If you may not store real ids,** or your containers have no disk to keep, use made-up ones: ask the old library, in the old release's
   environment, for a few thousand random texts of the same form, and save those answers. The arm depends only on the text, so this proves the same
   thing, and `--check-ids` takes the same made-up ids. Then check separately, as counts only, which types of id and which locales
   really arrive.

6. **Rehearse** steps 2 and 3 with a throwaway prefix, such as `rehearsal-2026-01-08/`, and its own map name,
   `--map rehearsal`: the map file never overwrites, and the release must not ship the rehearsal's (for step 3 of the rehearsal,
   point the mapping module at `rehearsal.json` and your code at the rehearsal prefix). Fix what it reports.
   **Change the names your code asks for after the rehearsal's import, before its step 3:** an instance whose old
   name is not a valid key arrives under a new one, and `getInstance` with the old name throws `INVALID_NAME`, so a call you
   miss fails when that code runs. (A valid old name that still changed, because another took it, serves only the default.)
   The map file lists every renamed instance; the `SUMMARY` lists those that had a live experiment, under
   `renamed instances with a live experiment`.

### The day

**1. Freeze experiment edits**, in the old library and in the new store, until step 7. No new experiment, no
activate or deactivate, no payload or split change.

**2. Import into a fresh prefix.** Use a prefix that has never been written, the one you gave the roles. **Never reuse the rehearsal's**, or the prefix of an attempt you gave up: the import changes nothing that
is already there, so leftovers make the real run stop or report `exists` once the old store has moved on. Keep it
in a new bucket, not the old one. The release you deploy in step 4 reads this same prefix (the examples in this guide write `prod/`).

```sh
npx openchameleon list --env production --prefix live-2026-01-15/
npx openchameleon init --env production --prefix live-2026-01-15/
npx openchameleon import --from-bucket old-experiments --env production --prefix live-2026-01-15/ \
  --defaults defaults.json --check-ids ids.txt
npx openchameleon import --from-bucket old-experiments --env production --prefix live-2026-01-15/ \
  --defaults defaults.json --check-ids ids.txt --map migration --apply
```

The first command must show no instance. `ids.txt` is real ids, one per line. The first `import` is a dry run. Run the second only when the first exits 0,
and go on only when the second exits 0 too. Read the `SUMMARY` at its end and do what each `do:` line says, adding
the flags it gives (`--custom-validate`, `--skip`) to every later run. A run that got as far as its report has
written the map even when it failed, and the map never overwrites, so give a rerun a new `--map` name. The old library has no prefix of its own: it
writes `<instance>/index.json` at the root of its bucket. Add `--from-prefix` only if you read a copy that sits under
one.

**Wait for these lines** in the dry run and again after `--apply` (with `N` the number of live experiments you expect):

```text
proof: N live in the old store, N proven, 0 left out with --skip, 0 not proven
check: passed, 0 assignments and 0 payloads differ
live experiments: N in the old store, N proven, 0 blocked, 0 left out with --skip
exit: 0
```

`--apply` also says `written:` where the dry run says `to be written:`. A live experiment you left out with `--skip`
was not compared: the `check:` line says how many instead of `passed`, and the other two count it as left out, not as
proven. Compare the renamed instances, from the map file, with the names your branch asks for.

**`--skip` on a live experiment gives its users the default**, unless the new store has its own live experiment there,
which keeps serving. The report may suggest a `--skip`, and says on the same line when the flag also takes a live
experiment with it. Before you paste it, check the name against the old library's own list, below, and be sure the
experiment is one you can lose.

Then compare what arrived with what the old library has. **Exit 0 alone does not show an instance the old store no
longer lists**, for example one whose files were removed while running servers still hold it in memory.

```sh
aws s3 cp s3://old-experiments/index.json -
aws s3 cp s3://old-experiments/paywall/index.json -
npx openchameleon list --env production --prefix live-2026-01-15/
```

The first file is the old root list (`activeInstances`), the second names an instance's live experiment (`activeExperiment`), and `list` shows what the
new store holds. Compare both ways, using the new names in the map. Every instance whose own `index.json` names an `activeExperiment` is live in the new list with
that experiment, and nothing else is live there. Check every name in `activeInstances` and every name your code passes to the old `getInstance`: the
root list can miss a live one. An instance that never had an experiment is not listed.

**Run the first `import` again just before step 4, and again before step 7.** It writes nothing. It must exit 0 **and say
`to be written: 0 experiments in 0 instances`** under `SUMMARY`. Something to write at exit 0 is an experiment added to the old store since, perhaps
a live one, whose users would get the default: undo it, or run the second `import` again with a new `--map` name and ship that map. No server logs such an edit. Look at `list` again too: it shows an instance that somebody
added to the new store, which the import does not.

**3. Check real ids with your own code.** `--check-ids` cannot see your `validate`, and it reads the old bucket,
not your running servers. A server whose `validate` refuses a payload serves the default to everyone in that
experiment and logs `INVALID_PAYLOAD`. So run the ported code's own `getInstance`, with its real default and
`validate`, against the fresh prefix, for real ids in the locales your app really sends.

Compare with the answers you saved, one run per instance. Give your `startExperiments` a switch that passes `onExposure: () => {}` and use
it here, so the check is not counted as traffic. Save the script below as `.mts`: Node 22.18 or later runs it as it is, in a CommonJS application too.

```ts
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { Instance } from 'openchameleon'

// Your ported code (section 2) and the mapping module below.
declare function startExperiments(options: { recordExposures: boolean }): Promise<void>
declare function stopExperiments(): Promise<void>
declare function paywallInstance(): Instance<{ layout: string; trialDays: number }>
declare function oldNames(
  instance: string,
  experiment: string,
  variation: string,
): { variation_name: string }

interface OldAnswer {
  id: string
  locale?: string
  variation_name: string | null
  data?: unknown
}

await startExperiments({ recordExposures: false })
const paywall = paywallInstance()
const lines = readFileSync('old-answers-paywall.jsonl', 'utf8').split('\n').filter(Boolean)
let differ = 0
for (const [index, line] of lines.entries()) {
  const old = JSON.parse(line) as OldAnswer
  const v = paywall.getVariation(old.id, { locale: old.locale ?? null })
  const arm =
    v.variation === null || v.experiment === null
      ? null
      : oldNames(paywall.name, v.experiment, v.variation).variation_name
  const armDiffers = arm !== old.variation_name
  const payloadDiffers =
    old.data !== undefined && !isDeepStrictEqual(structuredClone(v.data), old.data)
  if (armDiffers || payloadDiffers) {
    differ += 1
    console.log(
      `line ${index + 1}, ${old.locale ?? 'no locale'}: the ${armDiffers ? 'arm' : 'payload'} differs`,
    )
  }
}
console.log(`${lines.length} answers, ${differ} differ`)
process.exitCode = differ === 0 && lines.length > 0 ? 0 : 1
await stopExperiments()
```

The one difference to expect is a locale, which each line names. **This is a visible change:** the old library matched a tag exactly, so
`es-MX` with only `es` stored got the base payload; the new one falls back to the `es` overlay. The import's report names the stored
tags without a region. Find the users by listing the distinct locales your app sends and looking for one that is not stored exactly but is another
spelling of a stored tag (`pt_BR` against `pt-BR`) or has its language stored (`es-MX` or `ES` against `es`). Accept it, or pass `locale: null` for
those tags until after the unfreeze.

**4. Deploy the release without `aws-chameleon`**, with the day's prefix and the day's `migration.json`, not the
rehearsal's: neither mistake logs anything. A rolling deploy runs old and new servers together for some minutes. Both give a text id the same arm, so nobody
moves; a user whose locale is affected, above, can see either payload until the deploy ends. The names in events differ, which the mapping handles.

**5. Watch.** Alert on `STORE_EMPTY` (a wrong bucket or prefix: everyone gets the default), `INSTANCE_NOT_FOUND` (a wrong or renamed instance; its level is `info`), `INVALID_PAYLOAD`,
`DOCUMENT_REFUSED`, `REFRESH_FAILED`, `CONFIG_STALE`, `INVALID_ID` and `ON_EXPOSURE_FAILED`
([the usage guide](usage.md#9-watch-it-run)). Check that exposures arrive, with the old names, and that each
arm's share looks as it did.

**6. Soak, still frozen**, long enough that a problem would have shown, such as a full weekly cycle of your
traffic.

**7. Unfreeze. This is the point of no return:** a rollback after it loses the edits made in the new store. Then
remove the `CHAMELEON_*` variables and the old permissions (`s3:CreateBucket`, and write access on serving
roles), and keep the old bucket as the record of the old experiments. From now on payloads and experiments change as usual: `continueFrom`, deactivating, archiving and deleting imported experiments work as for any other.
A new split needs a new experiment without `continueFrom`, which draws its users afresh.
Imported experiments of one instance share a seed until they end.

### Rolling back

While edits are frozen, redeploy the previous release. The import only read the old bucket (the old library itself saves its index
files there whenever a server starts, with the same experiments in them), so the previous release finds its experiments as they were, and users with text ids keep their arms. Exposures your analytics received from the new release
stay. If you wrote new names into your own data ([section 5](#5-ids-stored-outside-the-library)), the old release
needs the old ones again.

Nothing carries a change from the new store back to the old bucket. If someone changed the new store anyway:

| Changed in the new store      | After going back                                            | To redo by hand in the old library                              |
| ----------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------- |
| an experiment was stopped     | the old library still runs it: users are in arms again      | deactivate it                                                   |
| an imported one was activated | the old library does not run it                             | activate it                                                     |
| a new experiment was started  | the old library does not know it                            | create it again; it draws users afresh, so do not pool the data |
| payloads or splits changed    | users see the old ones, and a changed split moves them back | make the same change                                            |

### Stopping an experiment during the freeze

An emergency does not wait for step 7. Stop the experiment in **both** stores, whichever library is serving, so that a rollback keeps it stopped too:

1. In the old library, as you do today.
2. In the new store, if the import has run: `npx openchameleon deactivate <instance> <experiment> --env production`, with the experiment's
   new name from the map (and `--yes` where nobody can answer the question).
3. Add `--skip '<old instance>/<old name-id>'` to every later import that checks for `0 experiments`. Without it the run exits 1 and lists the experiment as
   left out.

After step 1 alone the import stops with `ANOTHER_EXPERIMENT_LIVE` and writes nothing, which is right. Do not start the experiment again before
the unfreeze: its history is then no longer the imported one, and later imports say `EXPERIMENT_EXISTS`.

### Keep the old names in events and comparisons

The import makes keys from the old free-text names (`Big Button` becomes `big-button`), so the new library reports
other names than the old one did. Map them back **from the first deploy**, using `migration.json` from `--map`:
in `onExposure`, and wherever your code compares a returned name.

```ts
import { readFileSync } from 'node:fs'
import type { ExposureEvent } from 'openchameleon'

/** The parts of the `--map` JSON file read here. */
interface ImportMap {
  instances: {
    oldName: string
    newName: string | null
    experiments: {
      oldName: string | null
      oldId: string | null
      newName: string | null
      status: string
      arms: { oldName: string; oldId: string; newName: string }[]
    }[]
  }[]
}

export interface OldNames {
  instance: string
  experiment_name: string
  experiment_id: string
  variation_name: string
  variation_id: string
}

const map = JSON.parse(readFileSync('migration.json', 'utf8')) as ImportMap
const known = new Map<string, OldNames>()
for (const instance of map.instances) {
  for (const experiment of instance.experiments) {
    // Skip what the run left out or refused: its names were never created.
    if (!['created', 'alreadyImported', 'ready'].includes(experiment.status)) continue
    for (const arm of experiment.arms) {
      known.set(JSON.stringify([instance.newName, experiment.newName, arm.newName]), {
        instance: instance.oldName,
        experiment_name: experiment.oldName ?? '',
        experiment_id: experiment.oldId ?? '',
        variation_name: arm.oldName,
        variation_id: arm.oldId,
      })
    }
  }
}

/** The old names for new ones. An experiment created after the move keeps its own. */
export function oldNames(instance: string, experiment: string, variation: string): OldNames {
  return (
    known.get(JSON.stringify([instance, experiment, variation])) ?? {
      instance,
      experiment_name: experiment,
      experiment_id: experiment,
      variation_name: variation,
      variation_id: variation,
    }
  )
}

/** What to send to analytics from `onExposure`. */
export function withOldNames(event: ExposureEvent) {
  const old = oldNames(event.instance, event.experiment, event.variation)
  return {
    ...event,
    // The id getVariation got. If your reports count users by another one, send that (section 11).
    userId: event.unitId,
    instance: old.instance,
    experiment: old.experiment_name,
    experimentId: old.experiment_id,
    variation: old.variation_name,
    variationId: old.variation_id,
    // If analytics drops repeats by key, write the key your old release wrote. This is one shape.
    exposureKey: JSON.stringify([
      old.instance,
      old.experiment_name,
      old.variation_name,
      event.unitId,
    ]),
  }
}
```

So `onExposure: (event) => analytics.track('exposure', withOldNames(event))`, and a comparison such as
`r.variation_name === 'Big Button'` becomes
`v.variation !== null && oldNames(paywall.name, v.experiment, v.variation).variation_name === 'Big Button'`.
The old ids are text in the map: convert them if your analytics or your tables hold numbers.

An experiment created after the move, one with `continueFrom` included, reports its new names, and its name as its id. Change the comparisons and
any numeric id column before you create the first one. The mapping can go when the last imported experiment has ended.

### What can go wrong

| What you see                                         | Why                                                                                                                                     | What to do                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| the import exits 64: the map file exists             | an earlier run, or the rehearsal, wrote it                                                                                              | give another `--map` name, and deploy the day's map                     |
| the import exits 1 with a `WARNING` about the folder | with `--from-dir`, an experiment folder that no index lists, or a symbolic link, was not read; the rest is written                      | do what the `do:` line says, or `--skip` its path                       |
| the import exits 1 and lists blockers                | a live experiment cannot be carried exactly; nothing was written                                                                        | do what each `do:` line says; you are still on the old library          |
| `EXPERIMENT_EXISTS` or `ANOTHER_EXPERIMENT_LIVE`     | the prefix holds an earlier run                                                                                                         | the one-day move only: take a new prefix                                |
| the import exits 1 with `NO_DEFAULT`                 | `defaults.json` has no row for an instance, often one that no code asks for any more                                                    | add a row, such as its control payload, or `--skip` the instance        |
| an instance is missing from `openchameleon list`     | the old store no longer lists it, it has no default, or it never had an experiment                                                      | find its files or its default, then run again before deploying          |
| step 3 prints an arm that differs                    | numeric ids, a wrong prefix, an edit since you saved the answers, a `--skip`, or your `validate` refusing a payload (`INVALID_PAYLOAD`) | do not deploy until you know which                                      |
| everyone gets the default after the deploy           | wrong bucket or prefix (`STORE_EMPTY`), or `validate` refuses payloads (`INVALID_PAYLOAD`)                                              | roll back                                                               |
| events carry new names                               | the mapping is missing or reads another file                                                                                            | deploy the fix; rename the events already recorded with `migration.csv` |

## Moving one instance at a time

`openchameleon import --only <old instance>` moves one instance and leaves the rest where they are (0.4.0 or later).
You move it, watch it, and go on to the next, with both libraries installed until the last one has moved.

Choose it when you have many instances, or cannot freeze experiment edits everywhere at once, or want the first move to
touch little. [The one-day move](#the-one-day-move) is simpler when you have few instances: one freeze, one release,
and no code that asks two libraries.

```text
 expected (the plan)                  one application process
                       ┌──────────────────────────────────────────────┐
 request ─► fromLibraryOf('paywall')                                  │
                       │   in the list?  yes ─► openchameleon ─────────┼─► new bucket, live/paywall.json
                       │                 no  ─► aws-chameleon ─────────┼─► old bucket, paywall/index.json
                       └──────────────────────────────────────────────┘
                                                                 import --only paywall: old ─► new
```

### Before the first instance

Do steps 1 to 4 of [before the day](#before-the-day), with these differences:

- Install `openchameleon` and `@openchameleon/s3` **beside** `aws-chameleon`, and keep its `CHAMELEON_*` variables
  and permissions. Node.js 22 or later.
- Use one prefix of the new bucket for the whole move, such as `live/`. It is new before the first instance and holds
  the moved ones after it. Run `init` on it once:

```sh
npx openchameleon init --env production --prefix live/
```

- `defaults.json` needs a row only for the instances you have moved so far.
- Port the code of an instance when its turn comes, not all of it at once.
- Keep [the old names in events](#keep-the-old-names-in-events-and-comparisons) with the same mapping module: it
  reads the one `migration.json`, which grows with each instance.

### One place that knows

Keep the list of moved instances in one module, and let everything that asks for an instance go through it:

```ts
/** The instances OpenChameleon serves, by their old names. Add one when its import is done. */
export const moved = new Set<string>(['paywall'])

/** The only place that knows which library an instance is on. */
export function fromLibraryOf<T>(
  instance: string,
  library: { readonly old: () => T; readonly openchameleon: () => T },
): T {
  return moved.has(instance) ? library.openchameleon() : library.old()
}
```

```ts
import type { Instance } from 'openchameleon'

declare function fromLibraryOf<T>(
  instance: string,
  library: { readonly old: () => T; readonly openchameleon: () => T },
): T

interface Page {
  layout: string
}
declare const oldPaywall: { getVariation(id: string): { data: Page } | null }
declare const paywall: Instance<Page>
declare const fallback: Page

export const layoutFor = (userId: string): string =>
  fromLibraryOf('paywall', {
    old: () => (oldPaywall.getVariation(userId) ?? { data: fallback }).data.layout,
    openchameleon: () => paywall.getVariation(userId).data.layout,
  })
```

The name in the list is the old one. If the import gave the instance a new name (the map says), `getInstance` takes
the new one.

### Freeze one instance

Once an instance is imported, nobody may change it in the old store: not a new experiment, an activate or a
deactivate, a payload or a split. The old store no longer follows the new one, and the import does not stop, change or
overwrite what it has already written. So whatever people use to manage experiments (an admin page, a script) must
follow the same list: refuse the old call for a listed instance, and use the new store for it after the watch is over.
Until then, do not change it in the new store either, so that going back loses nothing. Other instances are not
frozen.

### The steps for one instance

For `paywall`. **Give `--map migration` on every run, dry runs included.** The map is what tells the command which new
names are already taken: without it, an instance that appears in the old store later can be written into the document
of one you moved. With it, that run is blocked (`NAME_IN_MAP`). The first run makes `migration.json` and
`migration.csv`; each later one adds to them. The CSV is written anew each time, so do not edit it, and run one import
at a time against a map.

If you want to rehearse first, which is worth it before the first instance, run the same commands with a throwaway
prefix and another map name, such as `--prefix rehearsal/ --map rehearsal`: a map belongs to the store it was made
for and is refused for any other.

1. Add its default to `defaults.json`, and save what the old library answers for its users (step 5 of
   [before the day](#before-the-day)). Numeric ids are a problem here too (step 3 there). Freeze the instance.
2. Dry run. It writes nothing to the store, and lists `paywall` in the map as `ready`, which is not moved yet:

```sh
npx openchameleon import --from-bucket old-experiments --env production --prefix live/ \
  --defaults defaults.json --only paywall --map migration
```

3. Compare real ids, one per line in `ids-paywall.txt`:

```sh
npx openchameleon import --from-bucket old-experiments --env production --prefix live/ \
  --defaults defaults.json --only paywall --check-ids ids-paywall.txt --map migration
```

4. Write it, when both exit 0:

```sh
npx openchameleon import --from-bucket old-experiments --env production --prefix live/ \
  --defaults defaults.json --only paywall --check-ids ids-paywall.txt --map migration --apply
```

The report says how many instances were not asked for. Wait for the same lines as [on the day](#the-day), then check
your own code against the new store (step 3 there).

5. **Just before the switch**, run step 3 again. It must exit 0 and say
   `to be written: 0 experiments in 0 instances`: anything else is an edit made to the old store after step 4, which
   would move users at the switch. Undo it. Running step 4 again does not take an edit to what is already imported (a
   split, a payload): it is refused with `EXPERIMENT_EXISTS`. To keep the edit, follow
   [To move it again](#to-move-it-again). Then compare the two stores, as on the day: the `activeExperiment` in the old
   `paywall/index.json` is the one live here, under its new name.

```sh
npx openchameleon list --env production --prefix live/
```

6. Switch: add `paywall` to the list and release, with the `migration.json` of the last run. Servers running the old
   release and the new one give a text id the same arm. **Write down the time** the deploy started and ended.
7. Watch, for at least a day of your usual traffic, or a week if your days differ: the log codes of
   [step 5 of the day](#the-day), that exposures arrive for this instance, and that each arm's share looks as it did.
8. Unfreeze the instance in the new store. **This is its point of no return.**

Give the same old store and the same target every time: the map records them and is refused, with nothing written,
when they differ. To repair old data, copy the old bucket to a folder (on a disk that keeps upper and lower case), edit
the copy and run with `--from-dir` and the same `--map migration`: a folder may add to a map made from a bucket, and
the map keeps the bucket as its source. A later run of an instance replaces what the map says of each
experiment it imports. An experiment the map says was imported and a run does not import stays in the map, and the
report names it: `kept in the map from an earlier import: ...`.

**What a user sees** does not depend on the order of the instances: each experiment brings its own seed and split, so
a user keeps their arm whichever instance moves first.

**Results.** Before the switch, the exposures of this instance come from your own recording of the old library; after
it, from `onExposure`; during the deploy, from both. Count unique users per variation, under the old names, so a user
seen by both counts once, and keep the time of the switch with the experiment's results.

### Going back for one instance

Take the instance out of the list and release. The old bucket is as it was (the import only reads it), so users with
text ids are in the arms they had. Nothing carries a change from the new store back: redo in the old library what
anybody changed, as in [the table under rolling back](#rolling-back). The other instances stay where they are, and the
map keeps the entry.

An instance that was renamed in the old store after it moved is blocked (`NAME_IN_MAP`): give it its old name again,
or keep it on the old library.

### To move it again

Run the steps again. If the instance changed in the old store meanwhile, the run stops or reports `exists`, because its
document from the first move is in the way. **While your application serves the instance from the new store, do
nothing: the new store is right.** Otherwise, **keep the prefix: the moved instances are served from it**, and delete
that one document, in this order:

1. Wait until every server runs the release that no longer lists the instance, so none serves it from the new store.
2. Look at what is there, and check in `migration.json` that no other instance has the same `newName`:

```sh
npx openchameleon show paywall --env production --prefix live/
```

3. Keep a copy of `live/paywall.json` (the new name, if it has one), then delete that one file
   ([how](#14-runbooks-and-scripts)). **Every experiment in it goes**, those created in the new store too, with its
   history.
4. Run the steps again.

### When the old library can go

An instance has moved only when all three say so: the map says `created` or `alreadyImported`, the new store lists its
document, and the list in your application names it. One that is `ready` (only tried), blocked, not in the map, or gone
back has not. A dry run without `--only` lists every instance of the old store; it writes nothing, and it may exit 1
for the instances it has no default for. This lists the ones that have not moved:

```sh
npx openchameleon import --from-bucket old-experiments --env production --prefix live/ --json > every-instance.json
```

```sh
npx openchameleon list --env production --prefix live/ --json > new-store.json
```

Put the names of `moved` in `app`:

```sh
jq -r --slurpfile map migration.json --slurpfile new new-store.json --argjson app '["paywall","checkout"]' '
  [$new[0].instances[].name] as $stored
  | [$map[0].instances[]
     | select(.status == "created" or .status == "alreadyImported")
     | select(.newName as $name | $stored | index($name))
     | .oldName | select(. as $name | $app | index($name))] as $moved
  | .instances[].oldName | select(. as $name | $moved | index($name) | not)' every-instance.json
```

An instance that never had an experiment is listed too: there is nothing to import, so decide for it by hand. Check
also every name your code passes to the old `getInstance`. When nothing you use is listed, and every moved instance is
past its point of no return:

1. Delete `fromLibraryOf`, `aws-chameleon` and the `CHAMELEON_*` variables, and release.
2. Then remove the old permissions, and keep the old bucket as the record of the old experiments.

## What changes at a glance

```text
 aws-chameleon 2.0.4                               OpenChameleon
 ───────────────────────────────────────────       ─────────────────────────────────────────────
 npm i aws-chameleon                               npm i openchameleon @openchameleon/s3
 require() starts a cron, checks the bucket,       importing does nothing; await OpenChameleon.create()
   creates it if missing                             loads everything, never creates a bucket
 CHAMELEON_S3_BUCKET_NAME, CHAMELEON_REFRESH_RATE  s3({ bucket, prefix, region }), refreshIntervalMs
 getInstance(name, template) returns at once;      create() resolves once the configuration is loaded;
   getVariation() is null until a poll sees data     getInstance(name, { default }) is synchronous
 getVariation -> { data, variation_name,           getVariation -> { data, variation, experiment }
   variation_id, experiment_name, experiment_id }    never null; names are the ids
   or null
 writes answer 'success' or null or reject         writes resolve the new experiment or reject with a
   with a free-text message                          typed error that has a stable code
 bucket: index.json, <instance>/index.json,        bucket: <prefix><instance>.json, one document per
   <instance>/archive.json, <instance>/<exp>/<var>   instance; nothing else
 one murmur seed per instance                      one seed per experiment (import copies the old one)
 nothing recorded about who saw what               onExposure: called when a user is put in a
                                                     variation and shown it
 experiments are retyped by hand                   openchameleon import converts them, with their
                                                     old times; a dry run unless --apply
```

`onExposure` is the one new thing your code has to wire: it is called when a user is put in a
variation and shown it, so your team can send it to its analytics. `aws-chameleon` recorded nothing,
so whatever your application built around that gap is replaced in [section 11](#11-exposure).

The names your code calls stay close to the old ones on purpose: `getInstance`, `getVariation`,
`createExperiment`, `activateExperiment`, `deactivateExperiment`, `archiveExperiment`,
`unarchiveExperiment`, `deleteExperiment`, `getAllExperiments`, `getAllArchivedExperiments`,
`getActiveExperiment`, `getAllInstances` and `getActiveInstances` all exist. What changed is what they
take, what they return and when they are ready. [Every old call](#every-old-call-and-where-it-went)
lists each one.

## 1. Install and setup

**Packages.** One package became two, plus a CLI you will want:

```sh
npm uninstall aws-chameleon
npm install openchameleon @openchameleon/s3
npm install --save-dev @openchameleon/cli
```

The release that uses the new packages no longer ships the old one ([the one-day move](#the-one-day-move));
moving [one instance at a time](#moving-one-instance-at-a-time) ships both until the last one has moved.
Node.js 22 or later is required (the old library
said Node 8). Both new libraries ship ESM and CommonJS builds with types (verified in code; the
CommonJS build of each was `require`d and used in a run). `@openchameleon/s3` brings the AWS SDK v3 S3
client as its own dependency.

**The bucket.** Create a new bucket (or at least a new prefix; see the warning below) and follow
[the usage guide's quickstart](usage.md#1-create-the-bucket): private, versioned, encrypted, HTTPS only.
OpenChameleon never creates a bucket, so the old behaviour of creating one when the check failed is gone,
and so is the permission it needed on every server. Then run
`openchameleon init` once ([quickstart step 2](usage.md#2-point-the-cli-at-it-and-run-init)): it proves the
store enforces the condition every write carries.

> **Do not point the new library at the old bucket's root.** The old library keeps a file called
> `index.json` at the root. A top-level `<name>.json` with a valid name is an instance document to
> OpenChameleon, so `index.json` is read as an instance called `index`, is not a valid document, and
> `create()` rejects with `INVALID_DOCUMENT` (run, with the file adapter). Use a new bucket, which also
> keeps the old library's history untouched and the old library from listing a phantom instance.

**The configuration moves from the environment to `create()`.** Importing the package no longer reads
`CHAMELEON_S3_BUCKET_NAME` or `CHAMELEON_REFRESH_RATE`; they do nothing.

| aws-chameleon                                       | OpenChameleon                                                                                                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CHAMELEON_S3_BUCKET_NAME`                          | `s3({ bucket })`; add `prefix` to share a bucket, `region`, `expectedBucketOwner`, or your own `client`                                                                                                      |
| `CHAMELEON_REFRESH_RATE` (whole minutes, default 5) | `refreshIntervalMs` (milliseconds, default 30,000; see [section 13](#13-operations))                                                                                                                         |
| credentials and region from the SDK default chain   | the same chain in SDK v3, or `region`, `endpoint` or a ready `client` passed in                                                                                                                              |
| a log line on init and on every refresh             | nothing unless something needs attention; warnings and errors go to `logger` (the console by default) with a stable `code`; `chameleon.on('ready' \| 'change' \| 'refresh' \| 'error', ...)` tells your code |
| `getInstance(name, template, { hash_seed })`        | `getInstance(name, { default })`; there is no instance seed: each experiment has its own, and the import copies the old one into what it moves                                                               |
| `{ skip_template_validation: true }`                | `getInstance(name, { default, validate })`: your own check replaces the shape check; there is no switch that turns checking off                                                                              |

`create()` is asynchronous: it lists the store, reads every instance's document and resolves only when the
configuration is in memory, so there is no window in which `getVariation` returns nothing useful. If the
store cannot be reached or a document is refused (invalid, or another format version) it rejects with a `StartupError`.
**Open your port after it** and the old library's gap is gone: a new container no longer serves the default while it loads. The playbook is
[start and deploy](start-and-deploy.md); an application that cannot wait uses `createInBackground()`
([section 2](#2-handles-created-at-module-load-in-commonjs)).

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }

// Your own settings replace CHAMELEON_S3_BUCKET_NAME and CHAMELEON_REFRESH_RATE.
const refreshSeconds = Number(process.env.EXPERIMENTS_REFRESH_SECONDS ?? 30)

export async function startExperiments() {
  return OpenChameleon.create({
    storage: s3({
      bucket: process.env.EXPERIMENTS_BUCKET ?? 'example-experiments',
      prefix: 'prod/',
      region: 'eu-west-1',
      expectedBucketOwner: '111122223333',
    }),
    refreshIntervalMs: refreshSeconds * 1000,
    onExposure: (event) => analytics.track('exposure', event), // during the move: withOldNames(event)
  })
}
```

**The code's fallback becomes the default, not the template.** In `aws-chameleon` the template was only a
shape check: `getVariation` never returned it. When nothing was live, or anything went wrong, it returned
`null`, and your code used a default of its own (`r ? r.data : myDefault`). In OpenChameleon the instance's
`default` is what `getVariation` returns when no experiment serves the user, so **it must be the value your code
used when `getVariation` returned `null`**. Copy that, not the template.

The stored template is useful for one thing: learning the shape payloads were checked against. Read it with

```sh
aws s3 cp s3://old-bucket/paywall/index.json -
```

and look at the `template` field, but do not paste it in as the default without reading it: templates were often
blanked-out copies of a payload (every leaf an empty string, `0` or `[]`) that were never meant to be shown. The
default must also be plain JSON (no `undefined`, functions or class instances), or `getInstance` throws
`INVALID_PAYLOAD`.

The rule that compares a payload with the default is
looser in one way and stricter in another than the old one (read in the old source; verified in the new):

| Case                                  | aws-chameleon template check         | OpenChameleon default check                                                                    |
| ------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| a payload has an extra key            | refused: the key sets must be equal  | accepted: the payload needs every key the default has and may have more                        |
| a payload lacks a key                 | refused                              | refused                                                                                        |
| arrays                                | any array matches any array          | every element must have the shape of the default array's first element; `[]` accepts any array |
| `0`, `false`, `""` as a whole payload | refused (the payload must be truthy) | accepted when the kind matches the default                                                     |
| the check switched off                | `skip_template_validation`           | `validate`, a type guard of your own that replaces the shape check                             |

If your arrays hold mixed shapes, or you relied on `skip_template_validation`, pass `validate`. A payload
that fails the check on a server is not served: that experiment gives everyone the default on that server and
`INVALID_PAYLOAD` is logged.

**`getInstance` is stricter about repeats.** The old function returned the first instance made for a name and
ignored a different template on later calls. `getInstance` with the same name and a different default throws
`DEFAULT_MISMATCH`. Create each instance in one module and import it ([section 2](#2-handles-created-at-module-load-in-commonjs)).

**Names.** Instance, experiment and variation names are 1 to 64 characters of lowercase letters, digits,
`_` and `-`, starting with a letter or digit. Old names were free text; [section 5](#5-ids-stored-outside-the-library)
shows how they become keys.

## 2. Handles created at module load in CommonJS

Many applications wrote `const paywall = chameleon.getInstance('paywall', template)` at the top of a
module, so the handle existed the moment the module was `require`d. `create()` is asynchronous, and a CommonJS file has no
top-level `await`, so use `createInBackground()`: it returns at once, and the handles keep their place. There are two patterns; pick
one per application.

**Keep the handles where they are, and wait before you listen.** The shortest move:

```js
// chameleon.js
const { OpenChameleon } = require('openchameleon')
const { s3 } = require('@openchameleon/s3')
const { sendExposure } = require('./analytics') // yours: section 11
module.exports = OpenChameleon.createInBackground({
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
  onExposure: sendExposure,
})

// paywall.js: at the top of the file, as before
const chameleon = require('./chameleon')
const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })

// server.js: the only place that waits
const chameleon = require('./chameleon')
const server = require('./app') // yours

async function main() {
  await chameleon.waitUntilReady({ timeoutMs: 60_000 })
  server.listen(3000)
}
main().catch((error) => {
  console.error(error)
  process.exit(1)
})
```

Do not leave the wait out: a request that comes earlier gets the default, as with the old library, and the log says `NOT_READY`.
With the store down this start fails after `timeoutMs`, not at once, so give a new container longer than that before your platform gives up on it (on Amazon ECS, the
health check grace period).

**Bootstrap: create once at startup, hand out the instance.** Start the library in your entry point, before the
server listens, and let the rest of the code ask for the instance:

```ts
import { OpenChameleon, type Chameleon, type ExposureEvent, type Instance } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare function sendExposure(event: ExposureEvent): void // to your analytics (section 11)

export interface PaywallPage {
  layout: string
  trialDays: number
}
export const PAYWALL_DEFAULT: PaywallPage = { layout: 'classic', trialDays: 7 }

let chameleon: Chameleon | undefined
let paywall: Instance<PaywallPage> | undefined

/** Call once, awaited, before the application takes requests. */
export async function startExperiments({ recordExposures = true } = {}): Promise<void> {
  chameleon = await OpenChameleon.create({
    storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
    onExposure: recordExposures ? sendExposure : () => {},
  })
  paywall = chameleon.getInstance('paywall', { default: PAYWALL_DEFAULT })
}

/** The instance, for any module that needs it after startup. */
export function paywallInstance(): Instance<PaywallPage> {
  if (paywall === undefined) throw new Error('startExperiments() has not finished')
  return paywall
}

/** Call from the shutdown path, after the server stops taking requests. */
export async function stopExperiments(): Promise<void> {
  await chameleon?.close()
}
```

```ts
declare function startExperiments(): Promise<void>
declare const server: { listen(port: number): void }

async function main(): Promise<void> {
  await startExperiments()
  server.listen(3000)
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
```

Modules that used to build their handle on `require` now call `paywallInstance()` where the result is used (not
at module load). `getVariation` stays synchronous, so a request handler needs no `await` for it.

**A polled "is it initialised" flag.** The old instance had an `isInitialized` property, and applications
polled it (or called `reinitializeMainIndex()` to force a reload). Neither exists. Delete the polling
loop and `await` the promise of `create()`, or `waitUntilReady()`. A health endpoint that wants
more than "started" asks `status()`, which answers from memory. Its `ready` is true once everything the
store lists has been loaded, and stays true from then on; it says nothing about one particular instance, which you look
for in `status().instances`. The example
below shows it.

**Booting while the store is down.** The old library never failed to start: with the bucket unreachable it
served `null` until a refresh succeeded, and your code used its own fallback. By default `create()` rejects instead, and the
application stops: the usual choice, because the failure is loud and a release then keeps its old servers. To start anyway, use
`createInBackground()` and do not wait:

```ts
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const log: { warn(message: string, fields: object): void }

export const chameleon = OpenChameleon.createInBackground({
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
  onExposure: () => {}, // placeholder; it also silences EXPOSURES_NOT_RECORDED. Send exposures to your analytics (section 11)
})

chameleon.on('error', ({ code }) => {
  if (code === 'REFRESH_FAILED') log.warn('experiments are on defaults or stale', { code })
})

/** For a health check. False until everything the store lists is loaded. */
export const ready = (): boolean => chameleon.status().ready
```

While the store has not been read, every `getVariation` answers your default and **no exposure is recorded**; the refresh keeps
trying by itself ([when the store is down](start-and-deploy.md#when-the-store-is-down)). `ready` stays false until everything is
loaded, so do not gate traffic on it if serving defaults is acceptable: new servers would be held back for as long as the outage
lasts.

A bucket or folder that does not exist is a failure of the store. A wrong prefix, or a bucket with no experiments in it, is not:
the library starts, warns `STORE_EMPTY` and every instance serves its default, so alert on that code.

After startup nothing is thrown for a store failure: the library keeps serving the last good copy and writes
`REFRESH_FAILED` and, after ten refreshes in a row that did not fully succeed, `CONFIG_STALE`
([log lines](../packages/openchameleon/README.md#log-lines-and-events)).

## 3. Management code that called the instance getter without a template

In the old library `getInstance('paywall')` with no template worked for code that only managed experiments,
provided an earlier boot had stored a template for the name. That is the management-only handle's job now, and
there are two ways to get one:

```ts
import { OpenChameleon, type Chameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const chameleon: Chameleon

// Inside a process that already runs the library.
const paywall = chameleon.manage('paywall')
const live = paywall.getActiveExperiment()
await paywall.activateExperiment({ name: 'paywall-2026' }, { operator: 'release-bot' })

// In a script or a job with no running library: one document read, no timer, no listing.
const admin = await OpenChameleon.manage('paywall', {
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
})
const names = admin.getAllExperiments().map((experiment) => experiment.name)
```

What a management handle **can** do: every management call (`createExperiment`, `updateExperiment`,
`activateExperiment`, `deactivateExperiment`, `swapExperiment`, `archiveExperiment`, `unarchiveExperiment`,
`deleteExperiment`) and the three listings (`getActiveExperiment`, `getAllExperiments`,
`getAllArchivedExperiments`). Each write reads the instance's document, applies the change and writes it with a
condition, so two writers cannot overwrite each other.

What it **cannot** do:

- **Serve.** It has no `getVariation` and no default (verified in code: the handle's type has neither).
- **Check payload shape by itself.** Without a default it cannot compare a payload with one, so a payload that does not
  match your code's default is written without complaint and is then refused by every server that loads it (the
  experiment serves the default there and `INVALID_PAYLOAD` is logged). From 0.4.0, give `manage` your `default` or
  `validate` and `create` and `update` refuse it
  ([check payloads when managing](../packages/openchameleon/README.md#check-payloads-on-a-handle-that-does-not-serve)).
- **Show other writers' changes at once.** `chameleon.manage(name)` lists what this process serves, which is
  as old as its last refresh; the static `OpenChameleon.manage` lists the document it last read or wrote.
  The write calls always read the store first, so they are never stale.
- **Delete an instance.** No call or command deletes a file ([section 14](#14-runbooks-and-scripts)).

The old getters were asynchronous and returned an index; the new listings are synchronous and return arrays of
experiments, except `getAllArchivedExperiments`, which reads the store and returns a promise
([section 8](#8-admin-apis-built-on-the-old-experiment-shape)). `await` of a non-promise is harmless, so call
sites that awaited a getter keep working, but code that indexed the old result (`result.experiments[key]`) does not.

## 4. Results

`getVariation` still takes the user's id and an options object, and answers synchronously. What it answers has
changed shape, and it is never `null`:

| aws-chameleon `getVariation(id, options)` | OpenChameleon `getVariation(id, options)`                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| `null` when nothing is live               | the default payload in `data`, with `variation: null` and `experiment: null`                  |
| `null` when not loaded yet                | cannot happen: `create()` resolves after loading                                              |
| `null` for a bad id                       | the default, with `variation: null`; `INVALID_ID` is logged                                   |
| `null` for a failed override              | a `ValidationError` with code `FORCE_UNRESOLVED` (the one case that throws)                   |
| `null` for any internal error             | the default; nothing is thrown                                                                |
| `r.data`                                  | `v.data`, deep-frozen                                                                         |
| `r.variation_name`                        | `v.variation`                                                                                 |
| `r.experiment_name`                       | `v.experiment`                                                                                |
| `r.variation_id`, `r.experiment_id`       | gone: names are unique, so names are the ids ([section 5](#5-ids-stored-outside-the-library)) |
| `if (r)`                                  | `if (v.variation)`                                                                            |
| `{ locale: null }` or `undefined`: `null` | `null` and `undefined` mean no locale; the user stays in the arm and gets the base payload    |

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; locale: string | null }

const paywall = chameleon.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })

const v = paywall.getVariation(user.id, { locale: user.locale })
if (v.variation !== null) {
  // the user is in an experiment: v.experiment names it, v.variation names the arm
}

// The old field names, holding new names (the one-day move has the mapping to the old ones):
const oldShape = { data: v.data, variation_name: v.variation, experiment_name: v.experiment }
```

Things that bite when a call site is ported mechanically:

- **A falsy result check no longer means "nothing is live".** `if (!r) return myDefault` becomes
  `if (!v.variation)`. `v.data` is the instance's default there, so it equals your old fallback only if you set the default to that fallback ([section 1](#1-install-and-setup)). Code that treated `null` as "do
  not show the feature" must now test `v.variation` or its own flag.
- **`data` is frozen at every depth.** The old library handed out the object it held in memory, and code that
  added a field to it worked. Now the write throws in strict mode (ES modules) and is silently ignored in
  sloppy mode (a CommonJS file without `'use strict'`; run). Copy first: `const page = structuredClone(v.data)`.
- **Objects in `data` have no prototype** (run). `v.data.hasOwnProperty('x')` throws (use `Object.hasOwn`), and
  `assert.deepStrictEqual(v.data, { ... })` fails on equal content; compare `structuredClone(v.data)`.
- **The id.** Any non-empty string of at most 256 UTF-8 bytes, or a safe integer, which becomes its decimal digits
  (`123` and `'123'` give the same arm). The old check refused any falsy id, so `0` was refused; now `0` is the
  id `'0'` (run). **The old library did not hash a number's digits:** it hashed any id that was not a string as if it
  were empty, so every number got one and the same arm (measured with the published package). If your code passed
  numbers, those users cannot keep their arms: check this before you move. Anything else (an object, `null`, a float) is not bucketed: the user gets the default and
  `INVALID_ID` is logged. If your ids are objects (a database driver's id type), pass `String(id)`.
- **The override moves into the options.** The old call was `getVariation(id, options, experiment, variation)`
  with `{ name, id }` objects in the third and fourth slots; the README listed it without the options slot, so
  following the README put the objects in the wrong place and the override did nothing. The new form is one
  options object: `getVariation(id, { force: { experiment: 'paywall-2026', variation: 'slideshow' } })`, by
  name, serving any state a server holds and never recording an exposure. See
  [the usage guide](usage.md#do-not-count-staff-and-test-accounts).
- **`es-MX` now falls back to `es`.** A locale is matched on its canonical tag, then on the language alone,
  then the base payload, and an underscore is read as a hyphen (`es_MX`). The old library matched the exact string.
- **`instanceName`.** The old handle's `instanceName` property is `instance.name` now (verified in code).

## 5. Ids stored outside the library

`aws-chameleon` gave every experiment and variation a `name` (free text) and an `id` (a number or string you chose)
and returned both. Applications copied them into their own tables, unique keys and analytics properties, often as one
string: `` `${experiment_name}-${experiment_id}` `` (the library itself joins them this way as its storage key).
OpenChameleon has only names, and they are the identifiers.

**What a name may be** (verified in code): `^[a-z0-9][a-z0-9_-]{0,63}$`, so lowercase letters, digits, `_` and `-`,
starting with a letter or a digit, at most 64 characters. `openchameleon import` makes each old name into one:
accents dropped, letters lower-cased, every run of another character a hyphen, a repeat gets `-2`
([the exact rule](../packages/cli/README.md#what-each-old-thing-becomes)). `Paywall Test (2020)` is
`paywall-test-2020`. The experiment keeps its old title as its `label`: free text for people, which may repeat. Arms
have no label, so an arm's old name survives only in your map.

**The map.** `openchameleon import --map <path>` writes `<path>.json` and `<path>.csv` (verified in code). The JSON
lists each old instance with its new name and status, under it each experiment (`oldComposite` is the old `name-id`
string, `oldId`, `oldName`, `newName`, `status`) and each arm (`oldComposite`, `oldId`, `oldName`, `newName`). The CSV
has one row per instance, experiment and arm (`old_composite`, `new_instance`, `new_experiment`, `new_arm` and so on);
a cell a spreadsheet would read as a formula gets a leading `'`, and the JSON holds the exact text. It also lists what
was skipped, under the names it would have had. A dry run writes it too. It never overwrites a file.

**Choose per consumer.**

- **A. Keep emitting the old values.** Translate new names back with
  [the mapping module](#keep-the-old-names-in-events-and-comparisons); for a combined string, join them as your old
  code did. One change in code, no change to data. A **new** experiment needs a **new** string of your choosing:
  reusing an old one merges two different populations in your history.
- **B. Use the new names and rewrite history once**, in the same release that starts writing them. Generate the
  rewrite from the map, not by hand, and change whatever joins on the old string (a report, a unique key) with it.
  It costs a one-time rewrite and leaves no translation layer.

Keep the map under version control until the last row that needs it is gone.

## 6. Defaults computed per request

Some applications compute the payload from the request (a price for the user's country, a list for their
plan) and used that as the template. The default in OpenChameleon is fixed when `getInstance` is called
(there is no default function), and it does two jobs: it is what users get when no experiment is live, and
it fixes the shape every stored payload must have. So branch on `variation`: it is `null` whenever the user is in no experiment: nothing live,
or an invalid id. Use the computed default exactly then, and keep a
representative default for the shape, built by the same function so the two cannot drift:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; country: string }

interface Page {
  layout: string
  trialDays: number
}

function buildDefault(country: string): Page {
  return { layout: country === 'US' ? 'classic' : 'compact', trialDays: 7 }
}

const paywall = chameleon.getInstance('paywall', { default: buildDefault('US') })

const view = paywall.getVariation(user.id)
const page = view.variation === null ? buildDefault(user.country) : view.data
```

When the arms should change only part of the computed default, store partial payloads, pass a `validate` that accepts them, and lay the arm over the
default: `{ ...buildDefault(user.country), ...paywall.getVariation(user.id).data }`. Assignment does not read the payload, so a change to what a
computed default returns moves nobody.

## 7. Writes and errors

The old write calls had three outcomes: validation failures **rejected** with an `Error` whose message was
free text; storage failures **rejected** in `createExperiment` and the translation functions but resolved
**`null`** in `activateExperiment`, `deactivateExperiment`, `archiveExperiment` and `unarchiveExperiment`;
and `null` also came back when the instance had not finished loading. Success was the string `'success'`.
In OpenChameleon every failure rejects with a typed error and a stable `code`, and success resolves the
experiment as it now is. Code that tested `=== null` for "not applied" becomes a `try`/`catch`.

| Old behaviour                                                                                                           | New code (verified in code; the codes marked "run" were also provoked)                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `null`: not initialised yet                                                                                             | cannot happen: `create()` is awaited                                                                                              |
| `null`: a storage error (activate, deactivate, archive, unarchive)                                                      | `STORAGE_FAILED` (`StorageError`), `STORE_ACCESS_DENIED` and `STORE_UNREACHABLE` only at startup                                  |
| rejected: invalid input (names, ids, objects)                                                                           | `INVALID_NAME` (run)                                                                                                              |
| rejected: payload does not match the template                                                                           | `INVALID_PAYLOAD` (run)                                                                                                           |
| accepted, but invalid splits became an equal split                                                                      | `INVALID_SPLIT_TABLE` (run): whole-number percentages, one per arm, adding to 100                                                 |
| rejected: more than 10 experiments in an instance                                                                       | no count limit; `DOCUMENT_TOO_LARGE` when the document would pass `maxDocumentBytes` (1 MiB by default)                           |
| rejected: the key exists and is active; or silently overwrote an inactive one                                           | `EXPERIMENT_EXISTS` (run) in every state: creating an existing name is refused                                                    |
| rejected: "already an active experiment"                                                                                | `ANOTHER_EXPERIMENT_LIVE` (run): deactivate first, or use `swapExperiment`                                                        |
| rejected: "does not exist"                                                                                              | `NOT_FOUND` (run)                                                                                                                 |
| rejected: "not active, cannot deactivate"                                                                               | `INVALID_STATE` (run)                                                                                                             |
| archived the live experiment and wedged the instance                                                                    | `EXPERIMENT_IS_LIVE` (run): nothing changes; deactivate first                                                                     |
| `deleteExperiment` returned `{}` and did nothing                                                                        | works, for an archived experiment only; `NOT_ARCHIVED` (run) for any other                                                        |
| translations refused while the experiment was active                                                                    | overlays change on a live experiment as a new revision; `LOCALES_INCOMPLETE` (run) when the arms would not cover the same locales |
| two writers: the later one silently erased the earlier                                                                  | `CONFLICT`: nothing was written; read again and retry                                                                             |
| splits, arm names or the set of arms changed after the experiment has been live, or on a draft made with `continueFrom` | `LIVE_CHANGE_REFUSED`: make a new experiment; payloads and overlays of existing arms can still change                             |

Every error is a `ChameleonError` with a `code`; branch on the code, which keeps working when two copies of the
package are loaded and `instanceof` cannot match. The full list, with what a user sees for each, is the
[errors table](../packages/openchameleon/README.md#errors).

```ts
import { ChameleonError, type ExperimentRef, type ManagementHandle } from 'openchameleon'

declare const admin: ManagementHandle

function codeOf(error: unknown): string | undefined {
  return error instanceof ChameleonError ? error.code : undefined
}

/** The mechanical port of `if (result === null)`: a result that says what happened. */
export async function attempt<T>(
  call: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  try {
    return { ok: true, value: await call() }
  } catch (error) {
    const code = codeOf(error)
    if (code === undefined) throw error // not ours: a bug or a runtime failure
    return { ok: false, code }
  }
}

const ref: ExperimentRef = { name: 'paywall-2026' }
const result = await attempt(() => admin.activateExperiment(ref, { operator: 'release-bot' }))
if (!result.ok) {
  // result.code is one of the stable codes: ANOTHER_EXPERIMENT_LIVE, NOT_FOUND, INVALID_STATE, ...
}
```

A `CONFLICT` is worth retrying: the call re-reads the store. Two outcomes need your decision rather than a mapping. `ANOTHER_EXPERIMENT_LIVE` is a refusal, not a
race: your code asked for something the instance rules out, so surface it or switch to `swapExperiment`. And
a change that leaves the document exactly as it is resolves without writing, where the old library wrote
anyway.

## 8. Admin APIs built on the old experiment shape

An admin screen or API that returned the stored experiment as the old library kept it can be ported field by
field. State, revision and every time come from the experiment's history, which only grows; none is
stored twice.

| Old stored experiment (`mainIndex.experiments[name-id]`)                                                                                      | OpenChameleon `Experiment`                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name` (free text)                                                                                                                            | `name` (the key) and `label` (the old free text, optional)                                                                                                                                                              |
| `id`                                                                                                                                          | gone: the name is the id                                                                                                                                                                                                |
| `control`, `variations[]`: `{ name, id, data, url }`                                                                                          | `control`, `variations[]`: `{ name, data, locales }`; `url` is gone (payloads are stored once, inside the instance's document)                                                                                          |
| `variationsMap`                                                                                                                               | gone: derived on demand; find an arm by name                                                                                                                                                                            |
| `splits` (percentages; `[]` or invalid meant equal)                                                                                           | `splits` (percentages, control first, always valid and explicit; whole numbers, but an imported 50/50 reads 50.01 and 49.99)                                                                                            |
| `translationsMap`, `translatedVariationsMap`                                                                                                  | each arm's `locales`: locale tag to overlay, in the payload's own shape ([section 9](#9-translations))                                                                                                                  |
| `createdAt` (milliseconds since the epoch)                                                                                                    | `createdAt`, an ISO 8601 UTC string with milliseconds, computed from the history                                                                                                                                        |
| `activatedAt` (milliseconds, last activation)                                                                                                 | `activatedAt` (ISO string, last activation; a swap that made it live counts), or `null`                                                                                                                                 |
| `activatedDeactivatedAtMap` (`{ activatedMs: deactivatedMs or null }`)                                                                        | `history`: an `activate` entry and a `deactivate` entry per period, each with its time, revision and operator; `deactivatedAt` is the last stop                                                                         |
| `archivedAt`                                                                                                                                  | `archivedAt`, set only while the experiment is archived (the old field stayed set after unarchiving)                                                                                                                    |
| `archivedUnarchivedAtMap`                                                                                                                     | `history`: `archive` and `unarchive` entries                                                                                                                                                                            |
| (no status field: live when `activeExperiment` named it; archived when it sat in `archive.json`; otherwise draft or stopped by `activatedAt`) | `state`: `draft`, `live`, `stopped` or `archived`                                                                                                                                                                       |
| (nothing)                                                                                                                                     | `revision` (starts at 1, rises with every payload or overlay change), `updatedAt`, `unit`, `continueFrom?`, and `history` entries `create`, `activate`, `deactivate`, `swap`, `update`, `label`, `archive`, `unarchive` |
| instance `template`                                                                                                                           | not stored in the bucket; it was only a shape check. The new default is the value your code served when `getVariation` returned `null` (section 1)                                                                      |
| instance `activeExperiment` (the `name-id` string)                                                                                            | `getActiveExperiment()`, or the experiment whose `state` is `live`                                                                                                                                                      |
| instance `hashSeed`, `skipTemplateValidation`                                                                                                 | each experiment has its own `seed` (the import copies `hashSeed` into it); `validate`                                                                                                                                   |

The old timestamps are milliseconds, the new ones are ISO strings: parse with `Date.parse` if a client needs numbers.
The history is written at change time by the library's clock. An experiment moved by
[`openchameleon import`](#15-moving-the-experiments) keeps its old times, and the report names, per experiment, what
could not be carried ([state and history](../packages/cli/README.md#state-and-history)). The operator of an old change
was never recorded.

If the consumers of the old shape cannot change yet, serve it from the new state with a function of your own, using
the table. One trap: a `swap` entry in an experiment's history either made it live or stopped it, depending on whether
it was live before it.

Read with `readExperiments()` on a page that must show the latest state: it asks the store. `getAllExperiments()` and the other listings answer from memory, as of
the last refresh.

New things an admin screen can show that the old one could not: the history with who did what
(`operator` is recorded as given and not verified), the revision a user was served (it is on every exposure), and
`updateExperiment`, which fixes a live experiment's payloads without moving anyone.

## 9. Translations

The old translation feature was never documented. Strings to translate were marked in a payload with a
`translate:` key prefix at creation; the library removed the prefix and recorded each marked string under a
path such as `cta[0].label`; each locale's translations were then uploaded as a map of those paths to
translated strings, one locale at a time, to a variation that was not live; and `getVariation(id, { locale })`
swapped in that locale's version of the variation by exact string match.

In OpenChameleon a locale is an **overlay** on the arm: a value in the payload's own shape holding only what
differs, stored on the arm in `locales`, keyed by locale tag. Objects in an overlay merge key by key into the
base payload; **an array or a plain value in the overlay replaces the base's whole**. So a path that goes
through an array (`cta[0].label`) becomes the whole `cta` array in the overlay. The arms of an experiment must
cover the same locales (`LOCALES_INCOMPLETE` otherwise); an overlay of `{}` means "the base payload".

**Which overlay a request gets.** `getVariation(id, { locale })` matches the way the library reads locale tags, not
by exact string. Verified in the serve code: the requested tag is made canonical (an underscore is read as a hyphen,
and `es-mx`, `es_MX` and `es-MX` are the same
tag, as `Intl.getCanonicalLocales` writes it, and a stored overlay's key is made canonical the same way); the arm's
overlay for that tag is used if there is one; otherwise, for a tag with a region or script (`es-MX`), the overlay
for its language alone (`es`); otherwise the arm's base payload. So `es-MX` gets an `es` overlay where the old
library, which matched the locale string exactly, served the base payload. An absent, `null`, non-string or
ill-formed locale, and one longer than 35 characters, means no locale: the base payload, with no error and no log
line. An arm with no overlays ignores the locale. Two keys in one arm that are the same tag in different spelling
(`es-MX` and `es-mx`) are refused (a write fails with `INVALID_NAME`, and a stored document with two such keys is refused when read), so convert an old locale list to canonical tags once.

A worked conversion of one variation, both ways. The old library stored this base payload, and these maps for
the Spanish locale (the `default` map is the base strings under their paths):

```js
// base payload, as stored after the translate: prefixes were removed
{ headline: { title: 'Try it free' }, bullets: { items: ['One', 'Two'] },
  cta: [{ label: 'Start' }, { label: 'Skip' }], price: 5 }

// translationsMap[variationKey].es
{ 'headline.title': 'Pruébalo gratis', 'bullets.items': ['Uno', 'Dos'],
  'cta[0].label': 'Empezar', 'cta[1].label': 'Omitir' }
```

The OpenChameleon arm is that base payload plus this overlay (`price` is absent because it is unchanged):

```json
{
  "headline": { "title": "Pruébalo gratis" },
  "bullets": { "items": ["Uno", "Dos"] },
  "cta": [{ "label": "Empezar" }, { "label": "Omitir" }]
}
```

An admin tool that uploaded path maps now writes overlays in this shape. The import converts what is already stored
([translations](../packages/cli/README.md#translations)).

**Editing one locale's overlay with the management calls.** The old functions (`upsertTranslationsForVariation`,
`removeTranslationsForVariation`, `getTranslationsMapForVariation`, `getAvailableTranslationsLocalesForVariation`,
`getTranslatedVariation`) are gone; to preview a locale of an arm, use `getVariation(id, { force, locale })`.

- `updateExperiment` **replaces the whole arm** it is given, base payload and every overlay, so build the arm from a current copy: open a static
  `OpenChameleon.manage` handle right before the write, because `chameleon.manage(name)` lists what this server last refreshed.
- The arms of an experiment must cover the same locales, so adding or removing a locale takes **one call that names every arm**; a call that changes
  one arm's locales alone is refused with `LOCALES_INCOMPLETE` (run).
- Overlays can change while the experiment is live: it is a new revision, and nobody moves.

The CLI does the same with a file: `openchameleon update paywall paywall-2026 fix.json`, where the file holds the arms with their `locales`
([the update command](../packages/cli/README.md#update)).

## 10. Tests

Applications mocked the `aws-chameleon` module, because the real one talked to S3 and started a timer on `require`. OpenChameleon does nothing when it is
imported, so there is nothing to mock. Test with the real library on the file adapter in a temporary folder
([the recipe](usage.md#test-on-a-temporary-folder)). Code that only calls `getVariation` can take a plain object typed as
`Pick<Instance<Page>, 'getVariation'>`. `openchameleon/testing` is for people who write a storage adapter, not for application tests.

## 11. Exposure

`aws-chameleon` recorded nothing about who saw what, so applications built their own: typically a record
written only when some condition held (a user's analytics consent, an opt-out flag), behind a switch of their
own, and de-duplicated so one user counted once. OpenChameleon records by construction, and it is in one
place: `onExposure` is called when a user is put in a variation and shown it, which is when `getVariation` puts an
id in an arm. The default, a forced view and an invalid id record nothing. Send it to your
analytics; the library sends nothing anywhere itself.

| What the application built                        | What it becomes                                                                                                                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| call the recorder after `getVariation`            | delete it: `onExposure` is called for you, with the experiment, the variation, the unit, the id, the revision and an `exposureKey`                         |
| only when a condition holds (consent, an opt-out) | decide inside `onExposure`; see the recipe below                                                                                                           |
| record only when shown, or on another server      | `peekVariation`, then `record()` or send its `exposure` (0.4.0 or later; [look now, record later](usage.md#look-now-record-later))                         |
| behind its own on/off switch                      | the same check at the top of `onExposure`                                                                                                                  |
| de-duplicate per user                             | drop repeats by `exposureKey`; the library keeps no record of who it has seen. [The usage guide's recipe](usage.md#drop-repeated-exposures) has three ways |
| staff and test accounts excluded                  | [drop them in `onExposure`](usage.md#do-not-count-staff-and-test-accounts), or use `force`, which never records                                            |

The one difference to design for is the condition. `onExposure` has no request in its arguments, but it is
called synchronously inside `getVariation` (verified in code; run), so Node's `AsyncLocalStorage` carries the
request's facts to it:

```ts
import { AsyncLocalStorage } from 'node:async_hooks'
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

declare const analytics: { track(event: string, properties: object): void }
declare function handle(): void

const request = new AsyncLocalStorage<{ analyticsAllowed: boolean; userKey: string }>()

export const chameleon = await OpenChameleon.create({
  storage: s3({ bucket: 'example-experiments', prefix: 'prod/' }),
  onExposure: (event) => {
    // The old rule: record only when the request allowed it.
    // No request around the call, as in a worker, is not a yes.
    if (request.getStore()?.analyticsAllowed !== true) return
    // userKey: only if your reports count users by another id than the one getVariation gets.
    analytics.track('exposure', { ...event, userId: request.getStore()?.userKey }) // during the move: ...withOldNames(event)
  },
})

// In the request middleware, around the code that calls getVariation:
request.run({ analyticsAllowed: true, userKey: '42' }, () => handle())
```

Call `getVariation` where the result is used, not early for every request: an exposure is recorded each time it
puts an id in an arm, so calling it early for users who never see the variation counts people who saw nothing.
Nothing is retried: an event your code loses is gone unless the user is served again. A user served again
records again, and every repeat carries the same `exposureKey`, so count unique users per
variation. If the application's own rule dropped exposures for a reason other than the request (an outage of the
tracker), do not carry that over silently: a dropped exposure cannot be recovered.

## 12. Keeping users in their arm

`openchameleon import` keeps every user in the arm they had, so a running experiment moves without stopping. Both
libraries hash the id with MurmurHash3 into 10,000 positions; the import copies the instance's `hashSeed` (`1` when
none was stored) onto each experiment and writes the bucket counts that hold the same positions as the old, inclusive,
bounds, so 50/50 becomes 5,001/4,999 ([the rule and a table](../packages/cli/README.md#seed-and-counts)). This holds
for **ids passed as text**, of at most 256 bytes. The old library gave every number the same arm
([section 4](#4-results)).

**An experiment you recreate by hand** is a new one: it draws a seed of its own, so its users are drawn fresh. Recreate
only between experiments, give it a new composite string ([section 5](#5-ids-stored-outside-the-library), choice A),
and do not pool the two. `continueFrom` keeps arms only from one OpenChameleon experiment to the next.

## 13. Operations

**Refresh.** The old library re-downloaded every registered instance's index (and the root index) every
`CHAMELEON_REFRESH_RATE` minutes, five by default. OpenChameleon refreshes every `refreshIntervalMs`, **30
seconds by default** (verified in code), each wait the interval within plus or minus 10 %. A change made
through the library or the CLI reaches every server within one interval plus the time a pass takes. If you want the old
cadence and request cost, set `refreshIntervalMs: 300_000`.

**What it costs.** At startup `create()` makes one listing of the store (every key under the prefix, 1,000
per call) and reads **every** instance document under it, eight at a time, including instances this process never
asks for; the old library loaded only the instances the code had registered. A refresh makes one listing and
reads only the documents whose version changed, so a refresh where nothing changed is one listing call and no
reads (verified in code; the S3 adapter's `ETag` is the version). [Limits and scale](limits-and-scale.md#what-the-bucket-requests-cost) has the arithmetic. Startup is measured only over a local folder: with many
instances, measure `create()` against your own bucket before the day. Give the documents a dedicated prefix or bucket, because the listing walks every
key under the prefix. A server that needs a few of many instances can name them (`create({ instances: [...] })`), and then reads only those:
[All instances, or only some](limits-and-scale.md#all-instances-or-only-some) says when that is cheaper.

**IAM.** The library never creates a bucket.

| Role                   | aws-chameleon needed                                                                       | OpenChameleon needs                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| every server           | `s3:CreateBucket`, `s3:ListBucket`, `s3:GetObject` and `s3:PutObject` (read in its source) | `s3:GetObject` on `BUCKET/PREFIX/*` and `s3:ListBucket` on `BUCKET` with an `s3:prefix` condition of `PREFIX/*` |
| the CLI and admin code | the same                                                                                   | the same, plus `s3:PutObject` on `BUCKET/PREFIX/*`                                                              |
| creating the bucket    | every server, at startup                                                                   | a separate setup role, once ([the quickstart](usage.md#1-create-the-bucket))                                    |
| `s3:DeleteObject`      | not used                                                                                   | never granted: nothing in OpenChameleon deletes                                                                 |

Before the day, [check with each role](../packages/s3/README.md#permissions) that a document that is not there answers 404 and not
403: the import reads documents that do not exist yet, and with 403 it stops. An ordinary start does not ask for them.

After the unfreeze, remove `s3:CreateBucket` and the write permission from the roles that only served users; that
is the point of the move. The S3 adapter's [permissions](../packages/s3/README.md#permissions) and `expectedBucketOwner`
option are the reference.

**Watching it.** Pass a `logger`, listen to the `error` event, and alert on `STORE_EMPTY`, `DOCUMENT_REFUSED` and `CONFIG_STALE` at least
([the usage guide](usage.md#9-watch-it-run)). The old library wrote to the console only, and its failures were
silent.

## 14. Runbooks and scripts

Runbooks and scripts that read the old bucket with the AWS CLI need the new layout in mind: one file per instance,
`<bucket>/<prefix><instance>.json`, holds every experiment, archived ones included, with its seed, splits, locales and
history. There is no root index, no `archive.json` and no file per variation; `<prefix>.openchameleon-init` is the
setup probe.

| Runbook step with the old bucket                        | Now                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `aws s3 ls s3://old/` to list instances                 | `openchameleon list` (instances, live experiment and label)                                                                           |
| read `activeExperiment` from `<instance>/index.json`    | `openchameleon list`, or `openchameleon show <instance>` (live experiment first)                                                      |
| read the experiments of an instance                     | `openchameleon show <instance>`; `--json` prints the stored document; `--state`, `--search` or a name narrow it                       |
| read `archive.json`                                     | `openchameleon show <instance>`: archived experiments come last, marked `[archived]`                                                  |
| edit `index.json` by hand to change the live experiment | `openchameleon activate`, `deactivate` or `swap`; never edit the document by hand                                                     |
| check a file before creating an experiment              | `openchameleon validate <file>`: no store, no config file, writes nothing                                                             |
| copy an older object version back to undo a change      | still works on a versioned bucket: copy the older version of `<prefix><instance>.json` back; servers pick it up at their next refresh |
| delete an instance's folder                             | deactivate, wait for every server to refresh, then delete the one file (`aws s3 rm`); see below the table                             |
| back up the instances                                   | copy the bucket's objects; a versioned bucket keeps every write                                                                       |

No command or call deletes a file. To remove an instance, deactivate its experiment, wait until every
server has refreshed (about 33 seconds with the default interval), then delete its file with your
storage tool. A store whose last file is deleted keeps serving what servers hold.

The CLI's verbs are `init`, `list`, `show`, `validate`, `create`, `update`, `activate`, `deactivate`, `archive`,
`unarchive`, `delete` and `swap`, with `--env`, `--operator` and `--yes` (a script has no terminal to confirm on,
so it passes `--yes` to `activate`, `deactivate`, `swap` and `delete`). The exit codes are 0 success, 1 refused,
2 conflict, 3 not found, 4 store unusable and 64 wrong usage. The
[CLI README](../packages/cli/README.md) has every command with its output.

**Swapping in one call.** The old way to replace the live experiment was `deactivateExperiment` then
`activateExperiment`, with a window in between in which every user got `null`. `swapExperiment` (CLI:
`openchameleon swap <instance> <from> <to>`) stops one and starts another in a single write, so no request
sees the default in between:

```sh
npx openchameleon swap paywall paywall-2026 paywall-2027 --env production --operator release-bot --yes
```

**An application's own command-line tool** that wrapped the old calls becomes a script over the static management
handle ([section 3](#3-management-code-that-called-the-instance-getter-without-a-template)), which reads one document
and starts no timer. To keep shell callers working, exit as the CLI does: 2 for `ConflictError`, 3 for `NotFoundError`,
4 for `StartupError` and `StorageError`, 1 for any other `ChameleonError`.

## 15. Moving the experiments

`openchameleon import` moves the experiments: it reads the old bucket, converts what is in it with the
[key rule](#5-ids-stored-outside-the-library) and the [overlays](#9-translations), builds each instance's document
with the library (so every rule a write meets applies) and, when you ask, writes it. The commands are in
[the one-day move](#the-day), and in [the steps for one instance](#the-steps-for-one-instance). The flags, the report, the key rule, the errors and every state are in the
[CLI README](../packages/cli/README.md#importing-an-aws-chameleon-bucket).

**What it carries.** Names (made keys; the old text is kept as the `label`), arms and payloads, the seed, the split as
bucket counts (the equal split when the old library ran one: no table, a table of another length, or one starting with
`0`), translations as overlays, the history with the old times ([section 8](#8-admin-apis-built-on-the-old-experiment-shape)),
and the state: the live experiment arrives **live**, one in `archive.json` archived, one that was stopped `stopped`, one
never activated a `draft`, except that one archived and then unarchived is `stopped` ([the exact rules](../packages/cli/README.md#state-and-history)).

**What it does not carry.** The `template` and `skipTemplateValidation` (the default comes from `--defaults`), the ids
(the name is the id; they are in the map), the variation files (they repeat what the instance index holds), any old
time the new format cannot hold, the operator of an old change, the arm of an id passed as a number or over 256 bytes,
a locale tag over 35 characters, and a locale that had texts but no finished translation, which nobody was served.

**Payload shapes.** A payload must have the shape of the default, unless your code passes its own `validate` to
`getInstance`; say so with `--custom-validate <old instance>`, and then the code must pass it or every user gets the
default.

**It writes all or nothing for live experiments.** It reads the old store's JSON a second time and compares it with the
finished documents: every live experiment keeps the same arm for every text id of 1 to 256 bytes, and every arm the same
payload for the base and every old locale tag. While any live experiment cannot be carried exactly, nothing is written
and the report says what to do. It only reads the old bucket, and a rerun never changes, stops or overwrites anything in
the new store. To change anything old first, copy the bucket to a folder on a disk that keeps upper and lower case, edit
the copy and import it with `--from-dir`; every later run then reads that copy too. Old data past a limit (a file nested
more than 100 levels deep, translations that multiply past 500,000 payload values or 1 MiB, a document over 1 MiB) is
refused by name, stops the run only when it is the live experiment, and `--skip` gets past it
([nothing by halves](../packages/cli/README.md#nothing-by-halves)).

**A store the command cannot read.** Write each experiment as an experiment file (`name`, `label`, `control`,
`variations`, `splits`, optional `locales` on each arm), `openchameleon validate` it, then
`openchameleon create <instance> <file> --env production` ([the file format](../packages/cli/README.md#validate)).
`create` writes a draft, and **those users are drawn afresh**.

## Every old call, and where it went

Every export and instance member of `aws-chameleon` 2.0.4 (read in its source), against the new library:

| aws-chameleon                                                                                                                                                                 | OpenChameleon                                                                                       | Section                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `require('aws-chameleon')` (starts a cron, checks and creates the bucket, loads the root index)                                                                               | `await OpenChameleon.create(...)`; importing does nothing; no bucket is ever created                | [1](#1-install-and-setup)                                                     |
| `getInstance(name, template, options)`                                                                                                                                        | `chameleon.getInstance(name, { default, validate? })`                                               | [1](#1-install-and-setup), [2](#2-handles-created-at-module-load-in-commonjs) |
| `getInstance(name)` with no template, for management                                                                                                                          | `chameleon.manage(name)` or `OpenChameleon.manage(name, { storage })`                               | [3](#3-management-code-that-called-the-instance-getter-without-a-template)    |
| `options.hash_seed`                                                                                                                                                           | a seed per experiment; the import copies the old value into each experiment it moves                | [12](#12-keeping-users-in-their-arm)                                          |
| `options.skip_template_validation`                                                                                                                                            | `validate`                                                                                          | [1](#1-install-and-setup)                                                     |
| `getAllInstances()` (async)                                                                                                                                                   | `chameleon.getAllInstances()` (synchronous array, as of the last refresh)                           | [3](#3-management-code-that-called-the-instance-getter-without-a-template)    |
| `getActiveInstances()` (async; read a root index that could be wrong)                                                                                                         | `chameleon.getActiveInstances()` (derived from the documents)                                       | [3](#3-management-code-that-called-the-instance-getter-without-a-template)    |
| `getAllInstancesAndMetaData()`                                                                                                                                                | gone: it always threw                                                                               | [What is gone](#what-is-gone)                                                 |
| `deleteInstance()` (a stub, not exported)                                                                                                                                     | gone: delete the instance's file with your storage tool                                             | [14](#14-runbooks-and-scripts)                                                |
| `backupInstance()` (did not exist)                                                                                                                                            | gone: copy the bucket's objects; a versioned bucket keeps every write                               | [14](#14-runbooks-and-scripts)                                                |
| `instance.getVariation(id, options, experiment, variation)`                                                                                                                   | `instance.getVariation(id, { locale?, force? })`                                                    | [4](#4-results)                                                               |
| `instance.createExperiment(experiment, control, variations, splits)`                                                                                                          | the same order: `createExperiment(spec, control, variations, splits, { operator?, continueFrom? })` | [7](#7-writes-and-errors)                                                     |
| `instance.activateExperiment(e)`, `deactivateExperiment(e)`                                                                                                                   | the same, with `{ name }` and `{ operator? }`; plus `swapExperiment`                                | [7](#7-writes-and-errors), [14](#14-runbooks-and-scripts)                     |
| `instance.archiveExperiment(e)`, `unarchiveExperiment(e)`                                                                                                                     | the same; archiving the live one is refused; unarchiving gives `stopped`                            | [7](#7-writes-and-errors)                                                     |
| `instance.deleteExperiment(e)` (a stub)                                                                                                                                       | works, for archived experiments                                                                     | [7](#7-writes-and-errors)                                                     |
| `instance.getAllExperiments()` (async; `{ template, activeExperiment, experiments }`)                                                                                         | synchronous array of experiments                                                                    | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `instance.getAllArchivedExperiments()` (async; `{ template, experiments }`)                                                                                                   | `Promise` of an array; reads the store now                                                          | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `instance.getActiveExperiment()` (async; null when none)                                                                                                                      | synchronous; the experiment or `null`                                                               | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `instance.getActiveExperimentVariations()` (a stub)                                                                                                                           | gone: `getActiveExperiment()` has the arms                                                          | [What is gone](#what-is-gone)                                                 |
| `upsertTranslationsForVariation`, `removeTranslationsForVariation`, `getTranslationsMapForVariation`, `getAvailableTranslationsLocalesForVariation`, `getTranslatedVariation` | locale overlays on an arm through `createExperiment` and `updateExperiment`                         | [9](#9-translations)                                                          |
| `translate:` key prefix                                                                                                                                                       | gone: write the overlay in the payload's shape                                                      | [9](#9-translations)                                                          |
| `instance.isInitialized`, `reinitializeMainIndex()`                                                                                                                           | gone: await `create()`; set `refreshIntervalMs` (there is no call that forces a reload)             | [2](#2-handles-created-at-module-load-in-commonjs)                            |
| `instance.instanceName`                                                                                                                                                       | `instance.name`                                                                                     | [4](#4-results)                                                               |
| `instance.mainIndex`, `instance.archiveIndex` (internal state)                                                                                                                | gone: use the listings                                                                              | [8](#8-admin-apis-built-on-the-old-experiment-shape)                          |
| `CHAMELEON_S3_BUCKET_NAME`, `CHAMELEON_REFRESH_RATE`                                                                                                                          | `create()` options                                                                                  | [1](#1-install-and-setup)                                                     |
| the bucket layout                                                                                                                                                             | one document per instance                                                                           | [14](#14-runbooks-and-scripts)                                                |
| a 10-experiment limit per instance                                                                                                                                            | no count limit; a 1 MiB document ceiling by default                                                 | [7](#7-writes-and-errors), [13](#13-operations)                               |
| no exposure record                                                                                                                                                            | `onExposure`                                                                                        | [11](#11-exposure)                                                            |

## What is gone

What has no replacement never worked, was a stub, or was a flaw: `getAllInstancesAndMetaData()`, which always threw;
`getActiveExperimentVariations()` and the old `deleteExperiment()`, which did nothing; the per-instance `hash_seed`,
which held every user in the same position in every experiment of an instance and silently re-drew everyone when
changed; the silent equal split for invalid splits; the 10-experiment cap; the refusal of `0`, `false` and `""` as
payloads; the bucket created at import; and the `null` that meant five different things.

The library computes no statistics and keeps no counts (you join the exposures to your analytics; analysis is planned
as a separate, later package), and there is no visual editor or heatmap.

## What was run

Verified by running the built packages (`openchameleon` and `@openchameleon/s3`, both through their CommonJS
builds) with the file adapter on a temporary folder: that a top-level `index.json` makes `create()` reject with
`INVALID_DOCUMENT`; that the CommonJS build of each package loads and that `s3()` builds an adapter without
touching the network; the error code of each write refusal marked "run" in [section 7](#7-writes-and-errors); that
`locale: null` and the id `0` are accepted; that `data` is frozen at every depth and a write to it is silently
ignored in a sloppy-mode file; that `AsyncLocalStorage` reaches `onExposure`; that adding a locale to one arm of a
live experiment is refused with `LOCALES_INCOMPLETE` and to every arm in one call is accepted as a new revision;
that `swapExperiment` writes a `swap` entry with `with` on both experiments, and `deactivatedAt` and `activatedAt`
come out equal. Also run, on a made-up old store in a folder, with the file adapter in place of S3: the `list`,
`init` and `import` commands of [the one-day move](#the-one-day-move) (with `--from-dir`), the name mapping and
the step 3 comparison, and the old library's own bucketing function, to make the old answers. **The one-day move was rehearsed once**, by an engineer following this page, on a made-up application with four instances and 5,000 users,
with `aws-chameleon` 2.0.4 itself as the old side and folders in place of both buckets: every user with a text id kept their arm through a rolling deploy and a rollback.
The commands of the day were also run once **over S3**, against a MinIO server: `init`, the dry run,
the import, `list` and the first `import` again. Of 4,000 saved answers of the old library none was in another arm, the old bucket was unchanged, and
a change made with the command line reached a running library within its one-second refresh interval.
On 2026-12-28 a first-time reader of this guide moved a second made-up application, CommonJS with a worker and admin pages, to the published 0.3.0, against a
local stand-in for S3: 3,000 saved answers of the old library, no difference in arm or payload. The server ended with an error when the store was down or a document
was broken, and [an emergency stop](#stopping-an-experiment-during-the-freeze) was tried in both orders.
**Not run:** AWS S3 itself, and its permissions.
