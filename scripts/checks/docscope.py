"""The optional scope file of the doc checks: what a private tree adds to what they read.

The doc checks (`links.py`, `readmes.py`, `onexposure.py`) cover this repository's public documents with
no configuration. A tree that also holds documents the public copy lacks can describe them in one JSON file
named `doc-checks-scope.json`, kept anywhere in the tracked tree (the checks find it by that name, never by
folder). A tree without the file is checked on its public documents alone, and passes.

Keys, all optional, each a list of strings:
  literal_path_folders       folders whose literal paths written in a document must exist (`links.py`)
  onexposure_docs            repo-relative documents that must describe `onExposure` the agreed way
  onexposure_doc_patterns    regular expressions (whole-path match) that select more such documents, for
                             example a folder of numbered specs
  onexposure_excluded        paths those patterns match that are nevertheless out of scope
  readme_exempt_prefixes     path prefixes under which a README is a raw note: no status line or contents
  release_docs               documents the release test (`tests/scripts/release-docs.test.mjs`) reads too
An unknown key, a value that is not a list of strings, a bad regular expression, invalid JSON, two tracked
scope files, or a scope file that exists on disk but is not tracked is an error, never a silent default: a
scope that is quietly ignored is a check that quietly shrank.

`python3 docscope.py --dump` prints the validated scope as JSON (or the error, with exit 1), so a program in
another language reads the one set of rules instead of copying them.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

SCOPE_FILE = "doc-checks-scope.json"
# Folders the search for an untracked scope file does not enter.
WALK_SKIP = {"node_modules", ".git", ".worktrees", "dist", "coverage", ".scratch"}
KEYS = (
    "literal_path_folders",
    "onexposure_docs",
    "onexposure_doc_patterns",
    "onexposure_excluded",
    "readme_exempt_prefixes",
    "release_docs",
)


class ScopeError(Exception):
    pass


def tracked_files(root):
    """The tracked paths of the repository at `root`, as git lists them."""
    try:
        result = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], capture_output=True, text=True)
    except OSError as error:
        raise ScopeError(f"git ls-files failed: git could not be run ({error})")
    if result.returncode != 0:
        raise ScopeError("git ls-files failed")
    return [p for p in result.stdout.split("\0") if p]


def parse(text):
    """The scope in `text`, every key present (an empty list when it is not given)."""
    try:
        data = json.loads(text)
    except ValueError as error:
        raise ScopeError(f"{SCOPE_FILE} is not valid JSON: {error}")
    if not isinstance(data, dict):
        raise ScopeError(f"{SCOPE_FILE} must hold one JSON object")
    for key, value in data.items():
        if key not in KEYS:
            raise ScopeError(f"{SCOPE_FILE}: unknown key {key!r}")
        if not isinstance(value, list) or not all(isinstance(item, str) and item for item in value):
            raise ScopeError(f"{SCOPE_FILE}: {key!r} must be a list of non-empty strings")
    for pattern in data.get("onexposure_doc_patterns", []):
        try:
            re.compile(pattern)
        except re.error as error:
            raise ScopeError(f"{SCOPE_FILE}: bad regular expression {pattern!r}: {error}")
    return {key: list(data.get(key, [])) for key in KEYS}


def untracked_scope_files(root, tracked):
    """The scope files on disk under `root` that are not tracked, as repo-relative paths."""
    known = set(tracked)
    found = []
    for folder, names, files in os.walk(root):
        names[:] = [n for n in names if n not in WALK_SKIP]
        for name in files:
            if name == SCOPE_FILE:
                rel = (Path(folder) / name).relative_to(root).as_posix()
                if rel not in known:
                    found.append(rel)
    return sorted(found)


def load(root, paths=None):
    """The scope of the tree at `root`: the tracked scope file's, or an empty one when the tree has none."""
    paths = paths if paths is not None else tracked_files(root)
    loose = untracked_scope_files(root, paths)
    if loose:
        raise ScopeError(f"a scope file is present but not tracked: {', '.join(loose)}; `git add` it or remove it")
    found = [p for p in paths if p.split("/")[-1] == SCOPE_FILE]
    if len(found) > 1:
        raise ScopeError(f"more than one {SCOPE_FILE} is tracked: {', '.join(found)}")
    if not found:
        return parse("{}")
    return parse((Path(root) / found[0]).read_text(encoding="utf-8"))


def _repo_root():
    for candidate in Path(__file__).resolve().parents:
        if (candidate / ".git").exists():
            return candidate
    raise SystemExit("not inside a git repository")


if __name__ == "__main__":
    if sys.argv[1:] != ["--dump"]:
        print("usage: docscope.py --dump")
        sys.exit(2)
    try:
        print(json.dumps(load(_repo_root())))
    except ScopeError as error:
        print(f"scope error: {error}")
        sys.exit(1)
