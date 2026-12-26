# Doc checks

Status: implemented; living.

Nine checks keep the documentation, the shipped packages and the release notes honest: every path, link and heading anchor
resolves, every module
and folder of scripts has a README beside it and every README opens with a status line and a table of contents, `onExposure` is described the agreed way, every written-out list of the repository's gates matches `scripts.check`, the code map lists every source file, the TypeScript
examples in the public READMEs compile, each package's tarball holds only its own files, no packed file holds a credential, and a pull request that changes what a package ships
adds a changeset note. `tarballs.mjs` and `examples.mjs` are Node scripts and the other seven are plain Python 3; `codemap.py` and `changesets.py` also read git. The tarball, credential and example checks need the built packages, so
they run after `pnpm build`. None has a dependency, they run before every push and in CI (the first five also
before every commit), and each one fails closed: when it cannot read what it expects, it fails rather than
passing on nothing. A private tree may carry a scope file and checks of its own.

## Table of contents

- [How they run](#how-they-run)
- [links.py](#linkspy)
- [readmes.py](#readmespy)
- [onexposure.py](#onexposurepy)
- [docscope.py](#docscopepy)
- [gates.py](#gatespy)
- [codemap.py](#codemappy)
- [changesets.py](#changesetspy)
- [tarballs.mjs](#tarballsmjs)
- [leaks.py](#leakspy)
- [examples.mjs](#examplesmjs)
- [Every message, and what to do](#every-message-and-what-to-do)
- [Testing a change to a check](#testing-a-change-to-a-check)

## How they run

```text
Figure — where the checks run (from package.json, .husky/ and .github/workflows/ci.yml)

  git commit ──► .husky/pre-commit ──► lint-staged (formatting), then pnpm check:docs
  git push ────► .husky/pre-push ────► pnpm check (every gate), skipped when the push only deletes
  pull request ─► CI (Node 22, 24, 26) ─► … format:check ──► pnpm check:docs ──► typecheck … test ──► test:release ──► build ──► api:surface:check ──► smoke
                                         ──► check:tarballs ──► check:leaks ──► check:examples
                                         (check:changeset sits after check:docs; it needs the pull request's base branch)
  by hand ─────► pnpm check:docs        (or pnpm check, which runs every gate in order)

  pnpm check:docs = python3 scripts/checks/links.py && python3 scripts/checks/readmes.py
                    && python3 scripts/checks/onexposure.py && python3 scripts/checks/gates.py
                    && python3 scripts/checks/codemap.py
                    && node scripts/bench.mjs --check   (the speed tables; see scripts/README.md)
  pnpm check:changeset = python3 scripts/checks/changesets.py   (enforced on pull requests only; see below)
  pnpm check:release = node scripts/check-release.mjs   (the release setup; see scripts/README.md)
  pnpm test:release = node --test tests/scripts/*.test.mjs   (the release scripts' tests; see scripts/README.md)
  after pnpm build (they read the built packages):
  pnpm api:surface:check = node scripts/api-surface.cjs --check   (the built declarations against the signature snapshot; see scripts/README.md)
  pnpm check:tarballs = node scripts/checks/tarballs.mjs
  pnpm check:leaks = python3 scripts/checks/leaks.py   (packs the packages itself, so it needs the build too)
  pnpm check:examples = node scripts/checks/examples.mjs
  any failure ──► a non-zero exit, with one line per problem, so the commit or the CI job stops
```

Each script finds the repository root by walking up to the folder that holds `.git` (a file in a
worktree, a folder in a clone), so it can be run from anywhere inside the repository.

## links.py

Asserts, over every Markdown file in the repository:

1. every Markdown link's target file exists;
2. every literal `scripts/…` path written in prose or inside a fenced code block exists (and every literal path
   under a folder the optional scope file lists, see [docscope.py](#docscopepy)), because a path in a code block
   goes stale with nothing to notice it;
3. every `#anchor` on a link to a Markdown file names a heading in that file, slugged the way GitHub
   slugs it (lower-case, punctuation dropped, spaces to hyphens; an em dash between spaces becomes
   `--`).

Plus a scope assertion: if it reads fewer files than it should, it fails, because a checker that
silently reads nothing is worse than none.

Example: a link to `03-assignment.md` with the anchor `#seed-lifecycle` passes, because that
file has a heading "Seed lifecycle"; the anchor `#seed-life-cycle` fails with `broken anchor`.

## readmes.py

A module without a README is where drift starts, so the check fails when one is missing, and a README that does not open in the house form is the same kind of drift, so the same check reads each README's opening. It decides
from tracked files that still exist on disk (`git ls-files`, one call), so it is fast, a README deleted but not yet
staged is already a failure, and untracked local junk never counts.

The rule:

1. every package root, `packages/<pkg>/`, has a `README.md`; it covers the package and its `src/` folder;
2. every folder below a package's `src/`, at any depth, has a `README.md`;
3. every folder at or below a `scripts/` folder (the repository's, or a package's `packages/<pkg>/scripts/`)
   has a `README.md`; one README covers the scripts in its folder.

A package's own test and coverage folders (`packages/<pkg>/tests/`, `packages/<pkg>/coverage/` and
below) and generated folders at any depth (`dist`, `node_modules`, `.worktrees`) are not modules; a
folder named `tests` or `coverage` inside `src/` or `scripts/` is one, and needs a README. The name
must be exactly `README.md`: `readme.md` and `README.MD` do not count. Only that the file exists is
checked, not what it says.

```text
Figure — which folders need a README (example tree)

  packages/s3/                 README.md   needed (rule 1)
  packages/s3/src/             -           covered by the package README
  packages/s3/src/core/        README.md   needed (rule 2)
  packages/s3/src/core/deep/   README.md   needed (rule 2, any depth)
  packages/s3/scripts/         README.md   needed (rule 3)
  packages/s3/tests/           -           not a module
  scripts/                     README.md   needed (rule 3)
  scripts/checks/              README.md   needed (rule 3)
  docs/, .github/ …            -           not covered by this check
```

The opening rule, read from the file on disk for every tracked file named exactly `README.md`, except under
a prefix the optional scope file lists (raw notes kept as collected; with no scope file, none is exempt):

4. a status line within the first 30 lines, outside a fenced code block and an HTML comment: a line that
   STARTS with `Status:` or with a bold `**Status:**`, `**Status.**`, `**Status**:` or `**Status: ` (an
   optional `> ` before it), so `Status: implemented; living.`, `> **Status:** living index` and
   `**Status: Stable.**` count; a README whose status follows other text opens it on its own line;
5. a table of contents: a `## Table of contents` heading (exactly two `#`, any case, no closing `##`,
   outside a fenced code block and an HTML comment) after the status line, within the first 80 lines,
   whose list is bulleted (`-` or `*`; an ordered list is not accepted) and starts with a link to an anchor.

Not accepted: `Status` as a word inside a sentence, a `**Status:**` in the middle of a line (prose, a table
cell, a list item, inline code, link text, a heading), `## Contents`, `### Table of contents`, a status below
the contents heading, a contents heading over a plain or numbered list or over nothing, a status or a
contents heading inside an HTML comment (one line or several), a status inside a code block. HTML comments are tracked line by line: a fenced line never starts a comment; inline code spans are ignored when
looking for `<!--` and `-->`; a closed comment is cut out of its line and what remains is judged (`<!-- c --> Status: x`
counts, and the line ending a multi-line comment counts what follows its `-->`); an unclosed `<!--` in prose makes everything
after it a comment, so such a README fails (the check fails closed, although GitHub would show that text). Fences follow
CommonMark: three or more backticks or tildes open one, and only a line of the same character, at least as long, with
nothing after it but spaces, closes it, so a four-backtick fence holding a three-backtick example is one fence. A line
left empty once closed comments are removed (a `<!-- toc -->` marker) counts as blank between the contents heading and
its list. Limits: a backtick inside a comment can pair with one outside it, and
comments do not nest (the first `-->` closes). A fence indented four or more spaces (inside a list item) is not
recognised as a fence, so its lines are read as prose: a README whose indented fence holds an unclosed `<!--` or
hides its status line or contents fails, failing closed; any other such README passes, and a status line or
contents heading inside that fence never counts. No README here uses the form (measured on 2026-12-01 with four
probes: no fence, plain code, a closed comment and an unclosed comment in an indented fence). Other docs (any that open with a field table or a quoted block of their own form) are not read here.

Output: one `missing README: <folder>/README.md` line per gap, one `README opening: <path> lacks a status line
and/or a table of contents` line per README, then a summary. Example of a failing run and a passing one:

```text
missing README: scripts/README.md
README opening: src/core/README.md lacks a table of contents (see AGENTS.md, Documentation)
readmes: 1 of 14 folders have no README; 1 of 22 READMEs do not open with a status line and a table of contents. FAILED   (exit 1)

readmes: 14 folders each have a README; 22 READMEs open with a status line and a table of contents. OK   (exit 0)
```

Run it with `pnpm check:docs` or `python3 scripts/checks/readmes.py`. To check another branch without
checking it out: `git ls-tree -r --name-only origin/<branch> | python3 scripts/checks/readmes.py --stdin`.

Every run first replays its built-in probes, small example file lists each with the folders it must
report, and fails with `probe misread` if the rule no longer reads one as expected.

Known limits: a folder only counts when a tracked file sits at or below it, so a brand-new folder is
checked once its first file is added to git; a package with no `src/` folder is covered by its root README;
the words of a status are not read, so a stale status is not seen; the opening rule needs the files, so with
`--stdin` (a file list only) just the folder rule runs; only READMEs are checked for their opening.

## onexposure.py

`onExposure` is the one name every reader meets first, and it is easy to describe it as something it is
not (a hook, an analytics event, a log). What it signifies is fixed, so the check makes every place
that describes it say so: each in-scope file that mentions `onExposure` must contain the sentence
**"called when a user is put in a variation and shown it"**. The comparison ignores case, whitespace, line
wraps, blockquote markers and bold or comment asterisks, so `**Called when a user is put in a variation and
shown it.**` and the same words wrapped across two lines both match.

Scope, in one place:

| In scope                                                                                               | Rule                                                                |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| the root `README.md`                                                                                   | contains the sentence when it mentions `onExposure`                 |
| every `README.md` under `packages/`, at any depth                                                      | the same                                                            |
| the documents the optional scope file adds (listed paths, path patterns minus its exclusions)          | the same                                                            |
| the doc comment right above the `onExposure` property in `packages/openchameleon/src/runtime/types.ts` | the comment exists and contains the sentence, whatever else it says |

Out of scope, because they quote history or the wording itself: `AGENTS.md`, tests, and every document the scope
file does not add. A mention counts
only outside code fences (``` and ~~~), so a file tree or sample that names `onExposure` is not a description. A file that does not mention `onExposure` is never judged.
The `EXTRA_DOCS` list at the top of the script holds documents beyond the globs; `guide/usage.md`, `guide/trustworthy-results.md` and
`guide/migrating-from-aws-chameleon.md` are listed there. A document or pattern the scope file names that is not tracked is a `scope error`.

Output: `<file>: mentions onExposure without the agreed sentence` (or `the onExposure doc comment lacks the
agreed sentence`) per failure, then a summary; `FAILED` and exit 1 on any, `OK` and exit 0 otherwise. Fewer
than three documents mentioning `onExposure`, or no types file, is a `scope error`.

Known limits: it proves the sentence is present in a file that mentions `onExposure`, not that every paragraph
describing it repeats it; and a file that uses the sentence about something else would pass. Built-in probes
(present, missing, wrapped, reworded, each scope rule with made-up paths, a tree with no scope file, the doc comment
above the wrong property) are replayed on every run.

## docscope.py

Not a check: the one module the three document checks above share to read their optional scope file. A tree that
holds documents the public copy lacks describes them in a JSON file named `doc-checks-scope.json`, tracked anywhere
in the tree. The checks find it by that name among the tracked files, never by folder, so no check names a
private path. With no such file a check reads the public documents only and still passes.

```text
Figure — who reads the scope file (expected)

  git ls-files ──► docscope.load ──► the one tracked file named doc-checks-scope.json   (none: an empty scope)
                        │
                        ├──► links.py       literal_path_folders       folders whose literal paths must exist
                        ├──► onexposure.py  onexposure_docs, onexposure_doc_patterns, onexposure_excluded
                        ├──► readmes.py     readme_exempt_prefixes     READMEs under them need no opening
                        └──► the release test, through `docscope.py --dump` (release_docs)
```

Every key is a list of strings and every key is optional. An unknown key, a value that is not a list of
non-empty strings, a bad regular expression, invalid JSON, two tracked files of that name, or a file of that name
on disk that is not tracked (the search skips `node_modules`, `.git`, `.worktrees`, `dist`, `coverage` and
`.scratch`) is an error and the check that read it fails (`FAILED`), never a silent default.
`python3 scripts/checks/docscope.py --dump` prints the validated scope as JSON, which is how the release test
reads it. Example: `{"readme_exempt_prefixes": ["notes/"]}` exempts
every README under `notes/` from the opening rule; the same path with no scope file is judged like any README.
The scope file must be tracked: `git add` it, or an untracked copy is reported as an error.

The doc checks and the release test read tracked files, so they need a git repository: a bare extracted copy fails closed with `not inside a git repository`. A folder copied out of a clone without its `.git` folder needs `git init && git add -A` first.

## gates.py

The list of gates is written out in four files besides its source, and it drifted twice in one day, so a
check reads the one source, `scripts.check` in the root `package.json`, and compares every written-out
copy with it, in order. The source is the `check` script split on `&&`; each part must be exactly
`pnpm run <gate>`, and anything else in that string is reported, never guessed at.

```text
Figure — what gates.py compares (each list in order; the anchor is what the check looks for)

  package.json  scripts.check  = pnpm run a && pnpm run b && ...        (the truth)
        │
        ├──► .github/workflows/ci.yml          anchor: `jobs:`; the `run: pnpm <gate>` steps of one job
        ├──► .husky/README.md                  anchor: the first `pnpm check: `; `a, b, c` items
        ├──► .github/workflows/README.md       anchor: the figure titled "Figure … one CI run"; its chain of
        │                                      arrows after the last `pnpm install` step
        │                                      anchor: the heading starting `## The gates`; the table's
        │                                      first column (`| `gate` |` rows)
        └──► README.md                         anchor: "`pnpm check`, which runs "; `a, b, ... y and z`
```

Each list is read as text with the standard library only, found by where it starts and ended at a
structural boundary, never by the wording after it and never by a gate's name:

| List            | Starts at                                                                                                            | Ends at                                                                                                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI steps        | below `jobs:`                                                                                                        | the end of the job; a `run:` step is `pnpm <gate>` or `pnpm run <gate>`, in a `- run:` line or inside a `- name:` step, with a trailing `# comment` dropped; `pnpm --version` and `pnpm install ...` are skipped |
| hooks list      | the first `pnpm check: `                                                                                             | the first item with no comma after it (items may wrap over lines); the words after are not read                                                                                                                  |
| CI figure chain | after the last `pnpm install` step in the arrow chain of the figure whose title line holds "Figure" and "one CI run" | the last line that continues the arrow chain; a note line without an arrow after it is not part of it                                                                                                            |
| gate table      | the heading that starts `## The gates`                                                                               | the next `## ` heading; the first column of rows written as `\| `gate` \|`                                                                                                                                       |
| root sentence   | "`pnpm check`, which runs "                                                                                          | the item after `and` (`a, b and c`, or an Oxford comma `a, b, and c`); the words after are not read                                                                                                              |

A gate name is any run of letters, digits, `_`, `:` and `-` (the shape of an npm script name), not only
the names in `scripts.check`. Words after the hooks list or the root list are gate-shaped too, so the end of a list is found by
structure, not by knowing the gates: every item followed by a comma is a list item (an unknown one is
reported as an extra gate); the root item after `and` or `, and` is a list item; the final segment, the
text after the last comma when no `and` introduced it, counts only through its first word, and that word
is a list item when it contains a colon (prose words never do), or when the end of the text, a blank line or punctuation comes right after it (an em or
en dash, a spaced hyphen, `.`, `;`, `:`, `(` or `)`). Otherwise the segment is prose and is not read
(`..., check:examples, which is the list CI runs` and `..., check:examples, with no manual setup` pass;
`..., check:examples, stale - in that order` reports `stale`). Nothing is matched against the names in
`package.json`, so a renamed or removed gate is still reported as extra or missing. The sentences around a list may be reworded freely; its anchor may not. A list whose anchor
is gone is a failure too (`list not found (looked for <anchor>)`, naming what to restore), so a renamed figure title or heading cannot make the check
pass.

A CI step with arguments (`pnpm test --silent`) counts as that gate and is also reported as `not in the
pnpm <gate> form`: arguments make CI run something other than what `pnpm check` runs, and counting the gate
keeps one message instead of a cascade. Gate steps in more than one job fail with `gate steps found in N
jobs; expected one`.

Output: one line per problem, naming the file, the list and the first difference, then a summary; `FAILED`
and exit 1 on any problem, `OK` and exit 0 otherwise. Example of a failure and a pass:

```text
.husky/README.md: the `pnpm check:` list in the hooks figure: missing gate `check:leaks`
gates: 1 problem(s) in the written-out lists of the gates. FAILED          (exit 1)

gates: every list of the 15 gates matches scripts.check. OK                (exit 0)
```

The first difference is reported in this order: a gate that `scripts.check` has and the list lacks
(`missing gate`), a gate the list has and `scripts.check` lacks (`extra gate`), the first position where
the order differs (`order differs at position N: expected X, found Y`), then a repeated gate
(``gate `test` appears twice``).

Run it with `pnpm check:docs` or `python3 scripts/checks/gates.py`. Every run first replays built-in probes
(agreeing lists; a missing gate, an extra gate, two gates swapped and a repeated gate; each list missing or
its anchor removed; reworded sentences, a plain hyphen, a dropped tail, an Oxford comma and a heading with
extra words, all of which must pass; a new first gate and a renamed first gate; CI steps with a comment, a
name line, the `pnpm run` form, arguments and two jobs; a note line after the chain; a source part that is
not `pnpm run <gate>`) and fails with `probe misread` if the rule no longer reads one as expected.

Known limits: a colon-less last item must be followed by punctuation, the end of the text or a blank
line; prose whose first word is followed by a comma or a full stop (`..., however, ...`, `i.e.`) is read as an
item and reported as extra; a `(` after an item ends the list early, so a gate written with a parenthetical
(`lint (eslint), lint:arch`) reports the next gate as missing; a stale last item followed by more words with no punctuation between (`..., build, stale in that
order`) is read as prose and is not seen; a line end is not a terminator, because lists wrap over lines; a blank line inside the chain is skipped, but a
non-blank line without an arrow ends it; only those lists are read; a gate named in some other sentence is not compared; the
words around a list may change but its anchors may not; a `run: |` block holding several commands is not read as
gate steps. When a new gate is added, edit the lists the failing lines name.

## codemap.py

[`guide/code-map.md`](../../guide/code-map.md) says what each source file is for. A file added without a row, or a row
left behind by a removed one, makes the page quietly wrong, so the check compares the page with the tracked files.

```text
Figure — what codemap.py compares (expected)

  git ls-files packages/*/src/**  (not .md, still on disk)         guide/code-map.md
                │                                                    heading  ## `packages/s3/src`
                │                  folder + file name                rows     | `failure.ts` | ... |
                └──────────────────────────── both ways ─────────────────────┘
  packages/cli/src/import: one entry (its README lists its files); it needs its heading, no rows
```

A folder's section runs from its heading to the next heading, and only rows whose first cell is one name in backticks
count. Output, one line per problem, then a summary (`OK`, exit 0, or `FAILED`, exit 1):

| Message                                        | Meaning                                      | What to do                            |
| ---------------------------------------------- | -------------------------------------------- | ------------------------------------- |
| `missing from the page: <file>`                | a source file has no row                     | add its row to its folder's table     |
| `listed but not there: <file>`                 | a row names a file that is gone or renamed   | remove or rename the row              |
| `no heading for the folder <folder>`           | a folder with source has no section          | add `## ` and the folder in backticks |
| `the folder of a heading holds no source file` | a section for a folder that is gone          | remove the section                    |
| `scope error` / `probe misread`                | no source or no page read; or the rule broke | restore the page or fix the script    |

Run it with `pnpm check:docs` or `python3 scripts/checks/codemap.py`. Known limits: only the names are compared, not what
a row says or who it says imports the file; a new file is seen once it is added to git.

## changesets.py

Changesets writes the version bumps from small note files in `.changeset/` (the changelog is the curated root `CHANGELOG.md`). The check
makes sure a pull request that changes what a package ships carries one, and that a pull request that
does not (docs, tests, config, CI) is not asked for one.

```text
Figure — the rule (expected)

  merge-base(base, HEAD)..HEAD
     │
     ├─ packages/<pkg>/src/** except *.md, README.md, LICENSE, NOTICE,         ──┐
     │  tsup.config.*
     ├─ packages/<pkg>/package.json, a field other than version, scripts,      ├─► shipped change
     │  devDependencies                                                      ──┘        │
     └─ tests, docs, root config, CI, scripts, version-only package.json               │ none ──► OK
                                                                                        ▼
        a new .changeset/<name>.md (not README.md) naming a workspace package ──► OK
        otherwise ──► `<package>: changes what it ships, but no changeset note was added` ──► FAILED
```

Why a Markdown file under `src/` is not shipped: the build compiles TypeScript only (no loader, copy step or
`?raw` import reads a `.md`) and each package publishes only `dist`, `README.md`, `LICENSE` and `NOTICE`, so a
module README beside the code never reaches a consumer, while every other file under `src/` is built. Editing
one needs no note; the package's root `README.md` does, because it is published.

Why `package.json` is judged by field: a release rewrites `version`, a script edit changes nothing in the
tarball and a dev dependency is never installed by a consumer, but dependencies, `exports`, `files`, `bin`,
`engines` and the rest reach the published manifest. Changesets' own file patterns match whole files, so
they cannot say this, which is why the check is a script and not `changeset status --since`.

A note is valid when its front matter names at least one workspace package with `patch`, `minor` or
`major`; an empty note (`---` over `---`) means "no release" and does not count. When a note is
rejected the check prints one line first, naming the note and the reason (`no front matter`, `empty front
matter`, `` `x` is not a workspace package ``, `` bump `none` ``, `unreadable line`).
A package counts if it exists at the merge base or at `HEAD`, so deleting a package, like changing one,
needs a note. Paths are read NUL-separated and unquoted, so a non-ASCII file or note name is seen. A
`package.json` that is not valid JSON at either end fails with a line naming the file (no traceback). The three packages are one
fixed group, so a note naming any of them releases all three. Write one with `pnpm changeset` (see
[`.changeset/README.md`](../../.changeset/README.md)).

Where it runs:

| Situation                                      | Behaviour                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `CHANGESET_BASE=<ref>` is set                  | compares against that ref: `CHANGESET_BASE=origin/main pnpm check:changeset`                               |
| CI, a `pull_request` event                     | compares against `origin/$GITHUB_BASE_REF` (CI fetches full history); a missing base ref or base **fails** |
| a push to `main`, or `pnpm check` with no base | prints `changeset check skipped: no base (set CHANGESET_BASE=<ref> to run it)` and passes                  |

Only committed work counts (`git diff` between the merge base and `HEAD`), so commit your note before
running it. The built-in probes (docs-only, test-only, code with and without a note, empty note, note for
an unknown package, a non-ASCII source file and note name, a deleted package, a `package.json` that is not JSON, the rejection line for each kind of bad note, a `README.md` or subfolder file that is not a note, dependency, `exports`, version,
scripts and dev-dependency edits to `package.json`, README and build-config edits, a changed or new module README and any other `.md` under `src/` (no note
needed) against `.md.ts`, `.json` and a name that only ends in `md` there (a note needed), a deleted note,
and each way of choosing the base) run in throwaway git repositories on every run, in every mode.

Known limits: it proves a valid note exists, not that its text describes the change or its bump is right; a
note naming a package the change did not touch still counts (the group releases together); a shallow clone
without the base fails instead of guessing; uncommitted edits are not seen. The `*.md` allowance under
`src/` holds only while no build step reads Markdown: if a loader or copy step ever bundles a `.md` file
into `dist`, the allowance must go (the tarball check catches a packed `src/` path, not one bundled into
`dist`).

## tarballs.mjs

A package is published by what `npm pack` puts in its tarball. The check does not re-derive npm's `files`
rules; it holds the tarball to a fixed allow-list. For every `packages/<pkg>`, it runs
`npm pack --dry-run --json --ignore-scripts`, which lists the files without writing a tarball, running a
lifecycle script or contacting the registry, and fails when a listed file:

1. is not `package.json`, `README.md`, `LICENSE` or `NOTICE` at the package root, and not under `dist/` (the
   `ROOT_FILES` constant at the top of the script; a package that needs more adds one line);
2. matches a deny rule, at any depth and inside `dist/` too: a `src/` segment, a test or spec file (including
   `.test.d.ts`, `.spec.d.ts`, `.test.d.cts`), a `tests/` or `__tests__/` folder, `*.tsbuildinfo`, `.env*`, or a
   configuration file (`tsconfig*.json`, `vitest*.config.*`, `tsup.config.*`, `eslint*`, `.prettierrc*`, `.npmrc`).

Source maps inside `dist/` are shipped on purpose. A package whose tarball has no `dist/` file fails too: the
build has not run.

```text
Figure — what is compared (expected)

  npm pack --dry-run --json ──► LICENSE NOTICE README.md dist/** package.json   ──► every path allowed ──► OK
  a stray dist/x.test.d.ts  ──► … dist/x.test.d.ts                              ──► stray file: test    ──► FAILED
```

Output: one `<package>: stray file <path>: <reasons>` line per file, then a summary; `FAILED` and exit 1 on
any, `OK` and exit 0 otherwise. Run it after `pnpm build`: `pnpm check:tarballs`. Built-in probes (a clean
list with `.d.ts`, `.d.cts` and map files, a file outside the allow-list, `src` at the root and inside `dist`, test
declarations, build-info, env and configuration files, a name that only starts like `dist`, and a symlink to the script in a folder with a space being recognised as the
script being run) are replayed on every run. Given tarball paths (`node scripts/checks/tarballs.mjs a.tgz`), it lists
each with `tar -tzf` and holds those files to the same rules, for checking a tarball made elsewhere. The release
workflow runs the no-argument form, through `pnpm check`; the content scan of the packed files for private pointers
(`scripts/verify-tarballs.mjs`) is a different check, described in [`scripts/README.md`](../README.md).

## leaks.py

A release publishes what `pnpm pack` puts in each tarball, so the check reads those packed files, not the
working tree. With no argument it runs `pnpm pack --pack-destination <temporary folder>` in every
`packages/<pkg>` and scans the tarballs; with paths it scans each one: a `.tgz` (every file inside, named
`<tarball>!<path>`), a folder (every file below it, tarballs in it opened) or a single file. The release
workflow runs the no-argument form, through `pnpm check`, on the commit it publishes.

A file fails when its bytes hold:

| Kind                               | Pattern                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| a private key block                | `-----BEGIN ... PRIVATE KEY-----` (RSA, EC, OPENSSH, PGP `PRIVATE KEY BLOCK`, plain)                                      |
| an AWS access key id               | `AKIA` or `ASIA` plus 16 upper-case letters or digits, not inside a longer word                                           |
| an npm access token                | `npm_` plus 36 letters or digits                                                                                          |
| a GitHub token                     | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` plus 36 or more characters, or `github_pat_`                                       |
| a Slack token                      | `xoxa-`, `xoxb-`, `xoxp-`, `xoxr-` or `xoxs-` plus 10 or more characters                                                  |
| an npm auth token in a config line | `_authToken=` followed by a literal (a `${VARIABLE}` reference passes)                                                    |
| an npm login in a config line      | `_auth=` or `_password=` at the start of a line or after `:`, no spaces around `=`, then a literal (`${VARIABLE}` passes) |
| an env file                        | the file's own name is `.env` or starts `.env` (`.env.local`)                                                             |

```text
Figure — what is read (expected)

  pnpm pack x3 ──► openchameleon-0.1.0.tgz ─┐
                   openchameleon-s3-0.1.0.tgz ├─► every file inside, as bytes ─► 6 content rules + the name rule
                   openchameleon-cli-0.1.0.tgz┘                                    │ none ──► OK (exit 0)
                                                                                   ▼
                              `openchameleon-0.1.0.tgz!package/dist/x.js: an AWS access key id` ──► FAILED (exit 1)
```

The matched text is never printed: a finding is the file and the kind. High-entropy strings and generic
`password=` assignments are left out on purpose: a built package is full of hashes, integrity fields and
source-map data, and a rule that cries wolf gets routed around. A secret of another provider, split across
lines, encoded or in a UTF-16 file is not seen.

Built-in probes run first on every run: each rule on a planted fake (assembled from parts, so this repository
holds no credential-shaped string), look-alikes that must pass (a key one character short or long, a key inside
a longer word, a public key block, an auth token read from a variable, a base64 integrity value), the env-file
name rule and its near misses, a folder and a tarball with a planted key, and that the report never contains
the planted text. Nothing scanned (or a failed pack) is a `scope error`.

Example: `python3 scripts/checks/leaks.py ./release` over the three tarballs prints
`leaks: 46 files read, no credential found. OK`.

## examples.mjs

An example that does not compile is worse than none. The check takes every fenced `ts`, `tsx`,
`mts`, `cts` or `typescript` block from the documents listed at the top of the script (today the
root `README.md`, each `packages/<pkg>/README.md`, and the five entries of `EXTRA_DOCS`:
`guide/usage.md`, `guide/trustworthy-results.md`, `guide/migrating-from-aws-chameleon.md`, the storage README, `packages/openchameleon/src/storage/README.md`, and
`packages/s3/src/README.md`) and type-checks each as a consumer would. The other `src/**` READMEs are outside its list. The storage
README's `ts` blocks are type-checked here, and its two adapter sketches are also run against the
conformance suite by a vitest test (`packages/openchameleon/tests/storage/readme-sketches.test.ts`),
part of `pnpm test`; the test strips types, so only this check catches a type error in them.

```text
Figure — how a block is checked (expected)

  README block ──► <tmp>/esm/bN.ts  and  <tmp>/cjs/bN.ts           (a temporary folder, removed afterwards)
                   node_modules/<pkg> ──► packages/<pkg>            (the built dist, by name)
                   package.json  "type": "module" | "commonjs"
  tsc --noEmit  × { node16, nodenext } × { ESM consumer, CJS consumer }   = 4 runs, strict, skipLibCheck off
  first error of the first failing run ──► <file>:<line>: block starting at line N fails as <mode/resolution>: TSnnnn …
```

- The fence's language is the text up to a space, `{` or `,`, so ` ```ts{1,2} ` and ` ```ts,no-check ` work, and
  fences inside a `>` blockquote are read. A fence whose language starts with `ts` but is none of the five
  (`tsv`, `ts-node`) fails the check, naming the file and line, so a spelling never hides a block. A file with CRLF
  line endings is read; one with a fence that is never closed fails with a named line, not a stack trace.
- A block with no `import` or `export` is treated as a module (an `export {}` is appended).
- In the CommonJS runs, errors that only say the block uses top-level `await` or `import.meta` are
  ignored, because a CommonJS file cannot; the same block is still checked as ESM.
- `skipLibCheck` is off, so a broken declaration file in a built package fails the check too.
- A block that is deliberately not a complete example (a fragment that uses names defined elsewhere) carries the
  marker `no-check` on its fence line, ` ```ts no-check `. Skipped blocks are counted and listed
  (`skipped (no-check): <file>:<line>`), so a marker cannot hide a block silently.
- The workspace packages' own dependencies are linked next to them, as a flat install would put them.

Output: one line per failing block, then a summary; `FAILED` and exit 1 on any, `OK` and exit 0 otherwise. No
`ts` block at all across the list is a `scope error`. The temporary folder is removed when the run ends, and on a Ctrl-C (which interrupts the compiler child too);
a signal sent to the Node process alone is not handled, so it can leave `oc-examples-*` in the system temp folder. Run it after `pnpm build`:
`pnpm check:examples` (about 8 seconds).

Every run first replays its probes, compiled with the same machinery against a stub package: a correct block
passes; a wrong argument type fails in all four runs; an ESM-only package imported by a CommonJS consumer
fails under `node16` (it passes under `nodenext`, which allows `require` of an ES module) and passes as ESM; a
`tsx` block with a type error fails;
top-level `await` passes; the script is recognised as the one being run through a symlink in a folder whose name
has a space (so a guard that skips the run silently cannot return); and the extraction rules (languages including `tsx`, `mts` and `cts`, the marker, `{`/`,` after the language, blockquotes, CRLF, an unclosed
fence, a blockquoted fence closed by an unquoted one and the reverse, a `tsv` fence, tilde and indented fences, longer fences) are checked on sample Markdown. A fault that fails only under `nodenext` cannot be built from a stable
language rule, so none is probed.

Known limits: it type-checks, it does not run; a `tsx` block is checked as plain TypeScript, so one that contains JSX is not supported and fails (there is no
`jsx` setting); a block is checked against the built output of this
checkout, not against the published tarball.

## Every message, and what to do

| Message                                                                                                             | From                       | Meaning                                                                                                                                                                                                                                             | What to do                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `broken link`                                                                                                       | links.py                   | a link's target file does not exist                                                                                                                                                                                                                 | fix the path, or restore the file                                                                                       |
| `broken anchor`                                                                                                     | links.py                   | the target file has no heading with that slug                                                                                                                                                                                                       | fix the anchor; check the heading's exact words                                                                         |
| `stale path`                                                                                                        | links.py                   | a literal `scripts/…` path (or one under a scope-listed folder) in prose or a code block does not exist                                                                                                                                             | update the path                                                                                                         |
| `scope error`                                                                                                       | all                        | the check read fewer files or mentions than it must, or a required file went unscanned                                                                                                                                                              | the check, not the docs, is broken: fix its file discovery                                                              |
| `scope error  <message>` (links.py); `<check>: FAILED (<message>)` (readmes, onexposure)                            | links, readmes, onexposure | the optional scope file is invalid JSON, has an unknown key, a value that is not a list of strings, a bad regular expression, or two files of that name are tracked                                                                                 | fix the file; the message names the key                                                                                 |
| `... a scope file is present but not tracked: <path>; git add it or remove it`                                      | links, readmes, onexposure | a file named `doc-checks-scope.json` exists on disk but git does not track it, so the checks would silently ignore it                                                                                                                               | `git add` it, or delete it                                                                                              |
| `... git ls-files failed`                                                                                           | readmes, onexposure, links | git could not list the tracked files: `git ls-files failed` (it exited non-zero) or `git ls-files failed: git could not be run (<reason>)` (git is missing from the PATH)                                                                           | run it inside the repository with git installed                                                                         |
| `missing README`                                                                                                    | readmes.py                 | a package root, a folder below a package's `src/`, or a scripts folder has no `README.md`                                                                                                                                                           | write the README beside the code: what it does, how it connects, how to run it, its errors                              |
| `README opening`                                                                                                    | readmes.py                 | a README has no status line, or no `## Table of contents` after it with a linked list                                                                                                                                                               | add the line (for example `Status: built; living.`) after the first paragraph and the contents before the first section |
| `mentions onExposure without the agreed sentence`                                                                   | onexposure.py              | an in-scope file names `onExposure` but never says it is called when a user is put in a variation and shown it                                                                                                                                      | add the sentence where the file describes `onExposure`                                                                  |
| `the onExposure doc comment lacks the agreed sentence` / `has no doc comment`                                       | onexposure.py              | the JSDoc above the option in `types.ts` is missing or words it differently                                                                                                                                                                         | restore the wording ("Called when a user is put in a variation and shown it. Send it to your analytics.")               |
| `<file>: <list>: missing gate`/`extra gate`/`order differs at position N`/``gate `X` appears twice`` (or `N times`) | gates.py                   | a written-out list of the gates differs from `scripts.check` (the first difference is printed); a missing last gate whose own name was read as prose after the list carries a hint, "the last word `X` was read as prose"                           | edit that list to match `scripts.check`; to add or remove a gate, change `scripts.check` first                          |
| `<file>: <list>: list not found (looked for <anchor>)` / `file not found`                                           | gates.py                   | the anchor named in the message is gone: `jobs:` with `run: pnpm <gate>` steps (ci.yml); `pnpm check: ` in the hooks figure; a figure titled `Figure ... one CI run` whose arrow chain has a `pnpm install` step; a `## The gates` heading with a ` | gate                                                                                                                    | `table and a later`## ` heading (workflows README); "`pnpm check`, which runs " (root README). Or the file is missing | restore that anchor, or teach the check the new one |
| ``<file>: <list>: step `pnpm <gate> <args>` is not in the `pnpm <gate>` form``                                      | gates.py                   | a CI step runs a gate with arguments, so CI runs something other than `pnpm check` does                                                                                                                                                             | drop the arguments, or move them into the gate's own script                                                             |
| `<file>: <list>: gate steps found in N jobs; expected one`                                                          | gates.py                   | gate steps sit in more than one CI job                                                                                                                                                                                                              | keep the gates in one job, or teach the check which job to read                                                         |
| `package.json: scripts.check has a part that is not pnpm run <gate>` / `no scripts.check string`                    | gates.py                   | the source is not a chain of `pnpm run <gate>` parts                                                                                                                                                                                                | write each part as `pnpm run <gate>`                                                                                    |
| `<package>: changes what it ships, but no changeset note was added`                                                 | changesets.py              | the pull request changes shipped files of that package and adds no valid note                                                                                                                                                                       | run `pnpm changeset`, commit the new `.changeset/*.md` file                                                             |
| `<note>: not a valid note: <reason>`                                                                                | changesets.py              | a note was added but does not count (no front matter, empty, unknown package, bad bump)                                                                                                                                                             | fix the note's front matter; it is printed before the failure line                                                      |
| `<path> is not valid JSON`                                                                                          | changesets.py              | a `package.json` at the merge base or `HEAD` cannot be parsed                                                                                                                                                                                       | fix the file                                                                                                            |
| `a pull request event without GITHUB_BASE_REF` / `git merge-base … failed`                                          | changesets.py              | CI could not find the base branch (a shallow clone, or a missing ref), or `CHANGESET_BASE` is not a ref                                                                                                                                             | fetch the base (`git fetch origin <branch>`), check the ref name                                                        |
| `stray file <path>`                                                                                                 | tarballs.mjs               | `npm pack` would ship a file outside the allow-list, or a src, test, build-info, env or config file                                                                                                                                                 | fix the package's `files` field, or the build output                                                                    |
| `no dist file in the tarball` / `npm pack --dry-run failed`                                                         | tarballs.mjs               | the build has not run, or npm could not list the package                                                                                                                                                                                            | run `pnpm build`; read the npm error                                                                                    |
| `<tarball>!<path>: <kind>` / `leaks: ... FAILED`                                                                    | leaks.py                   | a packed file holds a credential of that kind (the text is not printed), or its name is an env file                                                                                                                                                 | remove it from the package and rotate the credential: it was in the build output                                        |
| `pnpm pack failed` / `scope error`                                                                                  | leaks.py                   | the pack failed (build first), or nothing was scanned                                                                                                                                                                                               | run `pnpm build`; read the pnpm error                                                                                   |
| `block starting at line N fails as <mode/resolution>`                                                               | examples.mjs               | a README example does not compile as a consumer in that configuration                                                                                                                                                                               | fix the example, or the package's types and `exports`; a deliberate fragment gets `no-check`                            |
| `unrecognised TypeScript fence` / `never closed`                                                                    | examples.mjs               | a fence language starts with `ts` but is not `ts`, `tsx`, `mts`, `cts` or `typescript`; or a fence has no end                                                                                                                                       | fix the spelling or close the fence                                                                                     |
| `probe misread`                                                                                                     | readmes.py, gates.py       | the rule no longer reads a built-in example as expected                                                                                                                                                                                             | the check regressed: fix it before trusting any result                                                                  |
| `not inside a git repository`                                                                                       | all                        | the script could not find the repository root                                                                                                                                                                                                       | run it from inside the repository                                                                                       |

## Testing a change to a check

Verify a change in both directions before committing it: plant the fault the check must catch in a
backed-up copy of a doc and watch it fail, then confirm the real docs still pass, then restore the
file from that backup and compare it byte for byte. For `readmes.py`, `onexposure.py`, `gates.py`, `changesets.py`, `tarballs.mjs`, `leaks.py` and `examples.mjs`, add a probe for any new
pattern you teach them.

Proving `readmes.py` by hand: delete the `Status:` line of `packages/openchameleon/src/runtime/README.md` and run the
check, which fails with `README opening` naming it; restore it and it passes. Then move `packages/openchameleon/src/runtime/README.md` out of the tree and run the
check, which fails naming `packages/openchameleon/src/runtime`; put it back and it passes with
`git diff --exit-code` clean. An untracked folder with a file under `src/` is ignored, and a `scripts/`
folder without a README fails.
