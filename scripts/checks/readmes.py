#!/usr/bin/env python3
"""Every module and every folder of scripts must have a README beside it, and every README must open
with its status and a table of contents.

The rule, decided from tracked files only (`git ls-files`, minus files already deleted from the working tree), so the result is the same on every
machine and local junk never counts:
  1. every package root, `packages/<pkg>/`, has a `README.md`; it covers the package and its `src/`
     folder itself;
  2. every folder below a package's `src/`, at any depth, has a `README.md`;
  3. every folder at or below a `scripts/` folder (the repository's `scripts/` and any
     `packages/<pkg>/scripts/`) has a `README.md`; one README covers the scripts in its folder.
A package's own test and coverage folders (`packages/<pkg>/tests/`, `packages/<pkg>/coverage/` and
below) and generated folders at any depth (`dist`, `node_modules`, `.worktrees`) are not modules; a
folder named `tests` or `coverage` inside `src/` or `scripts/` is. A folder counts only if a tracked
file sits at or below it. The README's name must be exactly `README.md`; `readme.md` does not count.

The opening rule (the house form, from AGENTS.md: "every doc opens with its purpose, scope and status, then a
table of contents"), read from the file on disk for every tracked file named exactly `README.md`, except under
a prefix the tree's optional scope file lists (`docscope.py`: raw notes kept as collected; a tree without a
scope file exempts nothing):
  4. a status line: within the first 30 lines, outside a fenced code block and an HTML comment, a line that
     STARTS with `Status:` or with a bold marker `**Status:**`, `**Status.**`, `**Status**:` or `**Status: `
     (an optional `> ` before it; the other words on the line are free, so `Status: implemented; living.`,
     `> **Status:** living index` and `**Status: Stable.**` all count);
  5. a table of contents: a `## Table of contents` heading (exactly two `#`, any case, no closing `##`,
     outside a fenced code block and an HTML comment) that comes after the status line, within the first
     80 lines, followed by a BULLETED list (`-` or `*`; an ordered list is not accepted) whose first item
     is a link to an anchor.
A look-alike does not count: `Status` as a word inside a sentence, a `**Status:**` in the middle of a line
(prose, a table cell, a list item, inline code, link text, a heading), `## Contents`, `### Table of contents`,
a status below the contents heading, a contents heading with a plain or numbered list, a status or a
contents heading inside an HTML comment (`<!--` to `-->`, on one line or across lines).

Output: one line per missing README, then a summary line; `FAILED` and exit 1 on any problem,
`OK` and exit 0 otherwise. `--stdin` reads the file list (one repo-relative path per line, as
`git ls-files` or `git ls-tree -r --name-only` prints it) instead of asking git, to check another
branch without checking it out.

Known limits: whether a README is any good is not judged, only that it exists and opens in the house form;
the words of the status are not read (a stale status is not seen); the opening rule needs the files, so
`--stdin` (a file list only) runs the folder rule alone; only READMEs are checked, not the other docs; a
package without a `src/` folder is covered by its root README alone.
"""
import re
import sys
from pathlib import Path

import docscope

GENERATED = {"dist", "node_modules", ".worktrees"}
PACKAGE_TEST_FOLDERS = {"tests", "coverage"}


def _not_a_module(parts):
    """Generated folders at any depth, and a package's own test and coverage folders."""
    if any(part in GENERATED for part in parts):
        return True
    return len(parts) >= 3 and parts[0] == "packages" and parts[2] in PACKAGE_TEST_FOLDERS


STATUS_WINDOW = 30
TOC_WINDOW = 80
STATUS_LINE = re.compile(r"(>\s*)?(Status:|\*\*Status(:\*\*|\.\*\*|\*\*:|:\s))")
TOC_HEADING = re.compile(r"##\s+table of contents\s*", re.I)
TOC_ITEM = re.compile(r"[-*]\s+\[[^\]]+\]\(#[^)\s]+\)")
FENCE_OPEN = re.compile(r" {0,3}(`{3,}|~{3,})(.*)")


def _visible(line, commented):
    """The text of one line left once HTML comments are removed, and whether a comment is still open after it.
    Inline code spans are masked first, so a `<!--` or `-->` inside one is not a comment marker."""
    masked = re.sub(r"`[^`]*`", lambda m: "\0" * len(m.group()), line)
    out, pos, touched = [], 0, commented
    while True:
        if commented:
            end = masked.find("-->", pos)
            if end < 0:
                return "".join(out), True, touched
            pos, commented = end + 3, False
        start = masked.find("<!--", pos)
        if start < 0:
            out.append(line[pos:])
            break
        out.append(line[pos:start])
        pos, commented, touched = start + 4, True, True
    text = "".join(out)
    return (text.lstrip() if touched else text), False, touched


def opening_problems(text):
    """What a README's opening lacks: `status` and/or `contents`; an empty list when it is in the house form.

    The comment tracker: a fenced line never starts or ends a comment; inline code spans are ignored when looking
    for `<!--` and `-->`; a closed comment is cut out of its line and what remains is judged (`<!-- c --> Status: x`
    counts `Status: x`, and the line that ends a multi-line comment counts what follows its `-->`); an unclosed
    `<!--` in prose makes everything after it a comment, so such a README fails (the check fails closed, although
    GitHub would show that text). Fences follow CommonMark: three or more backticks or tildes (up to three spaces
    of indent) open one, and only a line of the same character, at least as long, with nothing after it but spaces,
    closes it. A line left empty once closed comments are removed (a `<!-- toc -->` marker) counts as blank.
    Limits: a backtick inside a comment can pair with one outside it, and comments are not nested (the first
    `-->` closes)."""
    lines, fence, commented = [], None, False
    for line in text.split("\n"):
        if fence:
            if re.fullmatch(" {0,3}" + re.escape(fence[0]) + "{" + str(len(fence)) + r",}[ \t]*", line):
                fence = None
            lines.append(None)
            continue
        opener = None if commented else FENCE_OPEN.match(line)
        if opener and not (opener.group(1)[0] == "`" and "`" in opener.group(2)):
            fence = opener.group(1)
            lines.append(None)
            continue
        visible, commented, touched = _visible(line, commented)
        lines.append("" if touched and not visible.strip() else visible)
    status = next((i for i, l in enumerate(lines[:STATUS_WINDOW]) if l is not None and STATUS_LINE.match(l)), None)
    toc = next((i for i, l in enumerate(lines[:TOC_WINDOW]) if l is not None and TOC_HEADING.fullmatch(l.rstrip())), None)
    problems = []
    if status is None:
        problems.append("status")
    if toc is None or (status is not None and toc < status):
        problems.append("contents")
    else:
        following = [l for l in lines[toc + 1:] if l is None or l.strip()]  # a fenced line is None, a comment-only line is blank
        if not following or following[0] is None or not TOC_ITEM.match(following[0].strip()):
            problems.append("contents")
    return problems


def is_readme_in_scope(path, scope):
    return path.split("/")[-1] == "README.md" and not any(path.startswith(p) for p in scope["readme_exempt_prefixes"])


def _repo_root() -> Path:
    here = Path(__file__).resolve()
    for candidate in here.parents:
        if (candidate / ".git").exists():
            return candidate
    raise SystemExit("not inside a git repository")


def required_folders(paths):
    """The folders that need a README, given the tracked file paths."""
    folders = set()
    for path in paths:
        parts = path.split("/")[:-1]  # the folders above the file
        if _not_a_module(parts):
            continue
        for depth in range(1, len(parts) + 1):
            folder = parts[:depth]
            if folder[0] == "scripts" or (len(folder) >= 3 and folder[0] == "packages" and folder[2] == "scripts"):
                folders.add("/".join(folder))
            elif len(folder) == 2 and folder[0] == "packages":
                folders.add("/".join(folder))
            elif len(folder) >= 4 and folder[0] == "packages" and folder[2] == "src":
                folders.add("/".join(folder))
    return folders


def missing_readmes(paths):
    """The folders that need a README and have none, sorted."""
    tracked = set(paths)
    return sorted(f for f in required_folders(paths) if f + "/README.md" not in tracked)


# Probes: each is (file list, the folders that must be reported), replayed on every run so a change to
# the rule cannot silently weaken it.
PROBES = [
    ("complete tree passes",
     ["packages/a/README.md", "packages/a/package.json", "packages/a/src/index.ts",
      "packages/a/src/core/README.md", "packages/a/src/core/x.ts",
      "scripts/README.md", "scripts/run.mjs", "scripts/checks/README.md", "scripts/checks/c.py"], []),
    ("package root without README",
     ["packages/a/package.json", "packages/a/src/index.ts"], ["packages/a"]),
    ("src folder without README, at depth 2",
     ["packages/a/README.md", "packages/a/src/core/README.md", "packages/a/src/core/deep/y.ts"],
     ["packages/a/src/core/deep"]),
    ("the package's own src folder is covered by the package README",
     ["packages/a/README.md", "packages/a/src/index.ts"], []),
    ("scripts folder without README",
     ["scripts/smoke.mjs", "scripts/checks/README.md", "scripts/checks/c.py"], ["scripts"]),
    ("package scripts folder without README",
     ["packages/a/README.md", "packages/a/scripts/gen.mjs"], ["packages/a/scripts"]),
    ("a package's test, coverage and generated folders are not modules",
     ["packages/a/README.md", "packages/a/tests/core/t.ts", "packages/a/coverage/c.json",
      "packages/a/dist/i.js", "packages/a/src/core/README.md", "packages/a/src/core/dist/g.js",
      "docs/x.md", "tools/z.py"], []),
    ("a source folder named tests or coverage is a module",
     ["packages/a/README.md", "packages/a/src/tests/u.ts", "packages/a/src/coverage/m.ts",
      "scripts/README.md", "scripts/tests/s.mjs"],
     ["packages/a/src/coverage", "packages/a/src/tests", "scripts/tests"]),
    ("a README is judged by its exact path",
     ["packages/a/README.md", "packages/a/src/core/readme.md", "packages/a/src/core/x.ts"],
     ["packages/a/src/core"]),
]


TOC = "## Table of contents\n\n- [One](#one)\n"
# Probes for the opening rule: (name, README text, the problems it must get).
OPENING_PROBES = [
    ("plain status line then contents", "# T\n\nStatus: living.\n\n" + TOC, []),
    ("bold status in a quote", "# T\n\n> **Status:** living. **Scope:** x.\n\n" + TOC, []),
    ("bold status with a full stop inside", "# T\n\nIntro.\n\n**Status.** built.\n\n" + TOC, []),
    ("status and contents in other wording of the rest", "# T\n\n**Status**: x\n\n## TABLE OF CONTENTS\n\n* [A](#a)\n", []),
    ("no status", "# T\n\nIntro.\n\n" + TOC, ["status"]),
    ("no contents", "# T\n\nStatus: living.\n\n## One\n", ["contents"]),
    ("neither", "# T\n\nIntro.\n", ["status", "contents"]),
    ("status as a word in a sentence is not a status line", "# T\n\nThe status: fine. Status: fine.\n\n" + TOC, ["status"]),
    ("a bold status in the middle of a paragraph is not a status line", "# T\n\n> **Purpose:** p. **Status:** living.\n\n" + TOC, ["status"]),
    ("a bold status in prose", "# T\n\nSee the **Status:** column for it.\n\n" + TOC, ["status"]),
    ("a bold status in a table cell", "# T\n\n| **Status:** x | y |\n|---|---|\n\n" + TOC, ["status"]),
    ("a bold status in a list item", "# T\n\n- **Status:** unknown\n\n" + TOC, ["status"]),
    ("a bold status in inline code", "# T\n\n`**Status:** x`\n\n" + TOC, ["status"]),
    ("a bold status in link text", "# T\n\n[**Status:** x](#a)\n\n" + TOC, ["status"]),
    ("a bold status in a heading", "# T\n\n## **Status:** x\n\n" + TOC, ["status"]),
    ("a status inside an HTML comment does not count", "# T\n\n<!--\nStatus: x.\n-->\n\n" + TOC, ["status"]),
    ("a one-line HTML comment hides a status", "# T\n\n<!-- Status: x. -->\n\n" + TOC, ["status"]),
    ("a contents heading inside an HTML comment does not count", "# T\n\nStatus: x.\n\n<!--\n" + TOC + "-->\n", ["contents"]),
    ("a status after a closed HTML comment counts", "# T\n\n<!-- c -->\nStatus: x.\n\n" + TOC, []),
    ("an unclosed comment opener inside a code fence is not a comment", "# T\n\n```html\n<!-- demo\n```\n\nStatus: x.\n\n" + TOC, []),
    ("a comment opener in inline code is not a comment", "# T\n\n`<!--`\n\nStatus: x.\n\n" + TOC, []),
    ("a status line may end with inline code holding a comment opener", "# T\n\nStatus: x with `<!--`\n\n" + TOC, []),
    ("a status after a closed comment on the same line counts", "# T\n\n<!-- c --> Status: x\n\n" + TOC, []),
    ("a status after the line that ends a multi-line comment counts", "# T\n\n<!--\nc --> Status: x\n\n" + TOC, []),
    ("a four-backtick fence holding a three-backtick example is one fence", "# T\n\n````md\n```\nx\n````\n\nStatus: x.\n\n" + TOC, []),
    ("a status inside a four-backtick fence does not count", "# T\n\n````md\n```\nStatus: x.\n````\n\n" + TOC, ["status"]),
    ("a contents list inside a four-backtick fence does not count", "# T\n\nStatus: x.\n\n## Table of contents\n\n````md\n```\n```\n- [A](#a)\n````\n", ["contents"]),
    ("a comment-only marker line between the contents heading and its list is blank", "# T\n\nStatus: x.\n\n## Table of contents\n\n<!-- toc -->\n\n- [A](#a)\n", []),
    ("an unclosed comment opener before the contents list hides the list", "# T\n\nStatus: x.\n\n## Table of contents\n\n<!-- toc\n\n- [A](#a)\n", ["contents"]),
    ("an unclosed comment in prose comments out the rest, so the README is refused", "# T\n\nText <!-- never closed\nStatus: x.\n\n" + TOC, ["status", "contents"]),
    ("an ordered contents list is not accepted", "# T\n\nStatus: x.\n\n## Table of contents\n\n1. [A](#a)\n", ["contents"]),
    ("a third-level contents heading is not accepted", "# T\n\nStatus: x.\n\n### Table of contents\n\n- [A](#a)\n", ["contents"]),
    ("a contents heading with a closing ## is not accepted", "# T\n\nStatus: x.\n\n## Table of contents ##\n\n- [A](#a)\n", ["contents"]),
    ("bold status with the text inside the bold", "# T\n\n**Status: Stable.** x\n\n" + TOC, []),
    ("a Contents heading is not the house heading", "# T\n\nStatus: x.\n\n## Contents\n\n- [A](#a)\n", ["contents"]),
    ("a contents heading over a plain list", "# T\n\nStatus: x.\n\n## Table of contents\n\n- one\n", ["contents"]),
    ("a contents heading over nothing", "# T\n\nStatus: x.\n\n## Table of contents\n", ["contents"]),
    ("status below the contents heading", "# T\n\n" + TOC + "\nStatus: x.\n", ["contents"]),
    ("a status inside a code block does not count", "# T\n\n```text\nStatus: x.\n```\n\n" + TOC, ["status"]),
    ("a status after the window does not count", "# T\n" + "x\n" * 40 + "Status: x.\n" + TOC, ["status"]),
]
# The probes' own scope, with made-up paths: a tree's real scope file is read only by `main`.
PROBE_SCOPE = docscope.parse('{"readme_exempt_prefixes": ["plans/notes/"]}')
EMPTY_SCOPE = docscope.parse("{}")
SCOPE_PROBES = [
    ("README.md", PROBE_SCOPE, True), ("packages/a/src/x/README.md", PROBE_SCOPE, True),
    ("plans/notes/README.md", PROBE_SCOPE, False), ("plans/README.md", PROBE_SCOPE, True),
    ("plans/notes/README.md", EMPTY_SCOPE, True),
    ("packages/a/src/x/readme.md", PROBE_SCOPE, False), ("plans/OVERVIEW.md", PROBE_SCOPE, False),
]


def run_probes():
    bad = [name for name, paths, expected in PROBES if missing_readmes(paths) != sorted(expected)]
    bad += [name for name, text, expected in OPENING_PROBES if opening_problems(text) != expected]
    bad += [path for path, scope, expected in SCOPE_PROBES if is_readme_in_scope(path, scope) != expected]
    for name in bad:
        print(f"probe misread: {name}")
    return not bad


def main():
    if not run_probes():
        print("readmes: FAILED (the rule no longer reads its own examples)")
        return 1
    if "--stdin" in sys.argv:
        paths = [line.strip() for line in sys.stdin if line.strip()]
    else:
        root = _repo_root()
        try:
            tracked = docscope.tracked_files(root)
            scope = docscope.load(root, tracked)
        except docscope.ScopeError as error:
            print(f"readmes: FAILED ({error})")
            return 1
        # tracked and still on disk: a README deleted but not yet staged must fail too
        paths = [p for p in tracked if (root / p).exists()]
    if not paths:
        print("readmes: FAILED (scope error: no tracked files read)")
        return 1
    if not any(p.startswith("packages/") for p in paths) and not any(p.startswith("scripts/") for p in paths):
        print("readmes: FAILED (scope error: no packages/ or scripts/ files read)")
        return 1
    missing = missing_readmes(paths)
    for folder in missing:
        print(f"missing README: {folder}/README.md")
    checked = len(required_folders(paths))
    opening, opened = [], 0
    if "--stdin" not in sys.argv:
        for path in sorted(p for p in paths if is_readme_in_scope(p, scope)):
            opened += 1
            problems = opening_problems((root / path).read_text(encoding="utf-8"))
            if problems:
                opening.append(path)
                lacks = " and ".join({"status": "a status line", "contents": "a table of contents"}[p] for p in problems)
                print(f"README opening: {path} lacks {lacks} (see AGENTS.md, Documentation)")
        if opened == 0:
            print("readmes: FAILED (scope error: no README.md read for the opening rule)")
            return 1
    if missing or opening:
        print(f"readmes: {len(missing)} of {checked} folders have no README; {len(opening)} of {opened} READMEs do not open with a status line and a table of contents. FAILED")
        return 1
    print(f"readmes: {checked} folders each have a README; {opened} READMEs open with a status line and a table of contents. OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
