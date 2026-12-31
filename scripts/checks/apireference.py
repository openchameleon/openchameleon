#!/usr/bin/env python3
"""`guide/api-reference.md` must name every export, code and flag.

Three kinds of names are read, and each must stand in inline code (backticks) somewhere on the page:

- every public export and member, from `api-surface/surface.json`;
- every code, a quoted name in capitals such as 'STORE_EMPTY' or 'CONFLICT' in a source file: errors, log
  lines, import reports. The system's own error names ('ENOENT') are left out;
- every flag of the command line, from `packages/cli/src/args.ts`.

A quoted name in capitals that no user meets is listed in INTERNAL, with its reason; one that is no longer in
the source fails too, so the list cannot grow old.

Output: one line per missing name, then a summary; `FAILED` and exit 1 on any problem, `OK` and exit 0
otherwise. It fails closed when it reads too few names. Built-in probes are replayed on every run.

Known limits: commands, exit codes and environment variables are not read; a name counts wherever it stands on the page, so a member called `name` is found in another
type's row; what a row says is not checked; a name on the page that the code no longer has is not found.
"""
import errno
import json
import re
import sys
from pathlib import Path

PAGE = "guide/api-reference.md"
SURFACE = "api-surface/surface.json"
FLAGS = "packages/cli/src/args.ts"

# Quoted names that are no code a user meets.
INTERNAL = {
    "NOT_A_STRING_OR_NUMBER": "why an id is invalid; logged as INVALID_ID",
    "UNSAFE_NUMBER": "why an id is invalid; logged as INVALID_ID",
    "NOT_WELL_FORMED": "why an id is invalid; logged as INVALID_ID",
    "TOO_LONG": "why an id is invalid; logged as INVALID_ID",
    "EMPTY": "why an id is invalid; logged as INVALID_ID",
    "ENOTFOUND": "a network error of Node.js",
    "EAI_AGAIN": "a network error of Node.js",
    "UND_ERR_CONNECT_TIMEOUT": "a network error of Node.js",
    "OLD_FILE_TOO_LARGE": "becomes INDEX_UNREADABLE or ARCHIVE_UNREADABLE in the report",
    "NO_LIVE_EXPERIMENT": "a result of `explain`, listed in packages/cli/README.md",
    "ASSIGNED": "a result of `explain`, listed in packages/cli/README.md",
    "NFKD": "a form of Unicode text",
    "SUMMARY": "a heading of the import report",
}

CODE = re.compile(r"'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)'")
FLAG = re.compile(r"^\s+'?([a-z][a-z-]+)'?: \{ ?type: '(?:string|boolean)'", re.M)
# Fewer than these means that the script no longer reads what it should.
LEAST = {"export": 200, "code": 40, "flag": 20}


def codes_in(source):
    """The quoted names in capitals, of more than two letters, that are not the system's own errors."""
    return {c for c in CODE.findall(source) if len(c) > 2} - set(errno.errorcode.values())


def exports(entries):
    """The names of a surface's keys: `openchameleon Foo.bar #2` gives Foo and bar."""
    names = set()
    for key in entries:
        if "(referenced)" in key:
            continue
        symbol = re.sub(r" (#\d+|\(.*\))$", "", key.split(" ", 1)[1])
        names.update(part for part in symbol.split(".") if part != "constructor")
    return names


def problems(page, entries, source, flags, internal):
    """What the page does not name, sorted."""
    shown = "\n".join(re.findall(r"`([^`\n]+)`", page))
    there = lambda name: re.search(rf"(?<![\w-]){re.escape(name)}(?![\w-])", shown) is not None
    codes = codes_in(source)
    found = [f"export not on the page: {n}" for n in exports(entries) if not there(n)]
    found += [f"code not on the page: {c}" for c in codes - set(internal) if not there(c)]
    found += [f"flag not on the page: --{f}" for f in FLAG.findall(flags) if not there(f"--{f}")]
    found += [f"INTERNAL names a code the source no longer has: {c}" for c in set(internal) - codes]
    return sorted(found)


ARGS = "  only: { type: 'string', multiple: true },\n  'dry-run': { type: 'boolean' },\n"
# Probes: (name, page, surface keys, source, flags, internal, expected problems).
PROBES = [
    ("a complete page passes", "`Foo` `foo.bar(x)` `A_CODE` `--only <x>` `--dry-run`",
     ["p Foo", "p Foo.bar #2", "p Foo.constructor", "p (referenced) Hidden"], "code: 'A_CODE'", ARGS, {}, []),
    ("a new export, member, code and flag", "`Foo` `--only`", ["p Foo.bar", "p New"], "'NEW_CODE'", ARGS, {},
     ["code not on the page: NEW_CODE", "export not on the page: New", "export not on the page: bar",
      "flag not on the page: --dry-run"]),
    ("a code of one word counts, a system error does not", "", [], "'CONFLICT' 'ENOENT' 'A'", "", {},
     ["code not on the page: CONFLICT"]),
    ("a name in the text is not code", "Foo is here", ["p Foo"], "", "", {}, ["export not on the page: Foo"]),
    ("a longer name does not count", "`Foobar` `A_CODE_2` `--only-this`", ["p Foo"], "'A_CODE'",
     "  only: { type: 'string' },\n", {},
     ["code not on the page: A_CODE", "export not on the page: Foo", "flag not on the page: --only"]),
    ("an internal code needs no place", "", [], "'A_CODE'", "", {"A_CODE": "why"}, []),
    ("an internal code that is gone", "", [], "", "", {"A_CODE": "why"},
     ["INTERNAL names a code the source no longer has: A_CODE"]),
]


def run_probes():
    bad = [name for name, *given, expected in PROBES if problems(*given) != expected]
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
        print("apireference: FAILED (the rule no longer reads its own examples)")
        return 1
    root = _repo_root()
    read = lambda path: (root / path).read_text(encoding="utf-8")
    entries = json.loads(read(SURFACE))["entries"]
    source = "\n".join(p.read_text(encoding="utf-8") for p in sorted(root.glob("packages/*/src/**/*.ts")))
    flags = read(FLAGS)
    counts = {"export": len(entries), "code": len(codes_in(source)), "flag": len(FLAG.findall(flags))}
    short = [f"{counts[kind]} {kind}s" for kind, least in LEAST.items() if counts[kind] < least]
    if short:
        print(f"apireference: FAILED (scope error: only {', '.join(short)} read)")
        return 1
    found = problems(read(PAGE), entries, source, flags, INTERNAL)
    for line in found:
        print(f"{PAGE}: {line}")
    if found:
        print(f"apireference: {len(found)} problem(s). FAILED")
        return 1
    print(f"apireference: {PAGE} names {counts['export']} exports, {counts['code']} codes and {counts['flag']} flags. OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
