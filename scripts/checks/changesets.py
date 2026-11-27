#!/usr/bin/env python3
"""A pull request that changes what a package ships adds a changeset note.

What a package ships, relative to its folder `packages/<pkg>/`:
  - `src/**`, the built code, except a Markdown file (`*.md`): the build compiles TypeScript only and the
    package publishes only `dist`, `README.md`, `LICENSE` and `NOTICE`, so a module README under `src/`
    never reaches a consumer;
  - `README.md`, `LICENSE`, `NOTICE`;
  - `tsup.config.*` at the package root, which decides the built output;
  - `package.json`, but only when a field other than `version`, `scripts` and `devDependencies`
    changes (dependencies, exports, files, bin, engines, publish settings and every other field reach
    the published manifest). The version bump a release writes, a script edit and a dev dependency
    change do not.
Everything else needs no note: tests, the package's other config, docs, the root config, CI and the
scripts. The test is applied to every package found in `packages/*/package.json`.

A note is a new `.changeset/<name>.md` file added in the range (not `README.md`) whose front matter names
at least one workspace package with a bump (`patch`, `minor` or `major`). An empty note (`---` and
`---` only) means "no release" and does not count. Because the three packages are one fixed group, a
note naming any of them releases all three.

Where it runs, decided by the environment:
  - `CHANGESET_BASE=<ref>` set: compare against that ref (wins over everything below);
  - else a `pull_request` event (`GITHUB_EVENT_NAME`): compare against `origin/$GITHUB_BASE_REF`; a
    missing `GITHUB_BASE_REF` or an unreachable base fails, so a pull request can never skip the check;
  - else print `changeset check skipped: no base (set CHANGESET_BASE=<ref> to run it)` and pass.
The range is `merge-base(base, HEAD)..HEAD`: committed work only, so an uncommitted edit is not seen.

Output: one line per package that needs a note, then a summary; `FAILED` and exit 1 on any problem,
`OK` and exit 0 otherwise. Built-in probes (throwaway git repositories) are replayed on every run, in
every mode.

Known limits: the check proves a valid note exists, not that its text describes the change or that its
bump size is right; a note naming a package the change did not touch still counts, because the group
releases together; a `package.json` field that merely moves around without a change in value is not a
change; a shallow clone without the base fails rather than guessing. The `*.md` allowance under `src/`
holds only while no build step reads Markdown: if a loader or copy step ever bundles a `.md` file into
`dist`, the allowance must go (the tarball check catches a packed `src/` path, not one bundled into `dist`).
"""
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

NOT_SHIPPED_FIELDS = {"version", "scripts", "devDependencies"}
SKIP_MESSAGE = "changeset check skipped: no base (set CHANGESET_BASE=<ref> to run it)"


class CheckError(Exception):
    """The check could not be run (for example an unknown base ref)."""


def git(repo, *args):
    done = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise CheckError(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout


def git_show(repo, rev, path):
    """File content at a revision, or None when the file does not exist there."""
    done = subprocess.run(["git", "-C", str(repo), "show", f"{rev}:{path}"], capture_output=True, text=True)
    return done.stdout if done.returncode == 0 else None


def git_list(repo, *args):
    """A NUL-separated git listing as a list of paths, unquoted so a non-ASCII name is read as written."""
    out = git(repo, "-c", "core.quotePath=false", args[0], "-z", *args[1:])
    return [path for path in out.split("\0") if path]


def load_manifest(text, where):
    """Parse a package.json, naming the file and revision when it is not valid JSON."""
    try:
        manifest = json.loads(text)
    except ValueError as error:
        raise CheckError(f"{where} is not valid JSON: {error}")
    if not isinstance(manifest, dict):
        raise CheckError(f"{where} is not a JSON object")
    return manifest


def package_names(repo, rev):
    """{package folder name: package name} for every packages/*/package.json at a revision."""
    names = {}
    for path in git_list(repo, "ls-tree", "-r", "--name-only", rev, "--", "packages"):
        parts = path.split("/")
        if len(parts) == 3 and parts[2] == "package.json":
            manifest = load_manifest(git_show(repo, rev, path), f"{path} at {rev[:12]}")
            names[parts[1]] = manifest.get("name", parts[1])
    return names


def manifest_ships(old_text, new_text, where):
    """True when a package.json change touches a field that reaches the published manifest."""
    old = load_manifest(old_text, f"{where} at the merge base") if old_text else {}
    new = load_manifest(new_text, f"{where} at HEAD") if new_text else {}
    keys = (set(old) | set(new)) - NOT_SHIPPED_FIELDS
    return any(old.get(key) != new.get(key) for key in keys)


def ships(relative, old_text, new_text, where):
    """Whether a changed file, relative to its package folder, is part of what the package ships."""
    if relative.startswith("src/"):
        # A Markdown file under src/ (a module README or any other note) is never built or packed:
        # the build compiles TypeScript only and `files` publishes dist.
        return not relative.endswith(".md")
    if relative in ("README.md", "LICENSE", "NOTICE"):
        return True
    if re.fullmatch(r"tsup\.config\.[^/]+", relative):
        return True
    if relative == "package.json":
        return manifest_ships(old_text, new_text, where)
    return False


def note_problem(text, workspace_names):
    """None when the note is valid, else the reason it does not count."""
    match = re.match(r"---[ \t]*\r?\n(.*?)^---[ \t]*$", text, re.S | re.M)
    if not match:
        return "no front matter between two `---` lines"
    lines = [line for line in match.group(1).splitlines() if line.strip()]
    if not lines:
        return "empty front matter (an empty note means no release)"
    problems = []
    valid = False
    for line in lines:
        pair = re.match(r"""^\s*["']?([^"':\s][^"':]*?)["']?\s*:\s*["']?([^"'\s]*)["']?\s*$""", line)
        if not pair:
            problems.append(f"unreadable line `{line.strip()}`")
        elif pair.group(1) not in workspace_names:
            problems.append(f"`{pair.group(1)}` is not a workspace package")
        elif pair.group(2) not in ("patch", "minor", "major"):
            problems.append(f"`{pair.group(1)}` has bump `{pair.group(2)}`, not patch, minor or major")
        else:
            valid = True
    return None if valid else "; ".join(problems)


def evaluate(repo, base):
    """Return (packages needing a note, whether a valid note was added, one line per rejected note)."""
    divergence = git(repo, "merge-base", base, "HEAD").strip()
    changed = git_list(repo, "diff", "--name-only", "--no-renames", divergence, "HEAD")
    # A package that exists at either end counts, so deleting one still needs a note.
    names = {**package_names(repo, divergence), **package_names(repo, "HEAD")}
    shipped = []
    for folder, name in sorted(names.items()):
        prefix = f"packages/{folder}/"
        for path in changed:
            if path.startswith(prefix):
                relative = path[len(prefix):]
                if ships(relative, git_show(repo, divergence, path), git_show(repo, "HEAD", path), path):
                    shipped.append(name)
                    break
    added = git_list(repo, "diff", "--name-only", "--no-renames", "--diff-filter=A", divergence, "HEAD",
                     "--", ".changeset")
    notes = [p for p in added if re.fullmatch(r"\.changeset/[^/]+\.md", p) and p != ".changeset/README.md"]
    workspace_names = set(names.values())
    rejected, has_note = [], False
    for path in notes:
        reason = note_problem(git_show(repo, "HEAD", path) or "", workspace_names)
        if reason is None:
            has_note = True
        else:
            rejected.append(f"{path}: not a valid note: {reason}")
    return shipped, has_note, rejected


def run(repo, base):
    """Print the verdict for one range and return the exit code."""
    shipped, has_note, rejected = evaluate(repo, base)
    if shipped and not has_note:
        for line in rejected:
            print(line)
        for name in shipped:
            print(f"{name}: changes what it ships, but no changeset note was added")
        print("FAILED: add a note with `pnpm changeset` (see .changeset/README.md)")
        return 1
    print("OK: " + ("a changeset note covers the shipped change" if shipped else "no shipped file changed"))
    return 0


def resolve_base(env):
    """The base ref to compare against, or None when the check is not enforced here."""
    if env.get("CHANGESET_BASE"):
        return env["CHANGESET_BASE"]
    if env.get("GITHUB_EVENT_NAME") == "pull_request":
        ref = env.get("GITHUB_BASE_REF")
        if not ref:
            raise CheckError("a pull request event without GITHUB_BASE_REF: cannot find the base")
        return f"origin/{ref}"
    return None


# --- built-in probes -------------------------------------------------------------------------------

PACKAGE_JSON = {"name": "pkg-a", "version": "0.0.0", "dependencies": {"x": "1.0.0"},
                "devDependencies": {"d": "1.0.0"}, "scripts": {"build": "tsup"}}
NOTE = '---\n"pkg-a": patch\n---\n\nFix a thing.\n'


def _commit(repo, files, message="change"):
    for path, content in files.items():
        target = Path(repo, path)
        if content is None:
            target.unlink()
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content)
    git(repo, "add", "-A")
    git(repo, "-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "commit", "-q", "-m", message)


def _fixture():
    repo = tempfile.mkdtemp(prefix="changesets-probe-")
    git(repo, "init", "-q", "-b", "main")
    _commit(repo, {
        "packages/a/package.json": json.dumps(PACKAGE_JSON, indent=2),
        "packages/a/src/index.ts": "export const a = 1;\n",
        "packages/a/tests/a.test.ts": "// test\n",
        "packages/a/README.md": "# a\n",
        "packages/a/tsup.config.ts": "export default {};\n",
        "docs/guide.md": "# guide\n",
        ".changeset/README.md": "# changesets\n",
        ".changeset/config.json": "{}\n",
    }, "base")
    return repo


def _manifest(**changes):
    return json.dumps({**PACKAGE_JSON, **changes}, indent=2)


# (description, files changed after the base commit, expected exit code)
PROBES = [
    ("a docs-only change passes", {"docs/guide.md": "# guide 2\n"}, 0),
    ("a test-only change passes", {"packages/a/tests/a.test.ts": "// test 2\n"}, 0),
    ("a code change without a note fails", {"packages/a/src/index.ts": "export const a = 2;\n"}, 1),
    ("a module README under src/ needs no note", {"packages/a/src/README.md": "# module 2\n"}, 0),
    ("a new module README under src/ needs no note", {"packages/a/src/sub/README.md": "# sub\n"}, 0),
    ("a new source file without a note fails", {"packages/a/src/new.ts": "export {};\n"}, 1),
    ("any Markdown file under src/ needs no note", {"packages/a/src/notes.md": "# notes\n"}, 0),
    ("a src/x.md.ts file without a note fails", {"packages/a/src/x.md.ts": "export {};\n"}, 1),
    ("a src/README.md.ts file without a note fails", {"packages/a/src/README.md.ts": "export {};\n"}, 1),
    ("a JSON file under src/ without a note fails", {"packages/a/src/data.json": "{}\n"}, 1),
    ("a src/ file whose name only ends in md fails", {"packages/a/src/cmd": "x\n"}, 1),
    ("a code change with a note passes",
     {"packages/a/src/index.ts": "export const a = 2;\n", ".changeset/fix.md": NOTE}, 0),
    ("a code change with an empty note fails",
     {"packages/a/src/index.ts": "export const a = 2;\n", ".changeset/empty.md": "---\n---\n"}, 1),
    ("a code change with a note for an unknown package fails",
     {"packages/a/src/index.ts": "export const a = 2;\n",
      ".changeset/other.md": '---\n"nope": patch\n---\n\nText.\n'}, 1),
    ("a README.md in .changeset is not a note",
     {"packages/a/src/index.ts": "export const a = 2;\n", ".changeset/README.md": "# changed\n"}, 1),
    ("a note in a subfolder is not a note",
     {"packages/a/src/index.ts": "export const a = 2;\n", ".changeset/sub/fix.md": NOTE}, 1),
    ("a dependency change without a note fails",
     {"packages/a/package.json": _manifest(dependencies={"x": "2.0.0"})}, 1),
    ("an exports change without a note fails",
     {"packages/a/package.json": _manifest(exports={".": "./dist/index.js"})}, 1),
    ("a dependency change with a note passes",
     {"packages/a/package.json": _manifest(dependencies={"x": "2.0.0"}), ".changeset/dep.md": NOTE}, 0),
    ("a version-only change passes", {"packages/a/package.json": _manifest(version="0.1.0")}, 0),
    ("a scripts-only change passes", {"packages/a/package.json": _manifest(scripts={"build": "x"})}, 0),
    ("a dev-dependency-only change passes",
     {"packages/a/package.json": _manifest(devDependencies={"d": "2.0.0"})}, 0),
    ("a README change without a note fails", {"packages/a/README.md": "# a2\n"}, 1),
    ("a build-config change without a note fails", {"packages/a/tsup.config.ts": "export default {x: 1};\n"}, 1),
    ("a non-ASCII source file without a note fails", {"packages/a/src/\u00e9.ts": "export {};\n"}, 1),
    ("a non-ASCII source file with a non-ASCII note name passes",
     {"packages/a/src/\u00e9.ts": "export {};\n", ".changeset/caf\u00e9.md": NOTE}, 0),
    ("a deleted package without a note fails",
     {"packages/a/package.json": None, "packages/a/src/index.ts": None, "packages/a/tests/a.test.ts": None,
      "packages/a/README.md": None, "packages/a/tsup.config.ts": None}, 1),
    ("a deleted package with a note passes",
     {"packages/a/package.json": None, "packages/a/src/index.ts": None, "packages/a/tests/a.test.ts": None,
      "packages/a/README.md": None, "packages/a/tsup.config.ts": None, ".changeset/gone.md": NOTE}, 0),
    ("a package.json that is not JSON is an error",
     {"packages/a/package.json": "{ not json"}, "error"),
    ("a note alone passes", {".changeset/fix.md": NOTE}, 0),
    ("a deleted note does not count",
     {"packages/a/src/index.ts": "export const a = 2;\n", ".changeset/README.md": None}, 1),
]


def run_captured(repo):
    """Run one range with its output captured; return (exit code or 'error', printed text)."""
    buffer = io.StringIO()
    saved, sys.stdout = sys.stdout, buffer
    try:
        try:
            code = run(repo, "base")
        except CheckError as error:
            print(f"FAILED: {error}")
            code = "error"
    finally:
        sys.stdout = saved
    return code, buffer.getvalue()


# (description, note text, text the failure output must contain)
REJECTION_PROBES = [
    ("a note with no front matter is named", "Just text.\n", "not a valid note: no front matter"),
    ("an empty note is named", "---\n---\n", "empty front matter"),
    ("an unknown package is named", '---\n"nope": patch\n---\n', "`nope` is not a workspace package"),
    ("a `none` bump is named", '---\n"pkg-a": none\n---\n', "bump `none`"),
]


def probe_failures():
    """Run every probe in its own throwaway repository; return the descriptions that misbehaved."""
    failures = []
    for description, files, expected in PROBES:
        repo = _fixture()
        try:
            git(repo, "branch", "base")
            _commit(repo, files)
            code, printed = run_captured(repo)
            if code != expected:
                failures.append(f"probe '{description}': expected exit {expected}, got {code}")
        finally:
            subprocess.run(["rm", "-rf", repo])
    for description, note, wanted in REJECTION_PROBES:
        repo = _fixture()
        try:
            git(repo, "branch", "base")
            _commit(repo, {"packages/a/src/index.ts": "export const a = 2;\n", ".changeset/bad.md": note})
            code, printed = run_captured(repo)
            if code != 1 or wanted not in printed or ".changeset/bad.md" not in printed:
                failures.append(f"probe '{description}': exit {code}, output {printed.strip()!r}")
        finally:
            subprocess.run(["rm", "-rf", repo])
    env_cases = [
        ("no base and no pull request skips", {}, None, False),
        ("CHANGESET_BASE wins", {"CHANGESET_BASE": "x", "GITHUB_EVENT_NAME": "pull_request"}, "x", False),
        ("a pull request uses origin/<base ref>",
         {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_BASE_REF": "main"}, "origin/main", False),
        ("a pull request without a base ref fails", {"GITHUB_EVENT_NAME": "pull_request"}, None, True),
        ("a push event skips", {"GITHUB_EVENT_NAME": "push"}, None, False),
    ]
    for description, env, expected, raises in env_cases:
        try:
            got, failed = resolve_base(env), False
        except CheckError:
            got, failed = None, True
        if got != expected or failed != raises:
            failures.append(f"probe '{description}': got {got!r}, raised {failed}")
    return failures


def main():
    failures = probe_failures()
    if failures:
        print("\n".join(failures))
        print("FAILED: the built-in probes do not behave")
        return 1
    try:
        base = resolve_base(os.environ)
        if base is None:
            print(SKIP_MESSAGE)
            return 0
        repo = Path(__file__).resolve().parents[2]
        return run(repo, base)
    except CheckError as error:
        print(f"FAILED: {error}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
