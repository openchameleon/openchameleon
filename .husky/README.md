# Git hooks

Status: implemented; living.

The hooks run the same gates CI runs, so a mistake is caught on your machine before it reaches a pull
request. [Husky](https://typicode.github.io/husky/) installs them: `pnpm install` runs the `prepare`
script, which points git at this folder.

## Table of contents

- [What runs when](#what-runs-when)
- [pre-commit](#pre-commit)
- [pre-push](#pre-push)
- [What you see when a hook fails](#what-you-see-when-a-hook-fails)
- [Rules](#rules)

## What runs when

```text
Figure — the hooks (from the files in this folder and package.json)

  git commit ──► pre-commit ──► lint-staged: Prettier on the staged files
                            └─► pnpm check:docs: every link and anchor resolves; every module and
                                scripts folder has a README; CI runs the same gates as scripts.check; the code map
                                lists every source file; the speed tables match the recorded run
  git push ────► pre-push ───► only branch or tag deletions? ── yes ──► nothing to check, push goes on
                                        │ no
                                        ▼
                               not on main: for what changed since the branch left origin/main, a changeset note for
                               what ships and a reason for each change of the public interface, as GitHub asks
                                        ▼
                               pnpm check: lint, lint:arch, format:check, check:docs, check:vectors, check:changeset, check:release,
                               typecheck, test, test:release, build, api:surface:check, smoke, check:tarballs, check:leaks, check:examples — in that order, the list CI runs
```

## pre-commit

1. Formats the staged files with Prettier (through lint-staged, configured in `package.json`). This step
   keeps git's own environment variables, because lint-staged needs them to find the index it is formatting.
2. Clears git's own environment variables (`unset $(git rev-parse --local-env-vars)`), as pre-push does,
   because the doc checks run git themselves.
3. Runs the doc checks in `scripts/checks/`.

## pre-push

1. Clears git's own environment variables (`unset $(git rev-parse --local-env-vars)`). A hook inherits
   variables such as `GIT_DIR`, which would otherwise point commands run inside a worktree at the wrong
   repository.
2. Reads the refs being pushed from standard input. When every one is a deletion (its local commit id
   is all zeros) or there is nothing to push, it exits at once: deleting a merged branch must never be
   blocked by the state of the working tree.
3. On any branch but `main`, first makes the two comparisons that GitHub makes between a pull request and its base, for
   what changed since the branch left `origin/main`: `check:changeset` (does a change that ships carry a note?) and
   `node scripts/api-surface.cjs --against` (does each change of the public interface have a reason?). Set
   `CHANGESET_BASE` to compare with another branch: in a fork whose `main` is old, `CHANGESET_BASE=upstream/main git push`.
   The step is skipped when there is no common commit, as without `origin/main` or in a shallow clone, and it looks at the
   branch that is checked out, not at another one named in the push. A branch stacked on another one is compared with `main` too, so a note
   missing there is not seen when the branch below has one.
4. Then runs `pnpm check`. It checks the **working tree**, not the commits being pushed, so commit
   or stash your edits before pushing if you want the two to agree.

By hand, `pnpm check` alone skips `check:changeset` and says so; run it for real with
`CHANGESET_BASE=origin/main pnpm check:changeset`.

It needs the dependencies installed (`pnpm install`), as the pre-commit hook does.

## What you see when a hook fails

A failing gate prints its own output and exits non-zero; git then stops the commit or the push, and
nothing is sent. Fix what the output names and run the command again. The doc checks list every
message and what to do in [`scripts/checks/README.md`](../scripts/checks/README.md).

## Rules

- Never bypass a hook (`--no-verify`): the gates are the same ones CI enforces.
- A new gate goes in `scripts.check` in `package.json` and in the CI workflow in the same change; the
  pre-push hook picks it up from there.
