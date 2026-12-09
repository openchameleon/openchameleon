# api-surface

Status: implemented; living.

The public type signatures of the three packages (`openchameleon`, `@openchameleon/s3`, `@openchameleon/cli`), snapshotted. One
file records every signature, and one lists the changes and additions to it that were agreed. `scripts/api-surface.cjs` reads and
writes them ([`scripts/README.md`](../scripts/README.md#api-surfacecjs) says how it works); [CONTRIBUTING](../CONTRIBUTING.md)
says when it runs.

## Table of contents

- [The files](#the-files)
- [Every addition needs a row](#every-addition-needs-a-row)
- [Constructors](#constructors)
- [Where it runs](#where-it-runs)
- [Known limits](#known-limits)

## The files

| file           | what it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `surface.json` | One entry per exported symbol of every public entry point (each package's `exports` map, subpaths included, so `openchameleon`, `openchameleon/adapter-kit`, `openchameleon/testing`, `@openchameleon/s3` and `@openchameleon/cli`), and one per public member of a class, interface or enum, with its full signature text and each overload. A type that a public signature names and no entry exports is recorded too, with its members and the types they name, under a `(referenced)` key; a type from outside the workspace is not expanded. A class that declares no constructor is recorded with the one it inherits (see [Constructors](#constructors)). Sorted, with no path in it. Regenerate with `pnpm api:surface` after an intended change; `pnpm api:surface:check` fails if the built declarations are not this file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `allowed.json` | A JSON array of `{ "entry", "reason" }` rows: the changes and additions agreed since the last release. A row only does work in the change that adds it: once the base branch has the row, it excuses nothing, so the file is emptied to `[]` in each release's version-bump change ([RELEASING](../RELEASING.md), step 3) and holds only what the next change adds. An entry this branch removes, changes or adds against the base branch's snapshot fails `--against` unless a row names it. `entry` is the exact key, or a prefix ending in `*` that holds a package and a symbol's name (a bare `*`, or a prefix that stops before a name, is refused), and a row without a reason fails. A prefix matches only where a name ends: `openchameleon Foo*` covers `Foo`, its members (`Foo.m`), its numbered and tagged keys (`Foo #2`, `Foo (value)`), and never another name that starts with `Foo` (`FooOptions` needs a row of its own); a prefix that ends in a dot, `Foo.*`, covers the members alone. A row excuses a change only if the base branch's `allowed.json` does not already have the same row, entry and reason, so a row left over from an earlier change excuses nothing and can be deleted at any time; a later change to the same entry needs a row with a reason of its own. A parameter rename is a change and needs a row. The other way, a `(referenced)` type that a public entry of its package starts to export is compared under that entry's key, so exporting it unchanged needs no row: the type was already in the promise. |

A key is `<specifier> <symbol>` or `<specifier> <symbol>.<member>`, for example `openchameleon resolveVariation` or
`@openchameleon/s3 S3Storage.constructor`; a referenced type is `<package> (referenced) <symbol>`.

## Every addition needs a row

A new export, a new member of a class, interface, enum or object type, and a new type with its members each fail `--against` as
`added: <key>` with "a new public entry; add a reason row", until a row this change adds names them. One prefix row
(`openchameleon Foo*`) covers a new type and all its members, and no other type. A new `(referenced)` key is a public signature
that starts naming a type no entry exports: a caller can reach that type and cannot import it by name, so it fails with "a public
signature names a type no entry exports: export it, or add a reason row", and the row says why it stays unexported. An optional
member (`name?:`, `name?()`) added to an interface or object type the base already has binds no implementer and still needs a row,
because it is a new promise. A required member added to one (a property or method without `?`, or an index, call or construct
signature) fails with "a required member added to an existing interface" instead, because it breaks every caller that implements
or constructs that type. `surface.json` records which members are required under `required`, decided from the declaration, not
from the printed text.

## Constructors

A class that declares no constructor is recorded with the one it inherits, under its own `Class.constructor` key and printed as
the nearest base that declares one declares it, when that base is in the workspace, each overload numbered as a declared one is.
So a class that declares a constructor of another shape reads as a change, with both texts, and a change to a base's constructor
reads as a change in every class that inherits it; a class that declares one identical to what it inherits changes nothing. For
example, `class MyError extends BaseError {}` is recorded with `MyError.constructor` as `constructor(message: string);`, and
giving it `constructor(message: string, detail?: number)` fails as `changed:`. Expect the fan-out when a base's constructor
changes: every public class that inherits it shows the change, and each needs a row. A class whose chain declares no constructor is
recorded with `constructor();`, the one TypeScript gives it, which the declarations do not print. A private constructor is recorded
as declared (`private constructor();`), the one private member the gate records, because it decides whether a caller can `new` the
class. So adding a constructor to a class whose chain declares none, a private one included, or removing a private one, reads as a
change. A class whose constructor comes from outside the workspace (`extends Error`, whose name the header carries) or from a base
that is not a class records none; declaring a constructor on such a class reads as an addition, which needs a row.

## Where it runs

```text
Figure — the two halves of the gate (expected)

  pnpm check / ci.yml, after build:   built declarations  ──►  --check    ──►  surface.json on this branch
  api-surface-base.yml, on a PR:      surface.json here   ──►  --against  ──►  surface.json on origin/<base>, less new rows
```

`--check` stops a change to the declarations that was not committed to the snapshot. `--against` is the review: it stops a
change to the snapshot that no row agrees to. When the base branch has no `api-surface/surface.json` yet (the change that first
adds this folder), `--against` says so and passes, since there is nothing to compare with; from the next pull request on, the
base has one and every change is compared.

## Known limits

What the gate does not see, or reads as more than it is:

- A change in behaviour behind an unchanged signature: that is for tests.
- A type from outside the workspace: it is known by its name in the signatures that use it.
- Private members: they are not public and are not recorded, except a private constructor.
- An overload appended after the last: overloads are compared in declared order, so it reads as an addition rather than a change (it still needs a row).
- A member added to a class, abstract or not: it reads as a new entry, not as a required member, though an abstract one binds a subclass (it still needs a row).
- A parameter rename: it reads as a change, and needs a row.
- A constructor declared outside the workspace (`extends Error`) or on a base that is not a class: it is not recorded, so declaring one reads as an addition. A class whose chain reaches a dependency that declares none is recorded with `constructor();`.
- A generic base: an inherited constructor prints as its base declares it, type parameters included, so a class extending `Base<string>` that then declares the same constructor with the type filled in reads as a change.
- A base that is an intersection with a second construct signature (`typeof Root & (new (k: number) => Root)`): only the class's constructor is recorded; the base's own line carries the whole type, so a change to it is still seen.
- A class merged with an interface of the same name: the gate stops with `two entries for <key>` rather than record it; give the two different names.
- A class merged with a namespace of the same name: the gate stops with `<key>.prototype has no declaration`; give the two different names.
- A type the snapshot tells apart by file (a name taken twice in one package, recorded with its path after the name): it is not followed between its exported and `(referenced)` keys, so such a move reads as a removal, a change or an addition, and needs a row.
- A TypeScript upgrade that changes how declarations print: it needs one `pnpm api:surface`.
