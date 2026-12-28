# scripts/scan

Status: implemented; living. Scope: three tools that scan a folder, a repository's whole history or pull request text for
private names and credentials, and one that installs the packed tarballs in a clean folder. Run by hand, and two of them in CI:
`pr-text-scan.mjs --env` is the pull request text check (`pr-text.yml`) and `install-check.mjs` is the `consumer install` job
of `ci.yml`. Nothing here ships in a package and nothing here is part of `pnpm check`.

## Table of contents

- [What the tools are for](#what-the-tools-are-for)
- [leak-scan.mjs](#leak-scanmjs)
- [pr-text-scan.mjs](#pr-text-scanmjs)
- [install-check.mjs](#install-checkmjs)
- [lib.mjs](#libmjs)
- [The rules](#the-rules)
- [Examples](#examples)
- [Errors and what a user sees](#errors-and-what-a-user-sees)
- [Tests](#tests)
- [Known limits](#known-limits)

## What the tools are for

The release workflow already reads every byte of the packed tarballs (`scripts/verify-tarballs.mjs`), and `pnpm check` scans
every tracked file for pointers and private names (`tests/scripts/public-pointers.test.mjs`). These tools cover what those
two do not read: history that a later commit deleted from the working tree, branches and tags, commit messages and authors,
the text of pull requests, and a consumer's view of the tarballs.

```text
Figure — what each tool reads (expected shape)

                      ┌── .leak-needles (main checkout) / LEAK_SCAN_EXTRA ──┐
                      │  one parser: loadExtraNeedles() in verify-tarballs  │
                      └───────────────┬─────────────────────────────────────┘
                                      ▼
                         lib.mjs: public rules + private needles
                                      │
        ┌─────────────────────────────┼──────────────────────────────┐
        ▼                             ▼                              ▼
 leak-scan.mjs --snapshot <dir>  leak-scan.mjs --history <repo>  pr-text-scan.mjs <owner/repo> <n>
 every file under <dir>,         every blob on every ref, every  title, body, branch name, comments,
 as bytes                        commit and tag message/author   reviews, commit messages and authors

 install-check.mjs <dir>   (does not use the rules)
 pnpm pack ─► npm install in a fresh temp folder ─► import and require every `exports` entry
```

A hit names the rule and the place (a file, a commit and its field, a pull request and its part), never the text it matched,
so a report can be pasted without repeating what it hides. A file name that itself matches a rule is printed as
`<path #N, withheld: the path itself matches a rule>`.

## leak-scan.mjs

`node scripts/scan/leak-scan.mjs --snapshot <dir>` or `--history <git repository>`.

- **`--snapshot <dir>`** reads every file under `<dir>` as bytes, text and binary alike. A file that is not clean UTF-8 is also
  read one byte per character, so a needle inside a binary file is found. A symbolic link is not followed: the link's own
  text is scanned. File names are scanned too. The top-level `.git` folder is left to `--history`; a nested one is scanned.
- **`--history <repo>`** reads every blob reachable from every ref (`git rev-list --objects --all`, then `git cat-file --batch`),
  every commit's author, committer and message, every annotated tag's message, and every file name git lists. A needle in a
  blob that a later commit deleted, on a branch no one merged, or in a commit message is found.

Exit 0: clean. Exit 1: at least one hit. Exit 2: the scan could not run, or would have scanned nothing (an empty folder, a
repository with no object, a path that is not a repository, no private needles).

## pr-text-scan.mjs

Two modes, the same rules (the public rules and the private needles, see [The rules](#the-rules)) and the same exit codes.

```text
Figure — the two modes (expected shape)

 by number (by hand)                          --env (the pull request workflow)
 gh pr view / gh api                          PR_TITLE  PR_BODY  PR_BRANCH  BASE_SHA  HEAD_SHA   (from env:)
   title, body, head branch name,               │                          │
   comments, reviews, inline comments,          │                  git rev-list BASE_SHA..HEAD_SHA
   commit messages, authors                     │                  git cat-file --batch: message, author, committer
        └──────────────┬──────────────────────┴──────────────────────────┘
                       ▼
        scanRules() ─► each text against every rule ─► `<rule>: N place(s)` and the places, never the text
```

### By number

`node scripts/scan/pr-text-scan.mjs <owner/repo> <number> [<number> ...]` or `<owner/repo> --all`.

For each pull request it reads, with the `gh` CLI, the title, the body, the head branch name, every conversation comment,
every review body, every inline review comment, and every commit's message and authors, then scans each as text. In a public
repository all of it is public, and a squash merge copies a pull request's title into history. `--all` lists every pull
request, open or closed, up to 1000. It needs `gh` signed in with read access to the repository. The private needles are
required.

### `--env`

`node scripts/scan/pr-text-scan.mjs --env`, with the inputs in the environment and the current folder a clone that holds both
commits. It is what `pr-text.yml` runs; it needs no `gh` and no token.

| Variable          | Meaning                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PR_TITLE`        | the title; required, non-empty                                                                                                                                         |
| `PR_BODY`         | the body; required to be set, and may be empty (a pull request can have none)                                                                                          |
| `PR_BRANCH`       | the head branch's name; required, non-empty                                                                                                                            |
| `BASE_SHA`        | the full id of the base branch's tip when the branch was last pushed; required                                                                                         |
| `HEAD_SHA`        | the full id of the pull request's head commit; required                                                                                                                |
| `LEAK_SCAN_EXTRA` | the private needles, one per line; absent on a fork's pull request                                                                                                     |
| `REQUIRE_NEEDLES` | `true` when the needles must be there (the workflow sets it for a pull request from this repository and not for a fork or dependabot); anything else is "not required" |

It scans the title, the body, the branch name, and the message, the author (`name <email>`) and the committer of every commit
in the range `BASE_SHA..HEAD_SHA`: the pull request's own commits, those that reached its branch through a merge's second parent,
and its merges. A commit that the merge of the base branch brought in is behind `BASE_SHA` and is not read. The two ids must be
full hexadecimal ids, so an id can never be read by git as an option. Each commit is read as
git stores it (`git rev-list`, then `git cat-file --batch`), so the message is whole even when it holds a NUL byte. The one
line `Signed-off-by: dependabot[bot] <support@github.com>`, which GitHub writes into a Dependabot commit and which the email
rule would refuse, is removed from a message before the scan, and only inside its final trailer block (the last paragraph,
after at least one other, when every line of it is a `Name: value` trailer; `\n` or `\r\n` line ends). The whole line must
match, name and address: the bot's name with another address, the same line anywhere else in a message, and every other
trailer (the bots' per-user noreply addresses are already allowed by the email rule) are scanned as written. It does not read a comment or a review: those can be
written after the check runs, so use the by-number mode for them.

When the needles are **required** and absent, it exits 2 and scans nothing. When they are **not required** and absent, it runs
with the public rules alone and prints that the private names were not checked, so a fork's pull request is not blocked by a
secret it cannot have.

Exit 0: clean. Exit 1: at least one hit. Exit 2: a read failed, the repository name or a number is malformed, an input is
missing, `BASE_SHA..HEAD_SHA` holds no commit, or the needles are required and absent. A scan that cannot read an input is never a pass.

## install-check.mjs

`node scripts/scan/install-check.mjs <folder with a packages/ folder>`; from the repository root, `node scripts/scan/install-check.mjs .`.

It does what a consumer's `npm install` does: it runs `pnpm pack` for each publishable package, installs the tarballs in a
fresh temporary folder outside the one under test (with `--ignore-scripts`), then imports and requires every entry of every
`exports` map (wildcard entries and `./package.json` are skipped), checks that each `bin` file is in the installed package and
runs it with `--help` (it must exit 0 and print something on standard output). A `workspace:` or `catalog:` range left in a packed manifest makes npm refuse the install, which is reported as a failed install. It is the `consumer install` job of `ci.yml`
(after `pnpm -r run build`, on Node 22.0.0 and 24) and runs on Windows in `adapters.yml`. On Windows
`pnpm` and `npm` are `.cmd` files, which Node starts only through a shell, so there the script passes them one quoted
command line.
This catches what the workspace links of `scripts/smoke.mjs` hide: a file missing from the tarball, an `exports` map pointing at
nothing, a dependency that does not resolve. The packages must already be built (`pnpm build`), and the npm registry must be
reachable for third-party dependencies.

Exit 0: every entry loaded. Exit 1: any failure. Exit 2: the argument is missing or the folder has no `packages/` folder.

## lib.mjs

What the three scans share, not a tool to run. `SCAN_RULES` is the tarball scan's `NEEDLES` plus `SCAN_NEEDLES` (an email
address, the repository's former location, the private documentation folder, private document names). `scanRules()` adds the
private needles and refuses (throws) when there are none, so a scan with the private names unchecked cannot read as clean.
`findings()` applies the rules to bytes or text, `labelPath()` withholds a matching path, `report()` prints the hits grouped
by rule, and `isMain()` lets a module be imported without running.

## The rules

Credentials (private keys, AWS, npm and GitHub tokens), absolute home paths, references into the private documentation folder
in path form and bare numbered or named document forms, unresolvable internal citations, the word for the owner's private
rules document, any email address except a GitHub noreply (`<id>+<login>@users.noreply.github.com`, and exactly `noreply@github.com`, the committer GitHub records on a squash merge, not a longer host that starts with it), an SSH git remote or a reserved name (`example.com`, `.net`,
`.org`, and the `.test`, `.invalid`, `.example` and `.localhost` domains), the repository's former location, and the private
needles. The public rules live in `NEEDLES` in `../verify-tarballs.mjs` and `SCAN_NEEDLES` in `lib.mjs`; the private ones are
never in the repository.

The private needles come from `.leak-needles` in this repository's main checkout (a linked worktree reads the main checkout's)
or from `LEAK_SCAN_EXTRA`: one case-insensitive regular expression per line, `#` for comments. `LEAK_NEEDLES_FILE` replaces the
file's path (the tests set it to `/dev/null`). A hit is reported as `private needle #N`; the needles are never printed.

## Examples

```text
$ node scripts/scan/leak-scan.mjs --snapshot ../clean-checkout
leak-scan: snapshot of 412 file(s), 6 private needle(s)
leak-scan: snapshot clean

$ node scripts/scan/leak-scan.mjs --history .
leak-scan: history of 1422 blob(s), 307 commit(s), 0 tag(s), 6 private needle(s)
leak-scan: email address: 2 place(s)
  commit 3f9a1c07d2 author (1 line(s))
leak-scan: private needle #2: 1 place(s)
  old-notes.md (blob 9be03d11aa) (1 line(s))

$ node scripts/scan/pr-text-scan.mjs openchameleon/openchameleon 12 13
pr-text-scan: 2 pull request(s), 6 private needle(s)
pr-text-scan: clean

$ PR_TITLE='Add a retry' PR_BODY='' PR_BRANCH=feature/retry BASE_SHA=$(git merge-base origin/main HEAD) HEAD_SHA=$(git rev-parse HEAD) \
    REQUIRE_NEEDLES=true node scripts/scan/pr-text-scan.mjs --env
pr-text-scan: pull request text and 3 commit(s), 6 private needle(s)
pr-text-scan: clean

$ PR_TITLE='Add a retry' ... REQUIRE_NEEDLES=false LEAK_SCAN_EXTRA= LEAK_NEEDLES_FILE=/dev/null node scripts/scan/pr-text-scan.mjs --env
pr-text-scan: no private needles supplied (a fork or a dependency bot gets no secret): the private names are NOT checked, only the public rules
pr-text-scan: pull request text and 3 commit(s), 0 private needle(s)
pr-text-scan: clean

$ pnpm build && node scripts/scan/install-check.mjs .
install-check: 3 package(s), 5 entry(ies) loaded from a fresh install
```

(The numbers are examples, except the install-check line, which was measured on this repository. A hit sets the exit status to 1.)

## Errors and what a user sees

| Message                                                                                       | Tool                    | Meaning                                                                                                                | What to do                                                                              |
| --------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `no private needles supplied ... refusing to scan`                                            | leak-scan, pr-text-scan | neither `.leak-needles` nor `LEAK_SCAN_EXTRA` supplied a needle; for `--env` only when `REQUIRE_NEEDLES=true` (exit 2) | supply them; a scan without them proves nothing                                         |
| `private needle #N is not a valid regular expression`                                         | leak-scan, pr-text-scan | a needle line does not parse; its text is not printed (exit 2)                                                         | fix that line of `.leak-needles`                                                        |
| `<rule>: N place(s)` then `<place> (n line(s))`                                               | leak-scan, pr-text-scan | a hit (exit 1)                                                                                                         | rewrite the sentence or remove the file; rerun                                          |
| `usage: leak-scan.mjs --snapshot <dir> \| --history <git repository>`                         | leak-scan               | a mode or the target is missing, or there are extra arguments (exit 2)                                                 | pass exactly one mode and one target                                                    |
| `leak-scan: <target> does not exist`                                                          | leak-scan               | the path is wrong (exit 2)                                                                                             | check the path                                                                          |
| `the folder holds no file: nothing to scan`                                                   | leak-scan `--snapshot`  | an empty folder (exit 2)                                                                                               | an empty scan is never read as clean; check the path                                    |
| `<target> is not a git repository`                                                            | leak-scan `--history`   | the path is not the top of a repository (exit 2)                                                                       | pass the repository's top folder                                                        |
| `the repository has no reachable object: nothing to scan`                                     | leak-scan `--history`   | no commit yet (exit 2)                                                                                                 | commit something, or scan another repository                                            |
| `git cat-file gave a header this scan cannot read`                                            | leak-scan `--history`   | git printed an object header in a shape this scan does not know (exit 2)                                               | rerun with the git version the repository's CI uses                                     |
| `leak-scan: could not scan: ...`                                                              | leak-scan               | git failed or a file could not be read; the first line of the cause is shown                                           | read that line                                                                          |
| `usage: pr-text-scan.mjs <owner/repo> <number> [<number> ...] \| <owner/repo> --all \| --env` | pr-text-scan            | the repository is not `owner/name`, or no number was given, or `--env` has other arguments (exit 2)                    | pass both, or `--env` alone                                                             |
| `pr-text-scan: could not read or scan: missing input: <names>`                                | pr-text-scan `--env`    | `PR_TITLE`, `PR_BRANCH`, `BASE_SHA` or `HEAD_SHA` is empty, or `PR_BODY` is not set (exit 2)                           | set the variable named                                                                  |
| `pr-text-scan: could not read or scan: BASE_SHA and HEAD_SHA must each be a full commit id`   | pr-text-scan `--env`    | an id is not 40 (or 64) hexadecimal characters (exit 2)                                                                | pass full ids, not a branch name                                                        |
| `pr-text-scan: could not read or scan: BASE_SHA..HEAD_SHA holds no commit`                    | pr-text-scan `--env`    | the range is empty, so the two ids are wrong (exit 2)                                                                  | pass the pull request's base and head ids                                               |
| `pr-text-scan: could not read or scan: a commit object could not be read`                     | pr-text-scan `--env`    | git gave a commit object with no author or committer line, or in a shape the scan does not know (exit 2)               | rerun with the git version the repository's CI uses                                     |
| `pr-text-scan: no private needles supplied (a fork or a dependency bot gets no secret): ...`  | pr-text-scan `--env`    | printed, not an error: the needles are not required and absent, so only the public rules ran                           | none for a fork; for this repository check the `LEAK_SCAN_EXTRA` secret                 |
| `pr-text-scan: no pull request to scan, or a number that is not one`                          | pr-text-scan            | `--all` found none, or an argument is not digits (exit 2)                                                              | check the numbers                                                                       |
| `pr-text-scan: could not read or scan: ...`                                                   | pr-text-scan            | `gh` failed (not signed in, wrong repository, rate limit), or in `--env` git failed (an id it does not know) (exit 2)  | run `gh auth status` yourself; rerun; in CI check the checkout fetched the full history |
| `usage: install-check.mjs <folder with a packages/ folder>`                                   | install-check           | the argument is missing or the folder has no `packages/` (exit 2)                                                      | pass the repository root                                                                |
| `no publishable package found: nothing to install`                                            | install-check           | every package under `packages/` is private                                                                             | check the manifests                                                                     |
| `the temporary folder is inside the folder under test`                                        | install-check           | `TMPDIR` points inside the folder (exit 1)                                                                             | point `TMPDIR` elsewhere                                                                |
| `pnpm pack failed in <package>`                                                               | install-check           | the package cannot be packed, usually because it is not built (exit 1)                                                 | run `pnpm build`; read pnpm's own error                                                 |
| `the number of tarballs differs from the number of packages` / `no tarball named for <name>`  | install-check           | pack produced an unexpected set (exit 1)                                                                               | pack again; check the package versions                                                  |
| `npm install of the tarballs failed:` and the last lines of npm's output                      | install-check           | a tarball or a third-party dependency does not install (exit 1)                                                        | read the lines shown; the registry must be reachable                                    |
| `<name>: the executable <bin> is not in the installed package`                                | install-check           | a `bin` file is missing from the tarball (exit 1)                                                                      | fix the package's `files` list or the build                                             |
| `<name>: the executable <bin> did not print its help (exit N)`                                | install-check           | the installed executable exits non-zero, or prints nothing on standard output, with `--help` (exit 1)                  | run it from a clean install; fix what it needs                                          |
| `import <name>: ...` / `require <name>: ...` / `... gave no module`                           | install-check           | an entry of the installed package does not load (exit 1)                                                               | fix the `exports` map or the missing file                                               |
| `the entry check crashed: ...`                                                                | install-check           | the loading script itself failed (exit 1)                                                                              | read the line shown                                                                     |

## Tests

`tests/scripts/scan.test.mjs` proves the rules each mode shares: each public rule fires on its plant and not on the
look-alikes (a needle's substring inside another word, a public `github.com/openchameleon/...` URL, `user@example.com`),
and a path that matches a rule is withheld. Of the tools run by hand it proves less: the leak scan finds a needle in a
text file, in a binary file and in a deleted old blob, refuses to run without private needles, and with `--snapshot` exits 1 on
a hit and 0 when clean and never prints the needle. No test covers its
other places (an unmerged branch, a commit message or author, a tag message), the exit codes of `--history`, or
`pr-text-scan.mjs <repository> <number>`, which reads a pull request through `gh`.
`tests/scripts/install-check.test.mjs` builds small packages and proves `install-check.mjs`: a good one passes; a bin
that exits non-zero, a bin that prints nothing and an `exports` entry that points at nothing each fail; a package's
install script does not run (`--ignore-scripts`).

`tests/scripts/pr-text-env.test.mjs` proves `--env` on made-up repositories: a clean text passes (with the look-alikes); a planted
text fails in each place it reads (title, body, branch name, a commit's message, author and committer), with the place
named and the text never printed; a private needle fires by number; the needles required and
missing is exit 2, absent and not required runs and says so; each missing input, an id that is not a full hexadecimal id and an
id git does not know are exit 2; only the one exact Dependabot trailer line, in the final trailer block, is removed; a NUL in a message cuts nothing; an empty range is exit 2. `tests/scripts/ci-workflow.test.mjs` reads `ci.yml` and
`pr-text.yml`: permissions, triggers, that text reaches the script through `env`, no cache or secret in the jobs that run
third-party code, and the pins.

## Known limits

`--snapshot` reads every file, so run it on a clean checkout: a folder with `node_modules` in it reports hits in third-party files, which are not this repository's. Not detected: a needle in a UTF-16 file or a compressed archive, a secret in a form no rule names, or one split across lines.
The history scan reads each batch of objects into memory, so a repository with very large blobs needs the memory. A file's
path is checked at the first place git lists it, not at every path an object had. `pr-text-scan.mjs` does not read issues,
discussions or release notes, and `--env` reads no comment or review. A private name that no needle lists is not found. `install-check.mjs` needs the npm registry for third-party dependencies. No alert watches
these scripts: a failed `pr-text` or `consumer install` run is the signal.
