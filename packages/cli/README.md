# @openchameleon/cli

The command-line tool for [`openchameleon`](https://github.com/openchameleon/openchameleon): look at your
experiments, create and change them, and check an experiment file before you create it, from a
terminal, a script or a CI job.

**Status:** released on npm. `list`, `show`, `explain` and `validate` read; `init`, `create`, `update`,
`activate`, `deactivate`, `archive`, `unarchive`, `delete` and `swap` change things; `import` moves
an `aws-chameleon` bucket over (a dry run unless you ask it to write). Install it from npm.

## Install

```sh
npm install --save-dev @openchameleon/cli
npx openchameleon --help
```

The package ships one executable, `openchameleon`, with two dependencies: `openchameleon` and
`@openchameleon/s3`. There is no command-line framework.

## Table of contents

- [Requirements](#requirements)
- [Configuration](#configuration)
- [Commands](#commands)
- [Changing experiments](#changing-experiments)
- [Importing an aws-chameleon bucket](#importing-an-aws-chameleon-bucket)
- [Output](#output)
- [Exit codes](#exit-codes)
- [Credentials and permissions](#credentials-and-permissions)
- [S3-compatible stores](#s3-compatible-stores)
- [Use from code](#use-from-code)
- [How it works](#how-it-works)
- [License](#license)

## Requirements

Node.js 22 or later, and an S3 bucket that holds your experiment documents (the bucket is created
once, by you, with your own tools). The CLI never creates or deletes a bucket or a file. What it
writes is objects it puts into your bucket: `create`, `update`, `activate`, `deactivate`, `archive`,
`unarchive`, `swap` and `delete` rewrite an instance's document (`create` makes the document when
the instance has none yet, and `delete` removes one archived experiment from inside its document,
not a file), `init` writes one small probe object, `.openchameleon-init`, under your prefix, and
`import --apply` creates or adds to instance documents. The read commands, and `import` without
`--apply`, write nothing to any store (`--map` writes its two local files, on a dry run too); `import` never changes or deletes an object it reads from the old bucket, and writes only
through the store you point it at, which can be the same bucket under another prefix.

## Configuration

The CLI reads `openchameleon.config.json` in the current folder, or the file `--config <path>` names.
It is JSON only, so the CLI never runs your code. Each environment says where one set of documents
lives:

```json
{
  "environments": {
    "dev": { "bucket": "exp-dev", "region": "us-east-1" },
    "production": { "bucket": "exp-prod", "region": "us-east-1", "prefix": "app/" },
    "local": { "bucket": "exp", "endpoint": "http://localhost:9000" }
  }
}
```

| Field      | Meaning                                                                               |
| ---------- | ------------------------------------------------------------------------------------- |
| `bucket`   | Required. The bucket that holds the documents.                                        |
| `prefix`   | Where in the bucket they live. `app` and `app/` mean the same. Default: the root.     |
| `region`   | The bucket's region. Default: the AWS SDK's own choice (the environment or profile).  |
| `endpoint` | The URL of an S3-compatible store. See [S3-compatible stores](#s3-compatible-stores). |

- **`--env <name>`** picks an environment. With more than one environment in the file every command
  needs it, and the error lists the names; with one, it is not needed. There is no default
  environment to forget.
- **No file:** `--bucket`, `--endpoint` and `--prefix` are enough for a one-off command or a CI job:
  `openchameleon list --bucket exp-prod --prefix app/`. With a file, the same flags override the
  chosen environment's fields.
- **Credentials are never read from this file.** A field that looks like a credential (`accessKeyId`,
  `secretAccessKey`, `sessionToken`, `password`, `token`, `credentials` and the like, at any depth)
  makes the CLI refuse the file, name the field, and exit with code 64. The value is never printed.
  An unknown field is refused too, so a typo does not pass silently.

## Commands

| Command                                               | Does                                                                                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openchameleon init`                                  | run once at setup: checks the store is reachable and honours conditional writes                                                                    |
| `openchameleon list`                                  | the instances in the store, each with its live experiment, split, since when, who by and label                                                     |
| `openchameleon show <instance> [experiment]`          | the experiments of one instance, live first and archived last, or one by name; `--state` and `--search` filter                                     |
| `openchameleon explain <instance> <id>`               | which arm an id gets, recording nothing                                                                                                            |
| `openchameleon validate <file>`                       | the checks `create` makes on an experiment file, writing nothing (needs no config file and no store)                                               |
| `openchameleon create <instance> <file>`              | creates a draft experiment from an experiment file                                                                                                 |
| `openchameleon update <instance> <experiment> [file]` | fixes payloads or locale overlays as a new revision (a file), or changes the label and notes alone (`--label`, `--note`, `--clear-notes`, no file) |
| `openchameleon activate <instance> <experiment>`      | makes a draft or stopped experiment live                                                                                                           |
| `openchameleon deactivate <instance> <experiment>`    | stops the live experiment; users get the default                                                                                                   |
| `openchameleon archive <instance> <experiment>`       | archives a draft or stopped experiment                                                                                                             |
| `openchameleon unarchive <instance> <experiment>`     | brings an archived experiment back as stopped                                                                                                      |
| `openchameleon delete <instance> <experiment>`        | removes an archived experiment, its history included, from the instance's document (the file stays)                                                |
| `openchameleon swap <instance> <from> <to>`           | stops the live experiment and makes another live in one write, so there is no moment with no experiment                                            |
| `openchameleon import --from-bucket <old>`            | moves an `aws-chameleon` bucket over: a dry run that reports what would be created, or with `--apply` creates it                                   |

Global options: `--config <path>`, `--env <name>`, `--bucket <name>`, `--endpoint <url>`,
`--prefix <path>`, `--operator <name>`, `--yes`, `--json`, `-h`/`--help` and `-v`/`--version`; and
`--label <text>` and `--clear-notes`, which only `update` takes, `--note <key=value>`, which `create` and `update` take
([below](#notes)), `--state <state>` and `--search <text>`, which only `show` takes
([below](#show)), `--default <file.json>`, which `validate`, `create`, `update` and `explain` take
([below](#checking-against-your-codes-default)), and the flags only `import` takes
([below](#importing-an-aws-chameleon-bucket)). `--operator` is the name recorded in an experiment's
history by every command that changes one ([below](#who-made-a-change)), and `--yes` skips the confirmation of a change that needs
one; the read commands accept both and ignore them.

There is no `delete-instance`: no command deletes a file, so the credentials the CLI uses never need
delete permission. To remove an instance, deactivate its experiment, wait until every server has
refreshed (about 33 seconds with the default interval), then delete its file with your storage tool
(`aws s3 rm s3://exp-prod/app/paywall.json`). A store whose last file is deleted keeps serving what
servers hold; where other files remain, code that still asks for the instance serves its default. The
`delete` command removes one archived experiment from inside its instance's document, in one write.

### list

```sh
$ openchameleon list --env production
instance    live experiment  split                         live since            by     label
checkout    -
onboarding  steps            control 50%, three-steps 50%  2026-11-02 10:00 UTC  -
paywall     paywall-2026     control 50%, slideshow 50%    2026-11-02 10:00 UTC  alice  Paywall test, 2026
```

`list` lists the bucket once, then reads each instance's document. A `-` means the instance has no
live experiment. `live since` is when it last became live (by `activate` or `swap`), to the minute, and `by` is
the operator of that change, `-` when none was recorded. A document that cannot be used (invalid, or in another format version than this one
reads) is shown as `! CODE` in the table, its message is printed beneath the table (cut at 320
characters), the other instances are still listed, and the exit code is the most severe of the
failing rows: the highest, so 4 (store unusable) beats 3, 2 and 1.

```sh
$ openchameleon list --env production
instance    live experiment     split                       live since            by     label
checkout    -
onboarding  ! INVALID_DOCUMENT
paywall     paywall-2026        control 50%, slideshow 50%  2026-11-02 10:00 UTC  alice  Paywall test, 2026

could not be read:
  onboarding: the document of instance 'onboarding' is invalid: a variation name breaks the name grammar
```

With `--json`, a live experiment is `{ "name", "label"?, "notes"?, "arms", "activatedAt", "activatedBy"? }`: each arm's
name with its share in percent, control first, the full time it was last made live, and `activatedBy` only when
an operator was recorded. A failing row stays in `instances`, with its
error beside its name, and the exit code is the same. This is not the top-level `{"error": ...}` of a command
that fails as a whole:

```json
{
  "instances": [
    {
      "name": "onboarding",
      "live": null,
      "error": { "code": "INVALID_DOCUMENT", "message": "..." }
    },
    {
      "name": "paywall",
      "live": {
        "name": "paywall-2026",
        "label": "Paywall test, 2026",
        "arms": [
          { "name": "control", "split": 50 },
          { "name": "slideshow", "split": 50 }
        ],
        "activatedAt": "2026-11-02T10:00:00.000Z",
        "activatedBy": "alice"
      }
    }
  ]
}
```

A store that cannot be listed at all (unreachable, access refused, or an answer that is not an S3
listing, such as a web page from a wrong endpoint) is the top-level error and exit 4.

### show

```sh
$ openchameleon show paywall --env production
paywall: 2 experiments

paywall-2026  [live]  Paywall test, 2026
  revision 1 · unit user · continues paywall-2025
  splits: control 50% · slideshow 50%
  created 2026-11-01T10:00:00.000Z · updated 2026-11-02T10:00:00.000Z · activated 2026-11-02T10:00:00.000Z · deactivated never
  history:
    2026-11-01T10:00:00.000Z  create  revision 1
    2026-11-02T10:00:00.000Z  activate  revision 1  by alice

paywall-2025  [archived]
  revision 1 · unit user
  splits: control 50% · classic 50%
  created 2026-02-01T10:00:00.000Z · updated 2026-03-01T10:00:00.000Z · activated 2026-02-02T10:00:00.000Z · deactivated 2026-02-20T10:00:00.000Z · archived 2026-03-01T10:00:00.000Z
  history:
    2026-02-01T10:00:00.000Z  create  revision 1
    2026-02-02T10:00:00.000Z  activate  revision 1
    2026-02-20T10:00:00.000Z  deactivate  revision 1
    2026-03-01T10:00:00.000Z  archive  revision 1
```

```sh
$ openchameleon show paywall --state live --search paywall --env production
paywall: 1 experiment

paywall-2026  [live]  Paywall test, 2026
  ...
$ openchameleon show paywall paywall-2025 --env production
paywall: 1 experiment

paywall-2025  [archived]
  ...
```

`--state <live|draft|stopped|archived>` keeps only the experiments in that state, and
`--search <text>` keeps those whose name or label contains the text, ignoring case (a plain lowercase match: no Unicode case folding, so `ß` and
`SS` differ, and a character printed as `?` is matched as stored). Give both and an
experiment must match both. Nothing matching is not an error: it prints `paywall: 0 experiments` and
exits 0. Any other state exits 64 and names the four. With an experiment name, `show` prints that
experiment only (archived ones included); a name the instance does not hold exits 3 and lists the
instance's experiment names (the first 20, then how many more). A name cannot be combined with `--state` or `--search` (exit 64).

Each experiment shows its name, state (`draft`, `live`, `stopped` or `archived`), label, revision,
unit, splits per arm, times, notes and full history. The live experiment comes first; archived ones come
last and carry the `[archived]` mark. `openchameleon show paywall --json` prints the stored
document itself, formatted over several lines (documents are stored compact). With an experiment
name, `--state` or `--search`, `--json` prints the same document with only its `experiments` list
narrowed to the matches (empty when none match), so a script parses one shape. `show` reads the
document once, so everything it prints comes from one version.

An instance with no document exits with code 3. An instance name must be 1 to 64 characters of
lowercase letters, digits, `_` and `-`.

### Checking against your code's default

A server refuses a stored payload that does not have the shape of the `default` your code passes to
`getInstance`, and the user gets the default. The command line does not see your code, so give it that
value as a JSON file, holding exactly what the code passes, one instance to a file:

```json
{ "layout": "classic" }
```

In `wrong.json` the arm `slideshow` has the number `3` for `layout`; in `wrong-es.json` its `es` overlay has a list
there.

```sh
$ openchameleon validate wrong.json --default default.json
error: arm 'slideshow' does not match the shape of the default: at 'layout' the default has text and the payload has a number. Nothing was written (INVALID_PAYLOAD)

$ openchameleon validate wrong-es.json --default default.json
error: arm 'slideshow' locale es does not match the shape of the default: at 'layout' the default has text and the payload has an array. Nothing was written (INVALID_PAYLOAD)
```

`validate`, `create` and `update` with a file exit 1 and write nothing. The library's own check decides,
on a copy in memory; the message names the arm, the locale if any, the path and the two kinds, never a value.
`update` checks the arms its file holds, not the ones it leaves as they are. Without the flag, `create`, and an `update` that
changes a payload, write as asked and say on standard error
`note: the payload was not checked against your code's default: give --default <file.json>`.
If your code passes its own `validate` function to `getInstance`, the command line cannot run it, so it cannot
check your payloads.

`import` takes `--defaults` instead, one file for many instances
([below](#the-defaults-file)); either flag in the other's place is wrong usage (64).

### explain

Which arm does this id get? `explain` answers with the library's own `getVariation` on a copy of the
document in memory, with no `onExposure` (your server's function, called when a user is put in a variation and
shown it): nothing is recorded and nothing is written.

```sh
$ openchameleon explain paywall user-42 --env production
experiment   paywall-2026, live since 2026-11-02 10:00 UTC
unit         user
split        control 50%, slideshow 50%
arm          slideshow
not checked: whether servers accept the arm's payload (the instance default or its validate lives in your code)

$ openchameleon explain checkout user-42 --env production
experiment   none is live: the user gets the default

$ openchameleon explain paywall "" --env production
experiment   paywall-2026, live since 2026-11-02 10:00 UTC
unit         user
split        control 50%, slideshow 50%
arm          none: the library refuses this id (empty, over 256 bytes or not well-formed text), so the user gets the default
```

With [`--default`](#checking-against-your-codes-default), the last line says what a server with that default does:

```sh
$ openchameleon explain paywall user-42 --default default.json
experiment   paywall-2026, live since 2026-12-26 05:16 UTC
unit         user
split        control 50%, slideshow 50%
arm          control
refused      a server does not serve this experiment, so the user gets the default: arm 'slideshow' does not match the shape of the default: at 'layout' the default has text and the payload has a number

$ openchameleon explain checkout2 user-42 --default default.json
experiment   paywall-2026, live since 2026-12-26 05:16 UTC
unit         user
split        control 50%, slideshow 50%
arm          slideshow
checked      a server serves this arm with this default (locales are not looked at)
```

One arm that does not fit stops the whole experiment, so the arm named may not be the one at fault. A locale
that does not fit only makes a server drop that language; `explain` takes no locale, so check locales with
`validate`, `create` or `update`.

```sh
$ openchameleon explain paywall user-42 --json --env production
{
  "instance": "paywall",
  "experiment": {
    "name": "paywall-2026",
    "unit": "user",
    "activatedAt": "2026-11-02T10:00:00.000Z",
    "arms": [
      {
        "name": "control",
        "split": 50
      },
      {
        "name": "slideshow",
        "split": 50
      }
    ]
  },
  "variation": "slideshow",
  "reason": "ASSIGNED"
}
```

| `reason`             | Means                                                           | Exit |
| -------------------- | --------------------------------------------------------------- | ---- |
| `ASSIGNED`           | the id is in `variation`                                        | 0    |
| `NO_LIVE_EXPERIMENT` | nothing is live: the user gets the default                      | 0    |
| `INVALID_ID`         | the library refuses the id, live experiment or not: the default | 1    |
| `INVALID_PAYLOAD`    | with `--default`, a server refuses a payload: the default       | 1    |

An instance with no document exits 3, as for `show`. The payload is never printed. The id is not printed when
it is given as the id; an instance name is. Without `--default` a server can
still serve the default for the arm named here: it does so when the payload does not fit the default in your
code. The id is taken as text. Code that passes a number gets the same arm as its
digits, except for a number that is not a whole number up to 9,007,199,254,740,991 in size: servers refuse that
one, and `explain` cannot tell. An id that starts with `-` goes after `--`
(`openchameleon explain paywall --env production -- -user`); without the `--` it reads as an unknown option,
which `explain` reports without its text. An id typed on a command line stays in your shell's
history and can show in the list of processes, so use a test account where that matters.

### validate

```sh
$ openchameleon validate experiment.json
ok: 'paywall-2026' passes every check create makes on a file
not checked: the payload shape (the instance default or its validate lives in your code)
```

`validate` reads one JSON file and runs the library's own `create` against a throwaway store in
memory, so it applies exactly the rules `create` applies and writes nothing anywhere. The file:

```json
{
  "name": "paywall-2026",
  "label": "Paywall test, 2026",
  "unit": "user",
  "control": {
    "name": "control",
    "data": { "layout": "classic" },
    "locales": { "es": { "layout": "clásico" } }
  },
  "variations": [
    {
      "name": "slideshow",
      "data": { "layout": "slideshow" },
      "locales": { "es": { "layout": "presentación" } }
    }
  ],
  "continueFrom": "paywall-2025"
}
```

`name`, `control` and `variations` are required; `label`, [`notes`](#notes), `unit` and `continueFrom` are optional. Each
arm is `{ "name", "data", "locales"? }`. `splits` are whole-number percentages, control first, adding
up to 100, and are required unless the file has `continueFrom`. A file with `continueFrom` leaves them
out: the split is copied from the earlier experiment, and giving both is refused
(`CONTINUE_FROM_MISMATCH`). A field it does not know is refused.

Two things it cannot check, and says so: a payload's shape, unless you give
[`--default`](#checking-against-your-codes-default) (the default or the `validate` function lives in your
app's code), and, when the file has `continueFrom`, that the arm names and unit match the earlier experiment (that experiment lives in
an instance `validate` is not given; `create` compares them there). A file you write in YAML can be
converted first: `yq -o json experiment.yml > experiment.json`.

## Changing experiments

Every change reads the instance's current document, applies the library's own rule for it, and
writes it back only if nobody else wrote in between. Nothing is checked by the CLI itself beyond the
shape of the files it reads, so a change the library refuses (for example activating while another
experiment is live) is refused here with the library's code and exit code 1.

### Who made a change

A command that changes an experiment records an operator in its history: `--operator <name>`, or the
`OPENCHAMELEON_OPERATOR` environment variable when the flag is not given. The flag wins; an empty or blank
variable counts as not set; a value the library refuses is refused from either. The CLI never guesses a name from
your system account. With neither, the write goes ahead and one line on standard error says so (printed before the result, which is
on standard output):

```sh
$ openchameleon archive checkout one-page --env production
note: the history will not name anybody: give --operator <name> or set OPENCHAMELEON_OPERATOR
archive 'one-page' in 'checkout': done
  state: "draft" -> "archived"
```

`delete` removes the history with the experiment, so it says nothing. `import` records no operator, since the
history it writes is the old store's, and says nothing.

### init

```sh
$ openchameleon init --env production
ok: the store is reachable and honours conditional writes
.openchameleon-init was written and stays in the store (nothing in OpenChameleon needs delete permission)
no instance document was touched
```

Run `init` once, after you create the bucket and before anything writes to it. It checks that the
store can be reached and runs the stale-write probe: it writes its own object, `.openchameleon-init`
(under your prefix), updates it, then tries to write with the version it just replaced, which a store
that honours conditional writes must refuse. This is the only way to find out that a store ignores
the condition, and a store that does would let two people overwrite each other's changes without a
word. The probe writes only that one object and never an instance document, so even a store that
fails it loses nothing. The object stays: removing it would need delete permission. Running `init`
again is safe. A store that fails the probe exits with code 4 and says it does not honour
conditional writes; a store that refuses access or cannot be reached exits 4 with its own code.

### create

```sh
$ openchameleon create paywall experiment.json --env production --operator alice --default default.json
create 'paywall-2026' in 'paywall': done
  experiment: null -> {"name":"paywall-2026","state":"draft","splits":[50,50],"arms":["control","slideshow"]}
```

`create` reads the experiment file described under [validate](#validate) and writes the experiment
as a draft. Nothing is live until you `activate` it, so `create` asks for no confirmation. Run
`validate` first to see every rule it will face. A document that does not exist yet is created by
the first `create`.

### update

```sh
$ openchameleon update paywall paywall-2026 fix.json --env production --yes --default default.json
update 'paywall-2026' in 'paywall': done
  variations.slideshow: {"name":"slideshow","data":{"layout":"slideshow"},"locales":{}} -> {"name":"slideshow","data":{"layout":"carousel"},"locales":{}}
  the experiment is live: users get the change as servers refresh, and it adds a revision

$ openchameleon update paywall paywall-2026 --label "Paywall test, second round" --env production
```

With a file, `update` fixes payloads or locale overlays as a new revision. The file holds any of
`{ "control"?, "variations"?, "splits"? }` (arms as in the experiment file; variations are matched by
name, and only those named change). Splits change only for a draft that was never live. On a live
experiment a file change asks for a yes first (the example above skips it with `--yes`; see
[Confirmations](#confirmations)). With
`--label <text>` and no file, only the label changes: there is no new revision and no confirmation.
Give a file or the flags (`--label`, `--note`, `--clear-notes`), not both. A change that leaves the experiment as it is says
`nothing to change` and writes nothing.

### Notes

Short texts about an experiment, for people and admin tools. They are never used when serving.

```sh
$ openchameleon update paywall paywall-2026 --note goal="More trials started" --note owner=growth --env production
update 'paywall-2026' in 'paywall': done
  notes: null -> {"goal":"More trials started","owner":"growth"}
```

`--note key=value` is split at the first `=` and may be repeated; a key given twice is refused (exit 64). On `update`
the notes given **replace all** of them, and `update --clear-notes` removes them. On `create` give them with `--note`
or as `"notes": { "key": "text" }` in the experiment file, not both (exit 64). Neither adds a revision nor asks for a
yes. The limits are the library's ([Notes on an experiment](../openchameleon/README.md#notes-on-an-experiment)): a
refused note exits 1 with `INVALID_NAME` (`INVALID_PAYLOAD` for the keys `constructor`, `prototype` and `__proto__`), and
the message does not show it. `show` prints them under the experiment,
with unsafe characters as `?` and further lines indented; `show --json` and `list --json` have them as text.

**Before the first change of a note, be sure that you will not go back to 0.3.x: removing the notes does not undo it.
Move every server and every tool to 0.4.0 first.**
[What 0.3.x does with notes](../openchameleon/README.md#notes-on-an-experiment).

### activate, deactivate, archive, unarchive and delete

```sh
$ openchameleon activate paywall paywall-2026 --yes
activate 'paywall-2026' in 'paywall': done
  state: "draft" -> "live"
  it makes the experiment live: servers start assigning users to it
```

Each takes `<instance> <experiment>`. `activate` refuses while another experiment of the instance is
live. `deactivate` stops the live experiment. `archive` takes a draft or stopped experiment out of
the way; `unarchive` brings it back as stopped; `delete` removes an archived experiment and its
history from the document, and cannot be undone.

### swap

```sh
$ openchameleon swap paywall paywall-2026 paywall-2027 --yes
swap 'paywall-2026' for 'paywall-2027' in 'paywall': done
  paywall-2026.state: "live" -> "stopped"
  paywall-2027.state: "stopped" -> "live"
  it stops the live experiment and makes another live: users move to 'paywall-2027' with no gap
```

`swap <instance> <from> <to>` stops the live experiment `from` and makes `to` live in one write, so
no request sees the default in between.

### Confirmations

A change that affects a live experiment, or deletes anything, shows what will change and asks first:

| Asks for a yes                                                                   | Does not ask                                                                             |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `activate`, `deactivate`, `swap`, `delete`                                       | `create`, `archive`, `unarchive`                                                         |
| `update` with a file, when the experiment is live and the file changes something | `update` of a draft or stopped experiment, `update --label`, `--note` or `--clear-notes` |

```sh
$ openchameleon deactivate paywall paywall-2026 --env production
deactivate 'paywall-2026' in 'paywall'
  state: "live" -> "stopped"
  it stops a live experiment: users get the default
Apply this change? [y/N] y
deactivate 'paywall-2026' in 'paywall': done
...
```

`y` or `yes` (any case) applies it; anything else, including just Enter, does not: the command
writes nothing and exits 1 with code `DECLINED`. The diff and the question go to standard error, so
standard output stays the result.

**What you are shown is what is applied.** The command reads the instance's document once. The diff,
the library's checks and the write all work on that one copy, and the write goes to the store only
if the stored document is still exactly that version. If someone else changes the document before you
answer, nothing is applied unseen:

- **In a terminal**, when you answer yes the CLI first asks the store whether the document is still
  the one you were shown. If it changed, it says so, shows the new diff and asks again.
- **With `--yes`, `--json` or no terminal** there is no question to ask again, so the write itself
  loses: the command writes nothing and exits 2 with `CONFLICT`. Run it again.

There is no gap: the write names the version you were shown (the library's `expectedVersion`). A change
that lands after that last check, even just before the write, makes the write lose with `CONFLICT`
(exit 2, nothing applied) instead of asking again; no one's update is lost, because a write made
against a version that is no longer the current one is refused. The library's own rules apply on top, as always: for
example, a live experiment's splits cannot change, whatever you answer.

A change that needs a yes is first tried on an in-memory copy of the document with the library's own
calls, before you are asked. One the library would refuse (`activate` while another experiment is
live, `delete` of an experiment that is not archived, a live `update` that changes splits) is
reported at once with the library's code and exit 1, without a question, and nothing is written.

- **`--yes`** skips the question. Use it in scripts. The write is still conditional on the version
  the command read.
- **No terminal** (standard input or standard error is not a terminal, as in CI or a pipe) and no
  `--yes`: the command refuses, writes nothing, prints the diff on standard error and exits 1 with
  code `CONFIRMATION_REQUIRED`. It never goes ahead without a yes.
- **`--json`** never asks. Without `--yes` it refuses the same way, and the error carries the diff
  under `change`; with `--yes` it applies the change and the result carries the same `change`.

A short value is shown whole on its line. A long one is shown only where it differs: one line per
changed place, named by its path (`control.data.items[4321]: "x" -> "y"`), with each side cut around
the first difference so the part that changed is always on the line (the first 20 places are
listed, then a count). `--json` carries every value whole.

```json
{
  "error": {
    "code": "CONFIRMATION_REQUIRED",
    "message": "this change needs a yes and --json never asks: run it again with --yes. Nothing was written",
    "exitCode": 1,
    "change": {
      "summary": "deactivate 'paywall-2026' in 'paywall'",
      "differences": [{ "field": "state", "before": "live", "after": "stopped" }],
      "needsConfirmation": true,
      "reason": "it stops a live experiment: users get the default"
    }
  }
}
```

A successful write with `--json` prints `{ "ok": true, "action", "instance", "experiment" (or
"from" and "to" for `swap`), "change" }`, where `experiment` is the experiment as it is now.

## Importing an aws-chameleon bucket

`import` reads a bucket the earlier `aws-chameleon` library kept, converts what is in it and, when you
ask, creates the new documents. It is a dry run unless you pass `--apply`. The library itself never reads
old data; this command does, once, and only to read.

**Every user keeps their arm.** A live experiment arrives live, with the old seed and bucket counts that put each text
id where `aws-chameleon` put it. When that cannot be done exactly for any live experiment, nothing at all is written.

**Running it again never changes, stops or overwrites anything.** It adds what the store does not have yet, and tells
you what differs.

### The day, step by step

One release swaps the libraries. Follow the [migration guide](../../guide/migrating-from-aws-chameleon.md#the-one-day-move):
what to do before the day, what each step must show, the check with your own code and rolling back. These are its
commands for the import. `production` stands for your environment, and `live-2026-01-15/` for a prefix that has never
been written; [`defaults.json`](#the-defaults-file) and [`ids.txt`](#checking-with-your-own-ids) are described below.

```sh
openchameleon list --env production --prefix live-2026-01-15/
openchameleon init --env production --prefix live-2026-01-15/
openchameleon import --from-bucket old-experiments --env production --prefix live-2026-01-15/ --defaults defaults.json --check-ids ids.txt
openchameleon import --from-bucket old-experiments --env production --prefix live-2026-01-15/ --defaults defaults.json --check-ids ids.txt --map migration --apply
openchameleon list --env production --prefix live-2026-01-15/
```

If you changed anything in a copy of the old bucket, every later run reads that copy: give `--from-dir` with it in place
of `--from-bucket` and `--from-prefix`. With `--only`, give the same `--map`: it takes the folder and keeps the bucket
as its source.

```text
  old bucket (read only)                                          your store (the usual flags)
  <prefix>/<instance>/index.json   ─┐                          ┌─ <prefix>/<instance>.json
  <prefix>/<instance>/archive.json ─┼─► convert ─► validate ─► report ──(--apply, create only)──► new documents
  --defaults <file> ────────────────┘   with the        with the     └─► --map <path>.json and .csv
  --check-ids <file> ───────────────────────────────────library ──► old arm against new arm, id by id
                                        key rule
```

```sh
openchameleon import --from-bucket old-experiments --from-prefix prod/ --env production --defaults defaults.json --map migration --apply
```

| Flag                               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--from-bucket <name>`             | The old bucket. Give this or `--from-dir`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `--from-prefix <path>`             | Where in the old bucket the instance folders are. Default: the root.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--from-region <name>`             | The old bucket's region. Default: the AWS SDK's choice.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--from-endpoint <url>`            | An S3-compatible store that holds the old data (the same rules as `--endpoint`).                                                                                                                                                                                                                                                                                                                                                                                     |
| `--from-dir <folder>`              | A local copy of the old bucket, made with `aws s3 sync s3://old-experiments/prod/ ./old`. Instead of `--from-bucket`; the folder is read only.                                                                                                                                                                                                                                                                                                                       |
| `--defaults <file>`                | A JSON object: old instance name to the value your app served when `getVariation` returned `null`. See below.                                                                                                                                                                                                                                                                                                                                                        |
| `--map <path>`                     | Write the map of old names to new, as `<path>.json` and `<path>.csv`. A trailing `.json` or `.csv` on the path is dropped. With `--only`, add to the map that is there.                                                                                                                                                                                                                                                                                              |
| `--apply`                          | Create the documents. Without it nothing is written anywhere.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--only <old instance>`            | Move only this instance, by the exact name of its folder in the old store. Repeatable. A name the old store does not have is a usage error. See [One instance at a time](#one-instance-at-a-time).                                                                                                                                                                                                                                                                   |
| `--skip <what>`                    | Leave out on purpose an instance (`<old instance>`, with every record in it), one experiment (`<old instance>/<old name-id>`), or a path of `--from-dir` that is not read. The exact name of an instance always means the instance. Of a `name-id` filed in both `index.json` and `archive.json`, only the archived copy is left out. Repeatable. A value that names nothing in the old store, or two experiments (an instance name may hold `/`), is a usage error. |
| `--custom-validate <old instance>` | Your code passes its own `validate` to `getInstance` for this instance, so payloads need not have the shape of the default. Repeatable. The code **must** then pass `validate`, or every user gets the default. A name the old store does not have is a usage error.                                                                                                                                                                                                 |
| `--check-ids <file>`               | A file with one id per line (blank lines ignored). Compare, for every live experiment, the arm and payloads of the old library with those of the new one ([below](#checking-with-your-own-ids)).                                                                                                                                                                                                                                                                     |
| the usual store flags              | `--config`, `--env`, `--bucket`, `--prefix`, `--endpoint` say where the new documents go, as for every other command. `--operator` records nothing here: the import makes no change of its own.                                                                                                                                                                                                                                                                      |

The old bucket is opened so that a write to it cannot be expressed: the code that reads it can list and read
objects and has no write call. The credentials for it need `s3:GetObject` and `s3:ListBucket`. The store the
documents go to needs what the other commands that change experiments need, plus read, since a dry run reads
the documents already there to tell you what would be refused.

### One instance at a time

`--only` moves some instances now and leaves the others for later. The [migration
guide](../../guide/migrating-from-aws-chameleon.md#moving-one-instance-at-a-time) says how to run both libraries meanwhile.

```sh
openchameleon import --from-bucket old-experiments --env production --defaults defaults.json \
  --only checkout --check-ids ids.txt --map migration --apply
```

Everything above applies to the instances named: nothing by halves, the proof, `--check-ids`, blockers and the exit
code. The other instances are not converted, proven or listed, and their files are not read; the report has one line,
`212 instances not asked for (--only)` (`notAsked` in `--json`). A problem in one of them (unreadable, a blocker, no
default) neither stops the run nor changes its exit code.

- An instance gets the new name a full import gives it, since names are made from all the old folder names.
- One script with the same flags can be run with a different `--only` each time: a `--skip` or `--custom-validate`
  about an instance that was not asked for is noted and not used (its instance's files are read to check a `--skip` of
  one record). A value that names nothing in the old store is still a usage error.
- With `--from-dir`, what the folder holds and is not read is reported for the instances named only.

`--map` adds to the map that is there (`--only` is the one way to write to an existing map):

```text
 expected: what --only --map does
 migration.json (checkout) ─┐
                            ├─► merged, in the order of a full import ─► migration.json, migration.csv
 this run (paywall) ────────┘
```

The JSON file is the one read; the CSV is written anew from the merged map. The map is merged per experiment: a run
replaces what the map says of every experiment it imports, and an experiment the map says was imported and this run did
not import stays, named in a note (`kept in the map from an earlier import: ...`). One whose new name the run gave to
another experiment is dropped, and a note says so. A dry run adds its instances too, as `ready`.

The map records the old store (`source`: the bucket and prefix, or the folder) and the store the documents go to
(`target`: the bucket, prefix and endpoint). `staging` and `staging/` are one prefix, and `./old` and `old` one folder.
A file that is not a map of this command, a map made from another old store or for another target (use one map for
each), or a CSV with no JSON beside it is refused with exit 64 before anything is read or written. One case is not
another old store: a `--from-dir` run may add to a map made from a bucket, which is how you repair old data
([below](#nothing-by-halves)); the map keeps the bucket as its `source`. Run one import at a time with one map.

The map also protects the names: when it says a new name is another old instance's, or that this instance is in the
new store under another name, nothing is written and the run exits 1 with `NAME_IN_MAP`. That happens when the old
store gains or loses an instance whose name makes the same key, and only `--map` can see it, so give it on every run (a
run with `--only` and no `--map` notes that). An instance renamed in the old store after it moved is blocked too: give
it its old name again, or keep it on the old library.

With `--only`, every `do:` line starts by saying to do nothing if your application already serves the instance from the
new store: after the move it is managed there, so the old store is out of date for it. No advice leads to another
prefix, since the instances moved before are served from this one. Where a document is in the way, the line says to keep
that instance on the old library and, once no server reads it, to look at the document with `show`, keep a copy, delete
it and run again. Every experiment in it goes, those created in the new store too. Where what is there may be correct,
no delete is offered. A printed command carries the store flags of the run (`--config`, `--env`, `--bucket`, `--prefix`,
`--endpoint`).

### The defaults file

The old library stored a `template`, a shape check that `getVariation` never returned. OpenChameleon's
instance default is what `getVariation` returns when no experiment serves the user, so it must be the value
your app used when `getVariation` returned `null`, and only you know that. Give it per instance:

```json
{
  "paywall": { "headline": { "title": "Welcome" }, "cta": [] },
  "checkout": { "steps": 3 }
}
```

The keys are the old instance names (the folder names in the old bucket). Every payload of the instance is
checked against its default with the library's own rule, overlays merged over their payload included; an
experiment that fails is left out, and if it is the live one, nothing at all is written. The summary names at once
every instance with a payload that does not fit its default, live or not. **An instance with no default is
reported and not imported** (and stops the whole run when it has a live experiment), and a dry run lists them all, so one pass over the first report is enough to fill
the file in. Payload shapes can only be checked once an instance has a default. The report says whether an instance has an old template and whether it is only a blanked-out shape
(every leaf empty, `0`, `false` or `[]`), and never prints it. A name in the file that the old bucket does not
have is noted, to catch a typo.

### What each old thing becomes

| In the old bucket (`aws-chameleon` 2.0.4)                           | In OpenChameleon                                                                                             |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| an instance folder, `<instance>/index.json` and `archive.json`      | an instance whose name is the folder name made a valid key                                                   |
| an experiment's free-text `name`                                    | the experiment's name (a key) and its `label` (the old text, with any control character turned into a space) |
| an experiment's `id`, an arm's `id`                                 | nothing: the name is the id. They are in the map, with the old `name-id` strings                             |
| `control`, `variations[]` (`name`, `data`)                          | the control and the variations, each name made a key, the payload as it is                                   |
| `splits`                                                            | bucket counts that hold the same ids as the old bounds ([below](#seed-and-counts))                           |
| `translatedVariationsMap`                                           | each arm's `locales`: one overlay per locale, taken from what users were served ([below](#translations))     |
| `createdAt`, `activatedDeactivatedAtMap`, `archivedUnarchivedAtMap` | the experiment's history, with the old times ([below](#state-and-history))                                   |
| in `index.json`, `activeExperiment`; in `archive.json`; neither     | live (arrives live), archived, or draft or stopped by whether it was ever activated                          |
| `template`, `skipTemplateValidation`                                | not imported: the default comes from `--defaults`                                                            |
| `hashSeed`                                                          | the seed of every experiment of the instance; `1` when none is stored                                        |
| `translationsMap`                                                   | not imported: a locale with texts and no finished translation was never served, and the report says so       |
| the bucket's own `index.json`                                       | required: every instance it lists as live must be there, or the copy is incomplete                           |
| `variationsMap`, the variation files                                | not read: they repeat what the index holds, and the old library served from the index                        |

**Names.** A name that is not a valid key (1 to 64 characters of lowercase letters, digits, `_` and `-`,
starting with a letter or digit) becomes one by one rule: accents are dropped, letters lower-cased, every run
of any other character becomes a hyphen, leading characters that are not letters or digits are dropped, the
result is cut at 64 characters and a trailing hyphen dropped; a name with nothing left (a script with no Latin
letters or digits, say) becomes `x`. `Paywall Test (2020)` is `paywall-test-2020`. A name that is a valid key
already keeps it. The others that make a key already taken get `-2`, `-3` and so on, in order (instances by folder
name, experiments by their old `name-id` compared as text, arms as they were), so the same bucket always gives the same keys, and each such experiment says so
in the report. Experiments and arms are named this way within their instance and experiment, instances within
the bucket.

#### Seed and counts

The old library put an id at `floor(murmur3(id, hashSeed) / 2^32 * 10000)`, one of 10,000 positions, and took the
first arm (control first) whose bound was at or above it. The bounds are **inclusive**; the new library's counts
are half-open. So an arm's run ends one position later than its old bound, and 50/50 becomes 5,001/4,999:

```text
 position     0 ................ 5000 | 5001 .............. 9999
 old, 50/50   control (0 to 5000)     | variation
 new counts   control: 5001           | variation: 4999          reported as 50.01/49.99
```

| Stored `splits`  | Counts            | Why                                                   |
| ---------------- | ----------------- | ----------------------------------------------------- |
| `[50, 50]`       | `5001/4999`       | inclusive bound at 5000                               |
| `[70, 30]`       | `7001/2999`       |                                                       |
| `[100, 0]`       | `10000/0`         |                                                       |
| `[0, 100]`       | `5001/4999`       | a table starting with `0` really ran an equal split   |
| `[0, 50, 50]`    | `3334/3333/3333`  | the same                                              |
| `[50, 0, 50]`    | `5001/0/4999`     |                                                       |
| `[1, 99]`        | `101/9899`        |                                                       |
| `[33, 33, 34]`   | `3301/3300/3399`  |                                                       |
| none, three arms | `3334/3333/3333`  | equal split                                           |
| `[50, 40]`       | cannot be carried | 999 positions had no arm: those users got the default |

A table of another length than the arms ran an equal split too. Percentages below 0 or above 100 that sum to 100 are
carried by the same rule. A table that does not sum to 100, or holds something other than whole numbers, cannot be
carried. Any finite `hashSeed` is carried: the old hash used whatever number it was given (1.5, -7, `Date.now()`) as a
32-bit value, and that value is copied. A `hashSeed` that is not a number cannot be carried.

**Ids must be text.** The old library hashed an id that was not a string as if it were empty, so every number landed
in one and the same arm (measured with the published 2.0.4 package and `murmurhash` 2.0.1). The new library hashes a
number as its digits. No import can reproduce that: check what your code passes to `getVariation`. An id over
256 bytes (as UTF-8) now gets the default.

#### Nothing by halves

**The way forward that always works:** copy the old bucket to a folder, on a disk that keeps upper and lower case,
edit the copy, and import it with `--from-dir`. The old store stays as it is.

**The proof, on every run.** The old side is read again from the old store's own JSON, apart from the converter, and the
new side is the finished document opened with the library. For every live experiment the two seeds are one 32-bit value
and all 10,000 positions give the same arm, which proves the same arm for every text id of 1 to 256 bytes; and every arm
serves the same payload for the base and for every old locale tag. Every instance that served an experiment is proven,
left out with `--skip`, or stops the run. A source with no root `index.json`, or with no instance, is an error.

With `--from-dir`, two things the import does not read are warnings in the `SUMMARY`: a folder with experiment files
that neither `index.json` nor `archive.json` of its instance lists, and a symbolic link, which is never followed. The
rest is written, and the run exits 1 until each is dealt with or skipped by its path (`--skip paywall/Old-3`).

While any **live** experiment cannot be carried exactly, `--apply` writes nothing at all, not even the other
instances; a dry run says the same; both exit 1. Each one is listed with its reason and what to do:

| Code                                      | The run is blocked because                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `INSTANCE_MISSING`                        | an instance is listed as live, or left files behind, and has no index                          |
| `INDEX_UNREADABLE`                        | an instance's `index.json` cannot be read, or belongs to another instance                      |
| `ARCHIVE_UNREADABLE`                      | an `archive.json` cannot be read or belongs to another instance                                |
| `SEED_NOT_CARRIED`                        | the stored `hashSeed` is not a number                                                          |
| `SPLITS_NOT_CARRIED`                      | its table does not sum to 100, or is not whole numbers                                         |
| `EXPERIMENT_UNREADABLE`                   | its record lacks the old format's fields                                                       |
| `NO_DEFAULT`                              | `--defaults` has no entry for its instance                                                     |
| `INVALID_PAYLOAD` and other library codes | the library refuses it, or the document it would go into                                       |
| `LOCALES_COLLIDE`                         | two old tags that are one locale (`en-US`, `en_us`) served different texts                     |
| `PAYLOAD_DIFFERS`                         | an arm's base or an old locale would be served differently                                     |
| `ASSIGNMENT_DIFFERS`, `LIVE_NOT_PROVEN`   | the proof failed: run again if the old store was edited meanwhile, else report it: it is a bug |
| `DOCUMENT_TOO_LARGE`, `NO_ROOM`           | it does not fit the document, alone or beside what the target already holds                    |
| `OLD_STORE_CHANGED`                       | the old store changed while it was read: freeze edits and run again                            |
| `NAME_SHARED`                             | the target holds another experiment under a name more than one old name can take               |
| `EXPERIMENT_EXISTS`                       | the target holds a different experiment under its name                                         |
| `ANOTHER_EXPERIMENT_LIVE`                 | the target has a live experiment where the old store serves none, or serves a different one    |

The last one is how a second run notices that an experiment was stopped or replaced in the old library after the first
import, or that someone started one in the new store. Deactivate it in the new store if the old store is right, or
import into a new empty prefix.

With `--only`, the line says first to do nothing if your application already serves the instance from the new store, and it
never says to import into another prefix, since the instances moved before are served from this one.

A rerun works the new names out again, so a name can pass from one old name to another. Where what the target holds
may be another old one's, the line never says to deactivate or delete it: it says to import into a new empty prefix (with `--only`, to keep
the prefix and leave this instance on the old library).

An instance that the root index lists as live, and whose own index names no live experiment, is named in a warning in
the `SUMMARY`; the exit code is not changed by it.

A stopped, draft or archived experiment that cannot be carried does not block: the rest is written, it is listed under
`LEFT OUT`, and the run exits 1 until you fix it or accept the loss with `--skip <old instance>/<old name-id>`. A
`name-id` filed in both `index.json` and `archive.json` is such a case (`DUPLICATE_RECORD`): the `index.json` record is
imported, and `--skip` of that `name-id` leaves out the archived copy alone, which is what is lost.

A `do:` line offers a `--skip` only when it leaves out what the line is about. When no value does (the `index.json`
record of a pair that cannot be carried, or a value that would also mean something else), the line says to edit a copy.
Where the text report has to print a character of a `--skip` value as `?`,
the line says to take the value from `--json`.
A line that offers to skip a whole instance with a live experiment names that experiment:
`--skip 'paywall' (this also leaves out the live 'Main-10': its users get the default)`.
Every instance is worked out and checked before the first write.

A rerun compares what the old store holds now. An instance deleted from the old store after your first import is not in
it any more, so nothing notices: it **stays live in the new store** until you deactivate it there.

#### Checking with your own ids

```sh
openchameleon import --from-bucket old-experiments --from-prefix prod/ --env production --defaults defaults.json --check-ids ids.txt
```

This is an end-to-end check beside the proof. The file is UTF-8 (a byte-order mark and CRLF are fine; UTF-16 is
refused). For every live experiment and every id in the file, the arm the old library gave (its own arithmetic, kept apart from
the new library's) is compared with the arm the real `getVariation` gives from the new document; and each arm's
payload, for the base and every stored locale, with what the old bucket held. A live experiment that is blocked or left
out is not compared, and the last line then says how many were not instead of `passed`, such as
`check: 8 live experiments not compared (blocked above); 21 compared, 0 differ`. Before an import it checks what the
import would write; with a document already in the target, it checks that one. It writes nothing by itself, never
prints an id, and exits 1 when anything differs or the file holds no id; with `--apply`, a failed check writes
nothing, and after writing the check runs again against the stored documents. If that second check cannot be made,
the report and the map are still written, the report says why, and the command does not exit 0. With 100,000 ids and the bucket of
the example below:

```text
check: 100000 ids, 1 live experiment compared
  'paywall' 'paywall-test-2020': 100000 ids compared, 0 in another arm, 0 payloads different
    known and intended, not counted (now translated): arm control es-<a region>
check: passed, 0 assignments and 0 payloads differ
```

The check reads the seed and table from the old bucket, not from your running servers. To compare with what production
really did, use ids whose arm your analytics recorded.

#### Translations

The old library stored each finished translated payload and served exactly that, so each overlay is taken from it: the
smallest overlay that, merged over the arm's payload by the library's rule, gives that payload again. Objects merge key
by key; an array or a plain value is replaced whole.

```text
 payload       { headline: { title: 'Try it free' }, cta: [{ label: 'Start' }], price: 5 }
 served (es)   { headline: { title: 'Pruébalo gratis' }, cta: [{ label: 'Empezar' }], price: 5 }
 overlay (es)  { headline: { title: 'Pruébalo gratis' }, cta: [{ label: 'Empezar' }] }
```

The arms of an experiment must cover the same locales. An arm with no translation for a locale that another arm has
served its base payload, so it gets an overlay that gives that payload. Reported and left out: a locale with texts but no
finished translation (never served), a translated payload that lacks a key the base payload has (no overlay can express
it), and a tag that is not well-formed or is over 35 characters, the longest the library serves. An underscore is read as a hyphen (`en_US` is `en-US`). Two tags of one arm that
are one locale are merged when they served the same payload, and refused when they did not.

**Serving differs from the old library in one way.** The old library swapped in a locale's version only when the
requested string matched a stored tag exactly, so `es-MX` or `ES` with only `es` stored got the base payload, and a
request with `locale: undefined` or `null` got nothing at all. That request now gets the arm.
OpenChameleon compares canonical tags and falls back from a region to its language, so `es-MX` now gets the `es`
overlay and `en-US` matches a stored `en-us`. The library is not changed for this; the import notes, per instance, every
locale tag that is not canonical or has no region, since those are the ones whose serving changes, so you can check
what your app asks for.

#### State and history

Every experiment arrives in the state it was in: the live one **live**, with its activation time; a stopped one
**stopped**; one never activated as a **draft**; one in `archive.json` **archived**. The import adds no entry of its own.
When the old record holds no usable time for the live experiment's activation, the import time is recorded and the
report says so.
The old times go into the history entry for entry: `create` at the old creation time, an `activate` and a
`deactivate` for each span it was live, an `archive` and an `unarchive` for each span it was archived. What the
format cannot hold is named in the report, per experiment, as `not carried`: a missing or unusable time (the
import time is recorded for a creation that has none), a span that never closed on an experiment that was not
live, and a change that does not fit the order of states. The revision of every imported experiment is 1.

### What `--apply` does

- Each instance's document is written with a condition: it is created only if it does not exist, and when the
  target already holds one, the new experiments are added after those already in it with a compare-and-set on
  the version read. Nothing already there is changed. A write that loses to another writer is built again from
  the document that is there now, up to three times.
- **Running it again is safe.** An experiment the target already holds exactly as the import would write it is
  `alreadyImported`: success, nothing written, so an interrupted run is finished by running it again. It never
  changes, stops or overwrites anything: a different experiment under the same name is `EXPERIMENT_EXISTS`, and a live
  experiment the old store no longer serves is `ANOTHER_EXPERIMENT_LIVE`. Both say what to do.
- The documents are built with the library, so every rule it applies to a write (names, splits, locales, size,
  payloads against the default) applies here, and the finished bytes are opened with the library before the
  write.
- When the store refuses a write, or a later instance's document cannot be read, or a defect stops the import, it
  stops there: the report says which instances were written, which failed and which were not attempted, and the
  exit code says why (conflict 2, store unusable 4, a defect 1). The map is still written.

### The report and the map

The report lists, per instance and experiment, the old name and the new, whether it was renamed, the state it
had and the state it arrives in, the seed, counts and shares carried, and its status: `ready` (a dry run),
`created`, `alreadyImported`, `nothing` (an instance with nothing to add), `exists`, `skipped` (with the reason),
`leftOut` (`--skip`) or, after a blocked or failed run, `failed` and `notAttempted`. After the long list, the report
ends with a `SUMMARY`: what will be or was written; how many experiments were live in the old store, and how many of
those are proven, blocked and left out with `--skip` (the three add up to the first); how many live only in the new
store stop the run; the name of every live experiment left out with `--skip`, apart for those whose users will get the
default and those where the new store has its own live experiment; each blocker and each thing left out without being
asked, with a `do:` line; what a folder holds and was not read; every renamed instance that had a live experiment, with
its new name; every `--custom-validate`
flag at once; and the exit code. `--json` also lists
`blockers`, the same facts under `summary` and, with `--check-ids`, `check` with `notCompared`.
Under each are warnings (a name that took a suffix, a locale an arm did not have, an equal split the old library ran)
and what was not carried. **It never prints a payload, a translation, a default or an
old template**; only names (the text report shows at most 120 characters of an old name, the JSON and the map hold it whole), states, counts and times. With `--json` it is one document of the same facts.

```sh
$ openchameleon import --from-bucket old-experiments --from-prefix prod/ --env production --defaults defaults.json
import: dry run, nothing was written (add --apply to create what is ready)
source: bucket 'old-experiments', prefix 'prod/'
note: arms are carried for ids your code passes as text of 1 to 256 bytes (UTF-8); a longer id now gets the default. The old library gave every id passed as a number one and the same arm, which cannot be carried: check what your code passes to getVariation

instance 'checkout' -> 'checkout': ready, new document
  experiment 'One Page-1' -> 'one-page' (renamed) (draft): ready
    carried: seed 17, counts 5001/4999 (50.01/49.99 %)
    warning: no splits were stored: the old library ran an equal split, which is carried

instance 'paywall' -> 'paywall': ready, new document
  warning: locales es: the old library matched the requested locale to a stored tag exactly; OpenChameleon matches canonical tags (an underscore read as a hyphen) and falls back from a region to its language (es-MX now gets an es overlay, en-US matches a stored en-us), so check what is served for these tags
  experiment 'Header Colour-1600' -> 'header-colour' (renamed) (draft): ready
    carried: seed 17, counts 5001/4999 (50.01/49.99 %)
    warning: no splits were stored: the old library ran an equal split, which is carried
  experiment 'Paywall Test (2020)-1587' -> 'paywall-test-2020' (renamed) (live): ready
    carried: seed 17, counts 5001/4999 (50.01/49.99 %)
    warning: arm 'big-button' had no translation for es: it serves its base payload there, as before

proof: 1 live in the old store, 1 proven, 0 left out with --skip, 0 not proven
  proven means: the same arm for every text id of 1 to 256 bytes, and the same payload from every arm, base and every old locale

SUMMARY
to be written: 3 experiments in 2 instances; already there: 0
live experiments: 1 in the old store, 1 proven, 0 blocked, 0 left out with --skip

instances: 2 ready
experiments: 3 ready
exit: 0
```

`--map <path>` writes `<path>.json` (`source`, then instances, experiments and arms, each with its old id, old name and
old `name-id` string beside its new name and status) and `<path>.csv` (one row per instance, experiment and arm: `kind`,
`old_instance`, `old_experiment_id`, `old_experiment_name`, `old_variation_id`, `old_variation_name`, `old_composite`,
`new_instance`, `new_experiment`, `new_arm`, `status`, `seed`, `counts`, `shares`; the last three on experiment rows,
and in the JSON on each experiment). It lists what was skipped too, with the names it would have had. A CSV cell that a
spreadsheet would read as a formula (it starts with `=`, `+`, `-` or `@`) gets a leading `'`; the JSON holds the exact
value. Without `--only` the map never overwrites: if either file exists, or the folder of the path is not there or
cannot be written to, the command exits 64 with nothing read and nothing written. The files are written at the end, each
under a temporary name beside it and then given its name, so no half map is left. A run that ends with a report writes
the map, a failed one too, so the next run without `--only` needs a new `--map` name. A kill in the instant of writing
them can leave `.tmp` files, or `.json` without `.csv`: remove those and run again. If the map cannot be written
completely after the import, a warning and the `SUMMARY` say `the map may be partly written: run the same command
again`, and a run that would have exited 0 exits 1. Keep it under version control until the last row that needs it is
gone: it is how an application that stored `Paywall Test (2020)-1587` finds `paywall-test-2020`.

### Errors you can see

| Exit | Code                                                         | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    |                                                              | everything asked for is carried or already there, dry run or `--apply`: every experiment is `ready`, `created`, `alreadyImported` or `leftOut`                                                                                                                                                                                                                                                                                                                                                                                      |
| 1    | `INVALID_FILE`                                               | the `--defaults` file is not valid JSON or not an object; the `--check-ids` file is UTF-16; the old store has no readable root `index.json` or no instance (the folder, bucket or prefix is wrong, or the copy is incomplete)                                                                                                                                                                                                                                                                                                       |
| 1    | (the report's blockers, check and statuses)                  | a blocker (nothing written), a failed `--check-ids` (nothing written), or something left out or not read without `--skip` (the rest is written), dry run or `--apply`                                                                                                                                                                                                                                                                                                                                                               |
| 2    | `CONFLICT`                                                   | another writer kept landing first, three times in a row, on the same document                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 4    | `STORE_ACCESS_DENIED`, `STORE_UNREACHABLE`, `STORAGE_FAILED` | the old store or the target could not be listed or read, or the target refused a write; the old store's message says "old store"                                                                                                                                                                                                                                                                                                                                                                                                    |
| 64   | `USAGE`                                                      | neither or both of `--from-bucket` and `--from-dir`; `--from-prefix`, `--from-region` or `--from-endpoint` with `--from-dir`; a `--from-endpoint` that is not a valid URL or holds a password; an unreadable `--defaults` or `--check-ids` file; a `--map` that exists (without `--only`), that cannot be added to (with `--only`) or whose folder is not there; a `--only`, `--skip` or `--custom-validate` that names nothing in the old store, or a `--skip` that names two experiments; any flag of `import` on another command |

Per instance and experiment, in the report: `NO_DEFAULT`, `INVALID_PAYLOAD` (a payload or an overlay merged over it
does not match the default; the message names the first differing path and the two kinds), `INDEX_UNREADABLE` (an
`index.json` that is not valid UTF-8 JSON, is not an instance, is over 32 MiB or is nested more than 100 levels deep),
`INSTANCE_MISSING`, `ARCHIVE_UNREADABLE` (the same for `archive.json`), `EXPERIMENT_UNREADABLE` (a record without the old format's fields), `DUPLICATE_RECORD`, `EXPERIMENT_EXISTS`, `NAME_SHARED`, `NO_ROOM`, `OLD_STORE_CHANGED`, `NAME_IN_MAP` (with `--only --map`),
`NOT_ATTEMPTED` (an earlier step failed, so this instance was not attempted), `BLOCKED` (nothing was written because of
a blocker or a failed check), `LEFT_OUT` (`--skip`), the codes under [Nothing by halves](#nothing-by-halves), and the library's
own codes for what it refuses (`INVALID_DOCUMENT` for a document already in the target that is invalid,
`DOCUMENT_TOO_LARGE`, `INVALID_SPLIT_TABLE` and so on).
An experiment that does not fit the instance's 1 MiB document is `DOCUMENT_TOO_LARGE`, the live one being placed
first. So is one whose translations would take the instance past 500,000 payload values across locales, or past 1 MiB
(every arm gets an overlay for every locale of its experiment). It is left out alone, and blocks the run only when it is
the live one: cut locales or payload size in a copy, or leave it out with `--skip`. Both limits count what the target's
document already holds: one that fits alone and not beside it is `NO_ROOM`, and the way on is a new empty prefix (with `--only` the prefix stays, and the report says what to do). After the import, `openchameleon show <instance>` lists what
was created.
Both limits are fixed in the command: the library options `maxDocumentBytes` and `maxLocaleValues` have no flag.
Once an application raises `maxLocaleValues` and a document grows past 500,000 payload values across locales,
the command can no longer read that instance, so a change such as `deactivate` has to be made from code.

## Output

Output is for people by default. With `--json` every command prints one JSON document on stdout:
its result, or on failure an error:

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "the instance 'paywall' has no document in this store: run openchameleon list",
    "exitCode": 3
  }
}
```

The `code` is the library's stable error code (for example `INVALID_SPLIT_TABLE`, `NOT_FOUND`,
`STORE_ACCESS_DENIED`), `USAGE` for wrong usage, `INVALID_FILE` for a file that is not valid JSON or
has the wrong shape, and `UNEXPECTED` for a defect. Without `--json`, an error is one line on stderr:
`error: <message> (<code>)`. `--help --json` prints `{"usage": "<the help text>"}` and
`--version --json` prints `{"version": "<version>"}`. Advice such as the HTTPS warning below goes to
stderr in both modes, so stdout stays parseable.

Text that came from a document, a file, the config file or a flag (labels, operator names, an
unknown key of an experiment file, an environment name) can hold characters that drive a terminal or
hide what a line says. For people they are replaced by `?`: control characters (including the
one-character CSI, U+009B), line and paragraph separators, bidirectional controls, zero-width
characters, the byte order mark, the tag characters, every other Unicode format character (such as
a soft hyphen or a word joiner) and every variation selector, the Mongolian ones included. In `--json` output, errors included, the
same characters are written as `\uXXXX` escapes, so the JSON parses back to exactly the stored
value and never carries a raw one.

## Exit codes

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | success                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 1    | refused: the input broke a rule (an id `explain` cannot bucket; a payload that does not fit `--default`; `ValidationError`, including `DOCUMENT_TOO_LARGE` when a management read or write, or `validate`, meets a document over the size limit, or a write would pass 500,000 payload values across locales), a file that is not valid JSON or has the wrong shape, or a change that needed a yes and did not get one (`CONFIRMATION_REQUIRED`, `DECLINED`)                                                                                                                                                                   |
| 2    | a conflict: someone else wrote first (`ConflictError`); only a command that writes can give it. Nothing was applied: run it again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 3    | not found (`NotFoundError`): an instance with no document, or an experiment that is not in the instance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 4    | the store could not be used (`StartupError`, `StorageError`): unreachable (a timeout included), access refused, an answer that is not an S3 listing, a document that is invalid or too large when the command opens the instance (at startup or in `list`, as `INVALID_DOCUMENT`), or an `init` probe the store failed                                                                                                                                                                                                                                                                                                         |
| 64   | wrong usage: an unknown command or option, a missing or extra argument, a `--state` that is not `live`, `draft`, `stopped` or `archived`, `--state` or `--search` on a command that is not `show` (or together with an experiment name), a config file that is missing, malformed or holds credentials, `--label` or `--clear-notes` on a command that is not `update`, `--note` on one that is not `create` or `update` (or a flag of `import` on any other command), `update` with neither a file nor `--label`, `--note` or `--clear-notes`, or with a file and one of them, an `import` with the wrong set of source flags |

A defect in the tool itself (`UNEXPECTED`) exits 1. When several instances of a `list` fail, the exit
code is the highest of theirs. [`import`](#importing-an-aws-chameleon-bucket) has its own list of what each code means for it.

## Credentials and permissions

Credentials come from the AWS SDK's usual sources: environment variables, a shared profile, a role.
They are never a flag and never a config field, and the CLI prints none. `STORE_ACCESS_DENIED` means
the credentials may be missing or may lack permission, so check both. The read commands need
`s3:GetObject` on the prefix and `s3:ListBucket` on the bucket (with an `s3:prefix` condition of
your prefix). The commands that change experiments, and `init`, also need `s3:PutObject` on the
prefix; nothing in OpenChameleon needs `s3:DeleteObject`, so do not grant it. `import` reads the old
bucket with `s3:GetObject` and `s3:ListBucket` on it and writes only to the store you point the usual
flags at.

## S3-compatible stores

Set `endpoint` (or `--endpoint`) for R2, MinIO or any store that speaks S3. The CLI then uses
path-style addressing and the region `us-east-1` unless you set `region`. Use `https://` for any
store that is not on your own machine: for an `http://` endpoint that is not `localhost`,
`127.0.0.1` or `[::1]`, the CLI prints a warning on stderr (naming the scheme, host and port only)
and carries on.

The endpoint rules: it must be an `http://` or `https://` URL, and it must not hold a user name or
password (`https://user:pw@host/`). Either breach, or a URL that does not parse, exits with code 64
and a message that does not repeat what you typed, so a password mistyped there reaches no log. The
user name and password rule holds for the flag and for every environment of the config file, chosen
or not; the other rules are checked for the endpoint actually used. Credentials come
from the AWS environment, profile or role.

**Timeouts.** The CLI's S3 client waits 3 seconds to connect and 10 seconds for the store to answer
(and 10 seconds of silence on an open connection), per attempt. The SDK tries a failed call three
times in all, so a store that accepts connections and never answers makes the command fail after
about 30 seconds (about 40 if it stalls half way through an answer) with `STORE_UNREACHABLE` and exit
code 4, never hang. See the S3 adapter's
README for the details.

## Use from code

The package also exports `run(argv, io)`, the function the executable calls, for tests and tooling.
It takes the arguments (without `node` and the script) and an object with `stdout`, `stderr`, `cwd`
and, optionally, `env` (the environment variables it reads: `OPENCHAMELEON_OPERATOR`), `storage` (a function from the resolved target to a storage adapter), `sourceClient` and
`now` (for `import`: the client it reads the old bucket with, and the time in milliseconds it records), and `prompt` (a
function that asks one question and resolves to the answer; leave it out and a command that needs a
yes refuses unless it was given `--yes`), and resolves to the exit code. It never exits the process. The
type `Target` is exported too: the resolved target that `storage` receives, with `bucket`, `prefix`, and optionally
`region` and `endpoint`.

## How it works

```text
 argv ──► parse (node:util parseArgs) ──► command table ──► command ──► result { json, text, exitCode? }
                                              │                 │
                                              │                 ├─ storage() ─► config file + flags ─► target
                                              │                 │                                      │
                                              │                 │                  S3 adapter (owns the prefix)
                                              │                 └─ the library: OpenChameleon.manage(instance, { storage })
                                              ▼
                              any error ─► one mapping ─► { code, message, exitCode } ─► stderr, or stdout with --json
```

The tool is a thin layer over the library's management calls, so a rule the library enforces is
enforced here and the CLI adds none of its own beyond the shape of the files it reads. A command is
one entry in a table; the configuration is read only when a command asks for the store (`validate`
never does); every error goes through one mapping to its exit code. A command that changes an
experiment reads the instance's document once, with its version, works out what will change from
that read, asks for a yes when the change needs one (after trying the change on an in-memory copy
with the library's own calls), checks the stored version is still the one it read, then makes the one
library call with that version as `expectedVersion`, so the library refuses it as `CONFLICT` if the
document moved on. A write command therefore makes three reads of the document's object, where it
used to make one: the CLI's own read (the one it shows), the startup read of the library handle that
writes (every handle reads when it opens), and the read the library's call makes before it writes.
The handle that writes is opened on the real store, not on the replayed copy, because the library's
stale-version check on a change that writes nothing or that the newer document refuses needs a real
read. The extra reads are small GETs; the write itself is still one conditional put. `init` runs the library's stale-write probe through the same adapter,
which owns the prefix, so its probe object lands under the same prefix the other writes do. `list` reads the bucket listing
for the instance names and opens one handle per instance, so one invalid document does not stop the
others from being listed. `explain` reads the document once and runs the library's `getVariation` on a copy of it
in memory. `import` is the one command that reads another layout: it lists and reads the old
bucket through `@openchameleon/s3`'s read-only `s3Reader` (the adapter only touches `<name>.json` at its root),
builds each instance's new experiments with the library's own calls on a throwaway in-memory store (so the
library's checks are the checks), replaces the history times with the old ones and opens the finished bytes with the
library again before it writes them with a condition.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
