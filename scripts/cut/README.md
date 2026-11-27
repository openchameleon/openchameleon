# scripts/cut

Status: implemented; living. Scope: the tools that make the folder and the git history for the public cut, and the checks that
certify them. Nothing here ships in a package.

## Table of contents

- [How the cut is made](#how-the-cut-is-made)
- [make-public-tree.mjs](#make-public-treemjs)
- [replay.mjs](#replaymjs)
- [A worked example](#a-worked-example)
- [What each piece covers](#what-each-piece-covers)
- [The rules](#the-rules)
- [Examples](#examples)
- [Errors and what a user sees](#errors-and-what-a-user-sees)
- [Known limits](#known-limits)

OpenChameleon goes public as a fresh copy: a folder (and then a replayed git repository) made from this private
one. The public repository is flipped from private only once these checks are green over its files and its
history, and its packed tarballs install clean in a fresh directory. These scripts do that checking. They are
not part of `pnpm check` or CI on this private repository: run over it they would rightly fail, because it still
holds the private documentation folder, the old owner's repository URL and the author email that the cut rewrites.

```text
Figure — pnpm check:cut <dir>   (expected shape; every step runs even when an earlier one fails)

                      ┌── .leak-needles (main checkout) / LEAK_SCAN_EXTRA ──┐
                      │  one parser: loadExtraNeedles() in verify-tarballs  │
                      └───────────────┬─────────────────────────────────────┘
                                      ▼
   <dir> ──► 1 snapshot scan   leak-scan.mjs --snapshot   every file, text and binary, as bytes
         ──► 2 history scan    leak-scan.mjs --history    only when <dir> is a git repository
         ──► (optional --build: pnpm install --frozen-lockfile, pnpm build; after 1 and 2)
         ──► 3 tarball scan    verify-tarballs.mjs --require-extra --cut --root <dir>
         ──► 4 clean-room      install-check.mjs          pack, install in a fresh temp folder, import + require
```

## How the cut is made

Three steps, none of which touches GitHub or this repository's working folder. Each only writes a folder you
name.

```text
Figure — making and certifying the cut   (expected shape)

  this repository at <ref>
        │  git archive
        ▼
  ┌─ make-public-tree.mjs ───────────────────────────────────────────────┐
  │  1 export the tracked tree at the ref into an empty <tree>           │
  │  2 remove every path in private-paths.txt  (fails if one is missing) │
  │  3 copy public/** over the same paths      (fails if one would land  │
  │                                             in a removed path)       │
  │  4 drop package.json script commands that named a removed path       │
  │  5 remove private-paths.txt and public/ from <tree>                  │
  └───────────────┬──────────────────────────────────────────────────────┘
                  ▼
               <tree>  ── plain folder, no git history, no private paths
                  │
                  │   replay-plan.json  ──►  an ordered list of layers (message, date, globs)
                  │   --author "<name> <noreply email>"                  (passed at the cut, never committed)
                  ▼
  ┌─ replay.mjs ─────────────────────────────────────────────────────────┐
  │  new repository <repo>; one commit per layer with the files its globs │
  │  match that no earlier layer took; a last commit for the leftovers;   │
  │  the last tree is compared with <tree> byte for byte                  │
  └───────────────┬──────────────────────────────────────────────────────┘
                  ▼
               <repo>  ──►  pnpm check:cut <repo>   (the checks below; the cut waits for it to be green)
```

`pnpm cut:tree` and `pnpm cut:replay` run the two tools. Neither is part of `pnpm check` or CI.

The doc checks and the release test, run on the cut's output, read tracked files, so they need a git repository: a
bare extracted copy fails closed with `not inside a git repository`. The replayed output is one; a folder made by
`cut:tree` needs `git init && git add -A` first.

## make-public-tree.mjs

`node scripts/cut/make-public-tree.mjs --out <dir> [--ref <git ref>] [--repo <folder>]`, or
`pnpm cut:tree --out <dir>`.

| Flag            | Meaning                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| `--out <dir>`   | required; a missing or empty folder (it is created if missing); a folder with anything in it is refused  |
| `--ref <ref>`   | the commit to cut; default `HEAD`. Only tracked files at the ref are read: the working folder never is   |
| `--repo <path>` | the repository to cut; default the one this script lives in (the tests point it at a made-up repository) |

Everything the tool uses is read from the exported tree, so a ref is cut exactly as it was committed.
`git` and `tar` run in a fresh environment (only `PATH`, an empty home folder, no system or global git config,
no inherited `GIT_*` variable), so the caller's own setup (a global attributes file with `export-ignore`, `core.autocrlf`, a
`GIT_DIR`) cannot change the tree. Before anything is removed, the exported folder is compared with
`git ls-tree -r` of the ref: every path, mode and blob (the blob ids computed by the tool, not by git). Any
difference fails the run. This also catches an `export-ignore` or `export-subst` rule in the repository's own
`.gitattributes`, which `git archive` honours; the run then names the paths and nothing has been removed.

- **`private-paths.txt`** is the one manifest of what the public tree leaves out: one path or folder (a trailing
  slash) per line, `#` for comments, no globs. Each entry has its reason in a comment above it. A line that
  matches nothing at the ref fails the run, so the list cannot name a path that is gone; a folder line must
  name a folder. Today it holds one line: the private planning folder, which also holds the decision-log check and the
  scope file the doc checks read, so neither needs a line of its own. A removed path's empty
  parent folders go too, so `docs/` does not stay behind.
- **`public/`** holds the public versions of files that must differ, at the path they take in the tree (the
  agent rules, `AGENTS.md`, for one). It may be empty. See its own README for the naming rules; the one
  exception to "same path" is `README.public.md`, which becomes the root `README.md`.
- **`package.json`**: its `scripts` may run a check that only works with the private documents, and a clean
  `pnpm install` then `pnpm check` is the bar for the public tree. The simplest fix that works is a rewrite
  step, not a second `package.json` that would drift from the real one: every command in a script (the parts
  joined by `&&`) with an argument that is a removed path, or inside one, is dropped. The edit is made on the
  file's own text, so only that script's line changes. Today it turns
  `check:docs` from `links.py && <decision-log check> && readmes.py && onexposure.py && gates.py` into the same list
  without the decision-log check (its path is inside the removed folder), and the gate lists in the docs that `gates.py` compares still agree because the
  script's name is unchanged. A script that would be left with no command fails the run: supply a public
  `package.json` in `public/` in that case.

Each removed, replaced and added path, and each `package.json` change, is printed by path.

## replay.mjs

`node scripts/cut/replay.mjs --tree <dir> --plan <plan.json> --out <repo dir> --author "<name> <email>"`, or
`pnpm cut:replay ...`.

| Flag                        | Meaning                                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--tree <dir>`              | required; the folder to commit, with no `.git` entry (the output of `make-public-tree.mjs`)                |
| `--plan <plan.json>`        | required; an ordered list of `{ "message", "date", "paths": [globs] }`                                     |
| `--out <repo dir>`          | required; a missing or empty folder; the files are copied in and committed there, on a branch named `main` |
| `--author "<name> <email>"` | required; the author and the committer of every commit, in the form `Name <email@address>`                 |

- **The plan.** Each layer becomes one commit with the files its globs match that no earlier layer took. A
  date is a full ISO date with a zone (`2026-11-26T11:51:22-08:00`) and may not be earlier than the layer before
  it. A glob: `*` and `?` stay inside a folder, `**` crosses folders, `{a,b}` picks one part; a plain path or a
  path ending in `/` also takes everything inside that folder. A layer that matches no file an earlier layer
  did not take fails the run, so the plan cannot rot. Files no layer matches go in a last commit named "Add
  the remaining files", dated like the last layer, and are listed so the plan can be fixed.
- **`replay-plan.json`** is the plan the cut uses, eleven layers in the order the work landed on `main`: the
  scaffold, the workspace, the assignment core and its vectors, the document and lifecycle, storage and the
  file adapter, the runtime and exposure, release tooling, the S3 package, the command line tool, the README
  and the package reference, then the public documents (the guides, the roadmap and the community files). The order is the order of the dates, so the history reads as it was built. Each
  layer is dated with the author date of the pull request that landed that layer's main work on `main`
  (`git log --first-parent --date=iso origin/main`, read with the pull request titles): the scaffold with the
  commit that landed it, the workspace with the pull request that made the three packages, and so on. A
  layer's files are their content at the cut, not as they were that day, so a date says when the layer
  arrived, not that its files were then as they are now. The messages say what the layer adds, in plain words.
- **What does not leak in.** Git runs with a fresh environment (only `PATH`), an empty home folder,
  `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, no hooks, no signing and no line-ending
  conversion; the name, email and date of every commit come from the arguments and the plan. The user's git
  config, their `GIT_*` variables and their clock are not read. The noreply address is passed on the command
  line at the cut and is not committed anywhere.
- **The check.** After the last commit, every path in the repository is compared with `<dir>`: the same set of
  paths, and for each the same mode (regular, executable, link) and the same content hash, computed here and
  not by git. Any difference fails the run with the paths. A file a `.gitignore` line would ignore is still
  committed.

## A worked example

On a throwaway folder (the paths are examples; nothing here touches GitHub).

```text
$ pnpm cut:tree --out ../scratch/tree
make-public-tree: removed <the private planning folder>
make-public-tree: package.json: dropped `python3 <the decision-log check>` from check:docs
make-public-tree: 1 removed, 0 replaced, 0 added, in /work/scratch/tree

$ pnpm cut:replay --tree ../scratch/tree --plan scripts/cut/replay-plan.json \
    --out ../scratch/repo --author "Public Author <1234+public-author@users.noreply.github.com>"
replay: 0bece55033 2026-09-12T12:33:46-07:00   27 file(s)  Set up the engineering scaffold: ...
replay: d5bd290266 2026-11-26T11:51:22-08:00   22 file(s)  Make the repository a pnpm workspace of three packages: ...
  ... nine more layers ...
replay: 11 commit(s) in /work/scratch/repo; the last tree equals ../scratch/tree

$ LEAK_SCAN_EXTRA='...one needle per line...' pnpm check:cut ../scratch/repo
```

The last command is the checks described below, run over the replayed repository; the cut goes ahead only when
it is green. The first two refuse a folder that already has anything in it, so each run needs a new one.

## What each piece covers

| Piece                                  | Covers                                                                                                                                                                                       | Not covered                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `../verify-tarballs.mjs`               | owns the rules and the one needle loader; packs each publishable package and reads every byte; `--root`, `--cut`                                                                             | the files outside the tarballs                      |
| `make-public-tree.mjs`                 | the tracked tree at a ref, minus the manifest's paths, plus the overlay, with `package.json`'s scripts made runnable                                                                         | what the overlay files should say                   |
| `replay.mjs`                           | a new repository of layered commits from a folder and a plan, author and dates from the arguments and the plan, final tree verified against the folder                                       | whether the plan's layers read well                 |
| `tree-check.mjs`                       | the fresh environment for git and tar, and the comparison of a folder with a git tree by path, mode and blob (used by both tools)                                                            | -                                                   |
| `lib.mjs`                              | combines the rules and the private needles; refuses to run without needles; reports by rule and place, never by text                                                                         | -                                                   |
| `leak-scan.mjs --snapshot <dir>`       | every file under `<dir>` (symlinks by their link text, file names too); the top-level `.git` folder is left to `--history`, a nested one is scanned                                          | a file inside a compressed archive                  |
| `leak-scan.mjs --history <repo>`       | every blob reachable from every ref (`rev-list --objects --all`, `cat-file --batch`), every commit's author, committer and message, every annotated tag's message, every file name git lists | a path an object had besides the first git lists    |
| `pr-text-scan.mjs <owner/repo> <n>...` | a pull request's title, body, head branch name, comments, reviews, inline comments, commit messages and authors, via `gh`                                                                    | issues, discussions, release notes                  |
| `install-check.mjs <dir>`              | `pnpm pack` of each publishable package, `npm install` of the tarballs in a fresh temp folder outside `<dir>`, import and require of every `exports` entry, the executables present          | needs the npm registry for third-party dependencies |
| `check-cut.mjs <dir>`                  | runs the four above in order and fails on any hit                                                                                                                                            | -                                                   |

Already in the repository before this folder, and unchanged: `../checks/leaks.py` (credentials in the packed
tarballs, in `pnpm check` and CI), `../checks/tarballs.mjs` (the packed file list against an allow-list),
`../smoke.mjs` (loads the built packages through the workspace links, so it cannot see a file missing from a
tarball), `tests/scripts/public-pointers.test.mjs` (private pointers in every file as this tool will publish
it: the test imports `overlayPlan`, `parseManifest` and `rewriteScripts` from `make-public-tree.mjs`, so an overlay
file is scanned in place of the file it replaces and a link by its text; the `PRE_CUT`
exemption list is empty), and the leak steps in `ci.yml` and `release.yml`.

## The rules

Credentials (private keys, AWS, npm and GitHub tokens), absolute home paths, references into the private
documentation folder in path form and bare numbered or named document forms, unresolvable internal citations,
the word for the owner's private rules document, any email address except a GitHub noreply, an SSH git remote or
a reserved name (`example.com`, `.net`, `.org`, and the `.test`, `.invalid`, `.example` and `.localhost` domains), the old owner's repository URL, and the private needles. The public ones live in
`NEEDLES` and `CUT_NEEDLES` in `../verify-tarballs.mjs`; the private ones are never in the repository.

The private needles come from `.leak-needles` in this repository's main checkout (a linked worktree reads the
main checkout's) or from `LEAK_SCAN_EXTRA`: one case-insensitive regular expression per line, `#` for comments.
`LEAK_NEEDLES_FILE` replaces the file (the tests set it to `/dev/null`). A hit is reported as `private needle #N`.
The needles are never printed, and a file name that itself matches a rule is printed as `<path #N, withheld ...>`.

## Examples

```text
$ pnpm check:cut ../cut-output
check-cut: snapshot: 263 file(s), 6 private needle(s)
check-cut snapshot: private needle #4: 7 place(s)
  guide/usage.md (1 line(s))
  ...
check-cut: FAILED

$ node scripts/cut/leak-scan.mjs --history ../replayed-repo
leak-scan: history of 1422 blob(s), 307 commit(s), 0 tag(s), 6 private needle(s)
leak-scan: email address: 2 place(s)
  commit 3f9a1c07d2 author (1 line(s))
leak-scan: private needle #2: 1 place(s)
  old-notes.md (blob 9be03d11aa) (1 line(s))

$ node scripts/cut/pr-text-scan.mjs openchameleon/openchameleon 12 13
pr-text-scan: 2 pull request(s), 6 private needle(s)
pr-text-scan: clean
```

## Errors and what a user sees

| Message                                                                                               | Meaning                                                                                                                                                                        | What to do                                                                            |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `no private needles supplied ... refusing to certify`                                                 | neither `.leak-needles` nor `LEAK_SCAN_EXTRA` supplied a needle (exit 2)                                                                                                       | supply them; a cut is not certified without them                                      |
| `private needle #N is not a valid regular expression`                                                 | a needle line does not parse; its text is not printed                                                                                                                          | fix that line of `.leak-needles`                                                      |
| `<rule>: N place(s)` then `<place> (n line(s))`                                                       | a hit; exit 1                                                                                                                                                                  | rewrite the sentence or remove the file; rerun                                        |
| `nothing to scan` / `is not a git repository`                                                         | an empty folder or repository, or a path that is not a repository (exit 2)                                                                                                     | check the path; an empty scan is never read as clean                                  |
| `N publishable package(s) have no dist/`                                                              | the packages are not built, so steps 3 and 4 cannot read them                                                                                                                  | build the folder, or pass `--build`                                                   |
| `npm install of the tarballs failed`                                                                  | a tarball or a third-party dependency does not install                                                                                                                         | read the lines shown; the registry must be reachable                                  |
| `import <name>: ...` / `require <name>: ...`                                                          | an entry of the installed package does not load                                                                                                                                | fix the `exports` map or the missing file                                             |
| `<out> is not empty: refusing to write into it`                                                       | `--out` holds something (either tool; exit 1)                                                                                                                                  | name a new or empty folder                                                            |
| `private-paths.txt names N path(s) that do not exist`                                                 | a manifest line matches nothing at the ref (exit 1)                                                                                                                            | delete the line, or fix the path                                                      |
| `... holds N file(s) that would land in a removed path`                                               | an overlay file's path is under a removed path (exit 1)                                                                                                                        | move it, or stop removing that path                                                   |
| `package.json: script "X" would be left empty`                                                        | every command of a script named a removed path (exit 1)                                                                                                                        | supply a public `package.json` in the overlay                                         |
| `<ref> has no ... private-paths.txt`                                                                  | the ref predates the manifest (exit 1)                                                                                                                                         | cut a newer ref                                                                       |
| `--author must look like "Name <email@address>"`                                                      | the author argument is not in that form (exit 1)                                                                                                                               | quote the name and the address together                                               |
| `plan layer N: ...` (`no message`, `"date" must look like`, `its date is earlier`, `"paths" must be`) | the plan file is malformed (exit 1)                                                                                                                                            | fix that layer                                                                        |
| `plan layer(s) N match no file ...`                                                                   | a layer takes nothing that an earlier layer did not (exit 1)                                                                                                                   | remove the layer or fix its globs                                                     |
| `the tree holds a .git entry`                                                                         | `--tree` is a repository, not a plain folder (exit 1)                                                                                                                          | pass the output of `make-public-tree.mjs`                                             |
| `the final commit's tree differs from <dir> in N path(s)`                                             | git changed a byte, a mode or a link on the way in (exit 1)                                                                                                                    | read the paths; a `.gitattributes` rule is the usual cause                            |
| `<out> exists and is not a folder`                                                                    | `--out` is a file (either tool; exit 1)                                                                                                                                        | name a folder                                                                         |
| `git archive failed: ...` / `git ls-tree failed: ...` / `tar failed: ...`                             | the ref or the repository cannot be read, or tar failed (exit 1)                                                                                                               | read git's own line; check `--ref` and `--repo`                                       |
| `the exported folder differs from the tree of <ref> in N path(s)`                                     | what git archive wrote is not the ref's tree, by path, mode or blob; a rule in the repository's `.gitattributes` (`export-ignore`, `export-subst`) is the usual cause (exit 1) | remove the rule, or cut a ref without it; the caller's own git config cannot cause it |
| `<path> is not a regular file; links are not supported`                                               | an overlay file is a symbolic link (exit 1)                                                                                                                                    | make it a regular file                                                                |
| `... would replace the folder <path>`                                                                 | an overlay file has the path of a folder in the tree (exit 1)                                                                                                                  | rename the overlay file                                                               |
| `package.json: cannot edit script "X" safely`                                                         | the script's text is not found exactly once in the file: it appears more than once, or not as written (for example when it holds escaped characters) (exit 1)                  | make the scripts distinct, or use an overlay `package.json`                           |
| `<manifest>:N: not a path inside the repository`                                                      | `<manifest>` is the path of the manifest, `private-paths.txt`; line N is empty, absolute, or has `.` or `..` in it (exit 1)                                                    | name a path relative to the repository root                                           |
| `<manifest>:N: globs are not supported, name the path`                                                | manifest line N holds `*`, `?`, `[`, `]`, `{` or `}` (exit 1)                                                                                                                  | name each path instead                                                                |
| `<tree> holds no files`                                                                               | `--tree` has nothing to commit (exit 1)                                                                                                                                        | check the path                                                                        |
| `cannot read the plan <file>`                                                                         | the plan is missing or is not JSON (exit 1)                                                                                                                                    | fix the path or the JSON                                                              |
| `the plan must be a non-empty list`                                                                   | the plan is not a list, or is empty (exit 1)                                                                                                                                   | write at least one layer                                                              |
| `"<glob>" is not a path inside the tree`                                                              | a glob is empty, absolute or has `..` (exit 1)                                                                                                                                 | write it relative to the tree                                                         |
| `"<glob>" has an unclosed {`                                                                          | a `{` has no `}` (exit 1)                                                                                                                                                      | close it                                                                              |
| `git <command> failed: ...` (replay)                                                                  | git refused a step (exit 1)                                                                                                                                                    | read git's own line                                                                   |
| `usage: ...` (either tool)                                                                            | a required flag is missing or unknown (exit 2)                                                                                                                                 | pass every flag                                                                       |
| `could not read or scan` (pr-text-scan)                                                               | `gh` failed (not signed in, wrong repository, rate limit)                                                                                                                      | run `gh auth status` yourself; rerun                                                  |

## Known limits

The two tools are proven by `tests/scripts/make-public-tree.test.mjs` and `tests/scripts/replay.test.mjs` on
made-up repositories: each fails when the code it covers is broken. What they cannot prove: that the manifest
names every private path (the checks below do, by finding what is left), and that the plan's dates are right
(they are read from the history of `main` by hand). Both tools run git (and tar) with a fresh environment: only `PATH`, an empty home folder, no system or global git config and no inherited `GIT_*` variable, so a `git` that needs another variable to run is not supported. The tool keeps no empty folders (git cannot). The cut tools
and their manifest stay in the tree they make, except the manifest and `public/`, so the public repository holds the tools.

Verified by the tests in `tests/scripts/cut-scan.test.mjs`: each mode finds a needle planted in a text file, a
binary file, a deleted old blob, an unmerged branch, a commit message, an author email, a tag message and a
pull request comment, and does not fire on a needle's substring inside another word, a public
`github.com/openchameleon/...` URL or `user@example.com`. Not detected: a needle in a UTF-16 file or a
compressed archive, a secret in a form no rule names, or one split across lines. The history scan reads each
batch of objects into memory, so a repository with very large blobs needs the memory. No alert watches these
scripts: they run by hand before the flip.
