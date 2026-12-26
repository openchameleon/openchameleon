#!/usr/bin/env python3
"""`guide/code-map.md` must list every source file, and only files that exist.

A source file is any tracked file under `packages/<pkg>/src/` that is not Markdown and is still on disk. The
page lists it as a table row whose first cell is its name in backticks, under a heading that is its folder's
path in backticks:

    ## `packages/s3/src`

    | File         | What it does |
    | ------------ | ------------ |
    | `failure.ts` | ...          |

The check fails when a source file has no row, when a row names a file that is not there, when a folder that
holds source has no heading, and when a heading names a folder that holds none. A folder in WHOLE_FOLDERS is
one entry: it needs its heading, and its files (at any depth) need no row. Any other heading ends a folder's
section, so tables elsewhere on the page are not read.

Output: one line per problem, then a summary; `FAILED` and exit 1 on any problem, `OK` and exit 0 otherwise.
It fails closed when the page or the source files cannot be read. Built-in probes are replayed on every run.

Known limits: only the names are compared, so what a row says about a file, and who it says imports it, are
not checked; a file is seen once it is added to git.
"""
import re
import sys
from pathlib import Path

import docscope

PAGE = "guide/code-map.md"
# Described as a whole, with its README as the reference for its files.
WHOLE_FOLDERS = ("packages/cli/src/import",)

SOURCE = re.compile(r"packages/[^/]+/src/.+")
FOLDER_HEADING = re.compile(r"#{2,4} `(packages/[^`]+)`\s*")
FILE_ROW = re.compile(r"\|\s*`([^`|]+)`\s*\|")


def sections(text):
    """The folder sections of the page: {folder: [file names in its rows]}."""
    found, current, fenced = {}, None, False
    for line in text.split("\n"):
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
        if fenced:
            continue
        if line.startswith("#"):
            heading = FOLDER_HEADING.fullmatch(line)
            current = found.setdefault(heading.group(1).rstrip("/"), []) if heading else None
            continue
        row = FILE_ROW.match(line)
        if row and current is not None:
            current.append(row.group(1))
    return found


def problems(paths, text):
    """What is wrong between the tracked paths and the page, sorted."""
    sources = [p for p in paths if SOURCE.fullmatch(p) and not p.endswith(".md")]
    listed = sections(text)
    whole = [f for f in WHOLE_FOLDERS if any(p.startswith(f + "/") for p in sources)]
    by_folder = {f: set() for f in whole}
    for path in sources:
        if any(path.startswith(f + "/") for f in whole):
            continue
        folder, name = path.rsplit("/", 1)
        by_folder.setdefault(folder, set()).add(name)
    found = []
    for folder, names in by_folder.items():
        if folder not in listed:
            found.append(f"no heading for the folder `{folder}`")
        found += [f"missing from the page: {folder}/{n}" for n in names - set(listed.get(folder, []))]
    for folder, rows in listed.items():
        if folder not in by_folder:
            found.append(f"the folder of a heading holds no source file: {folder}")
        there = {p[len(folder) + 1:] for p in sources if p.startswith(folder + "/")}
        found += [f"listed but not there: {folder}/{n}" for n in set(rows) - there]
    return sorted(found)


def _page(*blocks):
    return "\n".join(f"## `{folder}`\n\n" + "".join(f"| `{n}` | x |\n" for n in names) for folder, names in blocks)


A, IMPORT = "packages/a/src", "packages/cli/src/import"
# Probes: (name, tracked paths, page text, expected problems).
PROBES = [
    ("a complete page passes", [f"{A}/x.ts", f"{A}/c/y.ts", f"{A}/c/README.md", "packages/a/tests/t.ts"],
     _page((A, ["x.ts"]), (f"{A}/c", ["y.ts"])), []),
    ("a new source file", [f"{A}/x.ts", f"{A}/new.ts"], _page((A, ["x.ts"])), [f"missing from the page: {A}/new.ts"]),
    ("a removed source file", [f"{A}/x.ts"], _page((A, ["x.ts", "gone.ts"])), [f"listed but not there: {A}/gone.ts"]),
    ("the same name in another folder does not count", [f"{A}/x.ts", f"{A}/c/x.ts"], _page((A, ["x.ts"]), (f"{A}/c", [])),
     [f"missing from the page: {A}/c/x.ts"]),
    ("a new folder", [f"{A}/x.ts", f"{A}/n/y.ts"], _page((A, ["x.ts"])),
     [f"missing from the page: {A}/n/y.ts", f"no heading for the folder `{A}/n`"]),
    ("a removed folder", [f"{A}/x.ts"], _page((A, ["x.ts"]), (f"{A}/old", [])),
     [f"the folder of a heading holds no source file: {A}/old"]),
    ("a whole folder is one entry", [f"{IMPORT}/a.ts", f"{IMPORT}/deep/b.ts"], _page((IMPORT, [])), []),
    ("a whole folder still needs its heading", [f"{IMPORT}/a.ts"], "", [f"no heading for the folder `{IMPORT}`"]),
    ("a row under any other heading is not read", [f"{A}/x.ts"], f"## `{A}`\n\n## Tasks\n\n| `x.ts` | x |\n",
     [f"missing from the page: {A}/x.ts"]),
    ("a row inside a code block is not read", [f"{A}/x.ts"], f"## `{A}`\n\n```text\n| `x.ts` | x |\n```\n",
     [f"missing from the page: {A}/x.ts"]),
]


def run_probes():
    bad = [name for name, paths, text, expected in PROBES if problems(paths, text) != sorted(expected)]
    for name in bad:
        print(f"probe misread: {name}")
    return not bad


def _repo_root() -> Path:
    for candidate in Path(__file__).resolve().parents:
        if (candidate / ".git").exists():
            return candidate
    raise SystemExit("not inside a git repository")


def main():
    if not run_probes():
        print("codemap: FAILED (the rule no longer reads its own examples)")
        return 1
    root = _repo_root()
    try:
        paths = [p for p in docscope.tracked_files(root) if (root / p).exists()]
    except docscope.ScopeError as error:
        print(f"codemap: FAILED ({error})")
        return 1
    count = sum(1 for p in paths if SOURCE.fullmatch(p) and not p.endswith(".md"))
    if count == 0 or not (root / PAGE).is_file():
        print(f"codemap: FAILED (scope error: {count} source files read, {PAGE} must exist)")
        return 1
    found = problems(paths, (root / PAGE).read_text(encoding="utf-8"))
    for line in found:
        print(f"{PAGE}: {line}")
    if found:
        print(f"codemap: {len(found)} problem(s). FAILED")
        return 1
    print(f"codemap: {PAGE} matches the source files ({count} tracked). OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
