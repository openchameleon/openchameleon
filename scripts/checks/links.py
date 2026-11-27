#!/usr/bin/env python3
"""Every repo-relative path in the docs must resolve.

Three assertions, because a markdown link checker only makes the first one:
  1. every `[text](path)` target exists;
  2. every literal `scripts/...` path exists — and every literal path under a folder the optional scope
     file lists (`docscope.py`) — *including inside fenced code blocks*, which is where a `cp -R` line goes
     stale with nothing to notice it;
  3. every `#anchor` on a link to a markdown file names a heading in that file,
     slugged the way GitHub slugs it — one long document lives on its anchors.
Plus a scope assertion, because a checker that silently reads nothing is worse
than no checker at all.
"""
import re
import sys
import unicodedata
from pathlib import Path

import docscope

def _repo_root() -> Path:
    """Walk up to the repo root, so this file can move without silently
    checking the wrong tree — the failure the scope assertion below caught."""
    here = Path(__file__).resolve()
    for candidate in here.parents:
        if (candidate / ".git").exists():
            return candidate
    raise SystemExit("not inside a git repository")


ROOT = _repo_root()
# Folders whose literal paths are verified: `scripts`, plus any the scope file lists (other `docs/...` mentions
# in raw notes name other products' files, so a folder is never guessed).
BASE_DIRS = ("scripts",)
# A worktree is another checkout (its own run checks it); installed packages and build output are not this
# repository's docs.
SKIP = {".git", ".worktrees", ".scratch", "node_modules", "dist", "coverage"}

# The cut copies every file under this folder over the file at the same path in the public tree (the top
# README.md is this folder's own page, and README.public.md becomes the root README.md), so a link in one
# of them is written for, and resolved from, the place the file lands.
OVERLAY = "scripts/cut/public"


def link_base(rel: Path) -> Path:
    """The folder a document's relative links resolve from: its own, unless it is an overlay file, whose
    links resolve from the place the cut puts it."""
    parts = rel.as_posix().split("/")
    prefix = OVERLAY.split("/")
    if parts[: len(prefix)] != prefix or rel.as_posix() == f"{OVERLAY}/README.md":
        return ROOT / rel.parent
    landing = parts[len(prefix):]
    if landing == ["README.public.md"]:
        landing = ["README.md"]
    return (ROOT.joinpath(*landing)).parent


LINK = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
EXTERNAL = re.compile(r"^(https?:|mailto:|#|<)")
HEADING = re.compile(r"^(#{1,6}) +(.+?) *#* *$")
HTML_ID = re.compile(r"""<a\s+(?:id|name)=["']([^"']+)["']""")


def slug(text: str) -> str:
    """GitHub's heading slug: link markup reduced to its text, tags removed,
    lowercased, everything but letters, marks, digits, spaces, hyphens and
    underscores dropped, then each space turned into a hyphen. Checked against
    GitHub's renderer on every heading in this repo. Known limit: a heading made
    of nothing but an HTML-like `<placeholder>` is slugged differently by GitHub,
    so keep placeholders out of headings."""
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"<[^>]+>", "", text).lower()
    kept = (ch for ch in text
            if ch in " -_" or unicodedata.category(ch)[0] in "LM" or unicodedata.category(ch) in ("Nd", "Nl"))
    return "".join(kept).replace(" ", "-")


def anchors(path: Path) -> set:
    """Every anchor GitHub renders for a markdown file; repeats get -1, -2, ..."""
    seen, found, fence = {}, set(), False
    for line in path.read_text().splitlines():
        if line.lstrip().startswith("```"):
            fence = not fence
            continue
        if fence:
            continue
        found.update(HTML_ID.findall(line))
        m = HEADING.match(line)
        if not m:
            continue
        base = result = slug(m.group(2))
        while result in seen:
            seen[base] += 1
            result = f"{base}-{seen[base]}"
        seen[result] = 0
        found.add(result)
    return found


def docs():
    for p in sorted(ROOT.rglob("*.md")):
        # Relative to the root: a worktree sits under .worktrees/, so its own absolute path holds one.
        if not any(part in SKIP for part in p.relative_to(ROOT).parts):
            yield p


def literal_pattern(folders):
    return re.compile(r"(?<![\w./-])((?:%s)/[A-Za-z0-9._/-]+)" % "|".join(re.escape(f) for f in folders))


def main() -> int:
    try:
        scope = docscope.load(ROOT)
    except docscope.ScopeError as error:
        print(f"scope error  {error}")
        print("FAILED")
        return 1
    literal_re = literal_pattern(BASE_DIRS + tuple(scope["literal_path_folders"]))
    failures = []
    seen = 0
    anchored = 0
    cache = {}

    def has_anchor(doc: Path, frag: str) -> bool:
        if doc not in cache:
            cache[doc] = anchors(doc)
        return frag in cache[doc]

    for path in docs():
        seen += 1
        rel = path.relative_to(ROOT)
        base = link_base(rel)
        for n, line in enumerate(path.read_text().splitlines(), 1):
            for raw in LINK.findall(line):
                raw = raw.split()[0].strip()
                if re.match(r"^(https?:|mailto:|<)", raw):
                    continue
                target, _, frag = raw.partition("#")
                if target and not (base / target).exists():
                    failures.append(f"broken link  {rel}:{n} -> {target}")
                    continue
                doc = (base / target).resolve() if target else path
                if frag and doc.suffix == ".md":
                    anchored += 1
                    if not has_anchor(doc, frag):
                        failures.append(f"broken anchor {rel}:{n} -> {raw}")

            for literal in literal_re.findall(line):
                literal = literal.rstrip(".,;:)`'\"")
                if not (ROOT / literal).exists():
                    failures.append(f"stale path   {rel}:{n} -> {literal}")

    if seen < 5:
        failures.append(f"scope error  only {seen} markdown files seen")

    print(f"checked {seen} markdown files and {anchored} anchored links")
    for f in sorted(set(failures)):
        print(f)
    if failures:
        print("FAILED")
        return 1
    print("OK - every repo-relative path and anchor resolves")
    return 0


if __name__ == "__main__":
    sys.exit(main())
