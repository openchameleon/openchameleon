#!/usr/bin/env python3
"""`onExposure` is described the agreed way, everywhere it is described.

The agreed wording says what the callback signifies: it is called when a user is put in a variation and
shown it, so the team can send it to its analytics. The rule: every in-scope file that mentions
`onExposure` contains the sentence "called when a user is put in a variation and shown it", compared
case-insensitively with whitespace, blockquote markers (`>`), bold and comment asterisks ignored, so a
line wrap or `**Called ...**` still matches.

In scope:
  - the root `README.md`, every `README.md` under `packages/`, and the documents listed in EXTRA_DOCS (where
    the usage guide goes);
  - the documents the tree's optional scope file adds (`docscope.py`): listed paths and path patterns, minus
    the paths it excludes. A tree without a scope file is checked on the documents above alone;
  - the doc comment right above the `onExposure` property in `packages/openchameleon/src/runtime/types.ts`;
    that comment must exist and carry the sentence, whatever else the file says.
Out of scope, because they quote history or the wording itself: `AGENTS.md`, tests, and whatever the scope
file does not add.
A mention counts only outside code fences (``` and ~~~): a file tree or code sample that names `onExposure`
describes nothing.

Output: one line per file that fails, then a summary; `FAILED` and exit 1 on any, `OK` and exit 0
otherwise. Built-in probes are replayed first.

Known limits: the check proves the sentence is present in a file that mentions `onExposure`, not that
every paragraph describing it uses it; a file that says the sentence about something else would pass.
"""
import re
import sys
from pathlib import Path

import docscope

SENTENCE = "called when a user is put in a variation and shown it"
TYPES_FILE = "packages/openchameleon/src/runtime/types.ts"
# Documents beyond the globs below, as repo-relative paths. Add the usage guide here.
EXTRA_DOCS = ["guide/usage.md", "guide/trustworthy-results.md", "guide/migrating-from-aws-chameleon.md"]


def normalize(text):
    """Lower-case, with whitespace, `>`, `*` and backticks collapsed to single spaces."""
    return re.sub(r"[\s>*`]+", " ", text).lower()


def has_sentence(text):
    return SENTENCE in normalize(text)


def in_scope_doc(path, scope):
    if path == "README.md" or path in EXTRA_DOCS or path in scope["onexposure_docs"]:
        return True
    if any(re.fullmatch(pattern, path) for pattern in scope["onexposure_doc_patterns"]):
        return path not in scope["onexposure_excluded"]
    return path.startswith("packages/") and path.endswith("/README.md") and not re.search(
        r"/(node_modules|dist|coverage)/", path)


def outside_fences(text):
    """The text without the lines inside ``` or ~~~ code fences (the fence lines included)."""
    kept, fence = [], None
    for line in text.split("\n"):
        marker = re.match(r"\s*(`{3,}|~{3,})", line)
        if fence is None:
            if marker:
                fence = marker.group(1)
            else:
                kept.append(line)
        elif marker and marker.group(1)[0] == fence[0] and len(marker.group(1)) >= len(fence):
            fence = None
    return "\n".join(kept)


def doc_comment(ts_text):
    """The JSDoc block right above the `onExposure` property, or None (no property, or no comment)."""
    match = re.search(r"^[ \t]*(?:readonly\s+)?onExposure\??\s*:", ts_text, re.M)
    if not match:
        return None
    above = ts_text[:match.start()].rstrip()
    if not above.endswith("*/"):
        return None
    start = above.rfind("/**")
    return above[start:] if start != -1 else None


def problems(files, scope):
    """The failure lines for {path: text}; the doc comment is checked in the types file's text."""
    found = []
    for path in sorted(files):
        text = files[path]
        if path == TYPES_FILE:
            comment = doc_comment(text)
            if comment is None:
                found.append(f"{path}: the onExposure property has no doc comment right above it")
            elif not has_sentence(comment):
                found.append(f"{path}: the onExposure doc comment lacks the agreed sentence")
        elif in_scope_doc(path, scope) and "onexposure" in outside_fences(text).lower() and not has_sentence(text):
            found.append(f"{path}: mentions onExposure without the agreed sentence")
    return found


GOOD_TS = "  /**\n   * Called when a user is put in a variation and shown it. Send it to your analytics.\n   */\n  readonly onExposure?: (e: E) => unknown\n"
# The probes' own scope, with made-up paths: a tree's real scope file is read only by `main`.
PROBE_SCOPE = {
    "onexposure_docs": ["plans/OVERVIEW.md"],
    "onexposure_doc_patterns": ["plans/[0-9][0-9]-[^/]*\\.md"],
    "onexposure_excluded": ["plans/99-tracker.md"],
}
EMPTY_SCOPE = docscope.parse("{}")
PROBES = [
    ("sentence present", {"README.md": "`onExposure` is called when a user is put in a variation and shown it."}, 0),
    ("sentence missing", {"README.md": "`onExposure` is the sink."}, 1),
    ("case and line wraps are ignored",
     {"packages/a/README.md": "onExposure: **Called when a user is put in a\n> variation and\n  shown it.**"}, 0),
    ("a reworded sentence fails", {"plans/05-exposure.md": "onExposure is called whenever a user is assigned."}, 1),
    ("no mention, nothing to say", {"packages/a/README.md": "nothing here"}, 0),
    ("a document matching a scope pattern is in scope", {"plans/06-api.md": "- `onExposure` — the callback."}, 1),
    ("a document the scope lists by path is in scope", {"plans/OVERVIEW.md": "onExposure"}, 1),
    ("a nested package README is in scope", {"packages/a/src/x/README.md": "onExposure"}, 1),
    ("a path the scope excludes, another folder, tests and the agent rules are out of scope",
     {"plans/99-tracker.md": "onExposure", "plans/research/04.md": "onExposure",
      "plans/NOTES.md": "onExposure", "packages/a/tests/x.test.ts": "onExposure",
      "AGENTS.md": "onExposure"}, 0),
    ("a mention only inside a code fence does not count",
     {"plans/00-vision.md": "tree\n```text\n05-exposure.md  onExposure's contract\n```\n"}, 0),
    ("a tilde fence hides a mention too", {"README.md": "~~~\nonExposure\n~~~\n"}, 0),
    ("a mention after a fence counts", {"README.md": "```\nx\n```\nonExposure is a hook"}, 1),
    ("a later numbered document is in scope", {"plans/94-tracking.md": "onExposure sends it"}, 1),
    ("a doc comment with the sentence", {TYPES_FILE: GOOD_TS}, 0),
    ("a doc comment without it", {TYPES_FILE: "  /** Where events go. */\n  readonly onExposure?: F\n"}, 1),
    ("a property with no comment", {TYPES_FILE: "  readonly a?: 1\n  readonly onExposure?: F\n"}, 1),
    ("a comment above a different property does not count",
     {TYPES_FILE: GOOD_TS.replace("onExposure", "other") + "  readonly logger?: L\n  readonly onExposure?: F\n"}, 1),
    ("no onExposure property", {TYPES_FILE: GOOD_TS.replace("onExposure", "other")}, 1),
]
# A tree with no scope file reads the public documents only: the same files that a scope would add are out.
NO_SCOPE_PROBES = [
    ("without a scope file, a pattern-shaped document is out of scope", {"plans/06-api.md": "onExposure"}, 0),
    ("without a scope file, the README is still in scope", {"README.md": "onExposure"}, 1),
]


def run_probes():
    bad = [name for name, files, count in PROBES if len(problems(files, PROBE_SCOPE)) != count]
    bad += [name for name, files, count in NO_SCOPE_PROBES if len(problems(files, EMPTY_SCOPE)) != count]
    for name in bad:
        print(f"probe misread: {name}")
    return not bad


def _repo_root():
    for candidate in Path(__file__).resolve().parents:
        if (candidate / ".git").exists():
            return candidate
    raise SystemExit("not inside a git repository")


def main():
    if not run_probes():
        print("onexposure: FAILED (the rule no longer reads its own examples)")
        return 1
    root = _repo_root()
    try:
        tracked = docscope.tracked_files(root)
        scope = docscope.load(root, tracked)
    except docscope.ScopeError as error:
        print(f"onexposure: FAILED ({error})")
        return 1
    paths = [p for p in tracked if (root / p).is_file()]
    for extra in EXTRA_DOCS + scope["onexposure_docs"]:
        if extra not in paths:
            print(f"onexposure: FAILED (scope error: {extra} is listed as a document to check but not tracked)")
            return 1
    for pattern in scope["onexposure_doc_patterns"]:
        if not any(re.fullmatch(pattern, p) for p in paths):
            print(f"onexposure: FAILED (scope error: the scope pattern {pattern} matches no tracked file)")
            return 1
    wanted = [p for p in paths if in_scope_doc(p, scope) or p == TYPES_FILE]
    if TYPES_FILE not in wanted:
        print(f"onexposure: FAILED (scope error: {TYPES_FILE} not found)")
        return 1
    files = {p: (root / p).read_text(encoding="utf-8") for p in wanted}
    mentioning = [p for p, t in files.items() if p != TYPES_FILE and "onexposure" in outside_fences(t).lower()]
    if len(mentioning) < 3:
        print("onexposure: FAILED (scope error: fewer than 3 docs mention onExposure)")
        return 1
    found = problems(files, scope)
    for line in found:
        print(line)
    if found:
        print(f"onexposure: {len(found)} of {len(mentioning) + 1} files fail. FAILED")
        return 1
    print(f"onexposure: {len(mentioning)} docs and the doc comment describe onExposure the agreed way. OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
