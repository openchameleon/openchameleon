#!/usr/bin/env python3
"""Every written-out list of the repository's gates must equal `scripts.check` in the root `package.json`.

The rule: the source is the `check` script, split on `&&`; each part must be exactly `pnpm run <gate>`, and
the ordered gate names are the truth (anything else in that string is an error, never guessed at). Four
files hold written-out copies; each list is found by where it starts and ended at a structural boundary,
never by the wording after it and never by a gate's name, then compared in order:
  1. `.github/workflows/ci.yml`: below `jobs:`, the `run:` steps whose value is `pnpm <gate>` or
     `pnpm run <gate>` (after `- ` or inside a `- name:` step; a trailing `# comment` is dropped;
     `pnpm --version` and `pnpm install ...` are not gates). Gate steps must sit in exactly one job. A gate
     step with arguments (`pnpm test --silent`) counts as that gate and is reported as not in the
     `pnpm <gate>` form, since its arguments make CI run something `pnpm check` does not.
  2. `.husky/README.md`: starts at the first `pnpm check: ` and runs over `name,` items (across wrapped
     lines) up to the first item with no comma after it; the words after are not read.
  3. `.github/workflows/README.md`: (a) the figure whose title line has "Figure ... one CI run": its
     `->` chain after the last `pnpm install` step, ended at the last line that continues the chain (a
     following line without an arrow is not part of it); (b) the first column (`| `gate` |`) of the table
     under the heading that starts `## The gates`.
  4. the root `README.md`: starts at "`pnpm check`, which runs " and reads comma-separated items, the last
     after `and` (an Oxford comma is fine); the words after the last item are not read.
A gate name is any run of letters, digits, `_`, `:` and `-` (the shape of an npm script name). Words after the hooks list or the root list are gate-shaped too, so the end of a list is found by
structure, not by knowing the gates: every item followed by a comma is a list item (an unknown one is
reported as an extra gate); the root item after `and` or `, and` is a list item; the final segment, the
text after the last comma when no `and` introduced it, counts only through its first word, and that word
is a list item when it contains a colon (prose words never do), or when the end of the text, a blank line or punctuation comes right after it (an em or
en dash, a spaced hyphen, `.`, `;`, `:`, `(` or `)`). Otherwise the segment is prose and is not read
(`..., check:examples, which is the list CI runs` and `..., check:examples, with no manual setup` pass;
`..., check:examples, stale - in that order` reports `stale`). Nothing is matched against the names in
`package.json`, so a renamed or removed gate is still reported as extra or missing. A list whose anchor cannot be found is a failure
too (`list not found`, naming the anchor it looked for), so a renamed figure title or heading cannot make the check pass silently.

Output: one line per problem naming the file, the list and the first difference (a missing gate, an
extra gate, or the first position where the order differs), then a summary; `FAILED` and exit 1 on any
problem, `OK` and exit 0 otherwise.

Known limits: a colon-less last item must be followed by punctuation, the end of the text or a blank
line; prose whose first word is followed by a comma or a full stop (`..., however, ...`, `i.e.`) is read as an
item and reported as extra; a `(` after an item ends the list early, so a gate written with a parenthetical
(`lint (eslint), lint:arch`) reports the next gate as missing; a stale last item followed by more words with no punctuation between (`..., build, stale in that
order`) is read as prose and is not seen; a line end is not a terminator, because lists wrap over lines; only those five lists are read; a
blank line inside the chain is skipped, but a non-blank line without an arrow ends it; a gate named in some other sentence is not compared; the
words around a list may change freely but its anchors (above) may not; a `run: |` block holding several
commands is not read as gate steps. Standard library only; built-in probes are replayed on every run first.
"""
import json
import re
import sys
from pathlib import Path

ARROW = "─►"  # the box-drawing arrow used in the figures
DASH = "—"

CI = ".github/workflows/ci.yml"
HUSKY = ".husky/README.md"
WORKFLOWS = ".github/workflows/README.md"
ROOT_README = "README.md"
PACKAGE = "package.json"
FILES = [PACKAGE, CI, HUSKY, WORKFLOWS, ROOT_README]


def _repo_root() -> Path:
    here = Path(__file__).resolve()
    for candidate in here.parents:
        if (candidate / ".git").exists():
            return candidate
    raise SystemExit("not inside a git repository")


def source_gates(package_text):
    """The ordered gate names in `scripts.check`, or (None, error)."""
    try:
        command = json.loads(package_text)["scripts"]["check"]
    except (ValueError, KeyError, TypeError):
        return None, f"{PACKAGE}: no `scripts.check` string to read"
    gates = []
    for part in command.split("&&"):
        found = re.fullmatch(r"\s*pnpm run (\S+)\s*", part)
        if not found:
            return None, f"{PACKAGE}: `scripts.check` has a part that is not `pnpm run <gate>`: {part.strip()!r}"
        gates.append(found.group(1))
    return gates, None


GATE = r"[\w:-]+"  # the shape of an npm script name; membership in scripts.check is never used to find a list


def ci_list(text):
    """The gates run by the one CI job that has `run: pnpm <gate>` steps, and notes on odd steps.

    A step is a `run:` key (after `- ` or inside a `- name:` step) whose value starts with `pnpm`; a
    trailing YAML comment is dropped; `pnpm run <gate>` is the same gate as `pnpm <gate>`; `pnpm --version`
    and `pnpm install ...` are not gates. A gate step with arguments counts as that gate and is also
    reported, because its arguments make CI run something other than `pnpm check` runs."""
    jobs = {}
    notes = []
    in_jobs = False
    current = None
    for line in text.splitlines():
        if re.match(r"^jobs:\s*(#.*)?$", line):
            in_jobs = True
            continue
        if not in_jobs:
            continue
        if re.match(r"^\S", line) and not line.startswith("#"):
            break
        job = re.match(r"^  ([\w-]+):\s*(#.*)?$", line)
        if job:
            current = job.group(1)
            continue
        step = re.match(r"^\s*(?:- )?run:\s*(.*?)\s*$", line)
        if not step or current is None:
            continue
        value = re.sub(r"\s+#.*$", "", step.group(1)).strip()
        words = value.split()
        if len(words) < 2 or words[0] != "pnpm" or words[1].startswith("-") or words[1] == "install":
            continue
        rest = words[1:]
        if rest[0] == "run" and len(rest) > 1:
            rest = rest[1:]
        if not re.fullmatch(GATE, rest[0]):
            continue
        jobs.setdefault(current, []).append(rest[0])
        if len(rest) > 1:
            notes.append(f"step `{value}` is not in the `pnpm <gate>` form")
    if len(jobs) > 1:
        return None, [f"gate steps found in {len(jobs)} jobs; expected one"]
    return (next(iter(jobs.values())) if jobs else None), notes


WORD = r"[\w:-]*\w"  # a gate-shaped word; a trailing `:` or `-` is left for the terminator test
TERMINATED = re.compile(r"(?:\s*$|\s*\x00|[.;:)]|\s*\(|\s*[\u2014\u2013]|\s+-\s)")


def flatten(text):
    """Whitespace collapsed to single spaces, except that a blank line (the end of a paragraph) becomes a NUL
    marker, which counts as a terminator after a list's last item."""
    text = re.sub(r"[ \t]+\n", "\n", text)
    return re.sub(r"\n\n+", " \x00 ", text).replace("\n", " ")


class GateList(list):
    """A list of gate names that remembers the colon-less word, if any, that was read as prose after it."""

    dropped = None


def final_item(flat, pos):
    """The last segment of a list (the text after its last comma, when no `and` introduced it): its first
    word is a list item when it contains a colon (prose words never do), or when the end of the text, a
    blank line or punctuation (an em or en dash, a spaced hyphen, `.`, `;`, `:`, `(` or `)`) comes right
    after it. Otherwise the segment is prose. Returns (item or None, the word dropped as prose or None)."""
    word = re.compile(r"\s*(" + WORD + ")").match(flat, pos)
    if not word:
        return None, None
    if ":" in word.group(1) or TERMINATED.match(flat, word.end()):
        return word.group(1), None
    return None, word.group(1)


def husky_list(text):
    """The list after `pnpm check: ` in the hooks figure: `name,` items across wrapped lines, ended by the
    first item with no comma after it; the words after the list are never read."""
    flat = flatten(text)
    start = flat.find("pnpm check: ")
    if start < 0:
        return None
    pos = start + len("pnpm check: ")
    items = GateList()
    while True:
        item = re.compile(r"\s*(" + WORD + ")(,)?").match(flat, pos)
        if not item:
            break
        if not item.group(2):
            last, items.dropped = final_item(flat, pos)
            if last:
                items.append(last)
            break
        items.append(item.group(1))
        pos = item.end()
    return items or None


def workflow_chain(text):
    """The arrow chain of the CI-run figure after its last `pnpm install` step, ended where the arrows end."""
    figure = re.search(r"Figure [^\n]*one CI run[^\n]*\n(.*?)```", text, re.S)
    if not figure:
        return None
    chain = []
    started = False
    for line in figure.group(1).splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if not started:
            if ARROW in stripped:
                started = True
                chain.append(stripped)
            continue
        if stripped.startswith(ARROW) or (chain and chain[-1].endswith(ARROW)):
            chain.append(stripped)
        else:
            break
    items = [i.strip() for i in re.sub(r"\s+", " ", " ".join(chain)).split(ARROW)]
    last_install = max((n for n, i in enumerate(items) if i.startswith("pnpm install")), default=None)
    if last_install is None:
        return None
    return [i for i in items[last_install + 1:] if i] or None


def workflow_table(text):
    section = re.search(r"\n## The gates[^\n]*\n(.*?)(?=\n## )", text, re.S)
    if not section:
        return None
    rows = re.findall(r"^\|\s*`([^`]+)`\s*\|", section.group(1), re.M)
    return rows or None


def root_sentence(text):
    """The items after `which runs ` in the `pnpm check` sentence: comma-separated, the last after `and`
    (an Oxford comma is fine); the words after the list are never read."""
    flat = flatten(text).replace("`", "")
    start = flat.find("pnpm check, which runs ")
    if start < 0:
        return None
    pos = start + len("pnpm check, which runs ")
    items = GateList()
    while True:
        item = re.compile(r"\s*(and\s+)?(" + WORD + ")(,)?").match(flat, pos)
        if not item:
            break
        pos = item.end()
        if item.group(1):
            items.append(item.group(2))  # the item after `and` is explicitly the last
            break
        if item.group(3):
            items.append(item.group(2))
            continue
        if flat.startswith(" and ", pos):
            items.append(item.group(2))
            continue
        last, items.dropped = final_item(flat, item.start(2))
        if last:
            items.append(last)
        break
    return items or None


def difference(expected, actual):
    """The first difference between two ordered lists, or None."""
    for gate in expected:
        if gate not in actual:
            return f"missing gate `{gate}`"
    for gate in actual:
        if gate not in expected:
            return f"extra gate `{gate}`"
    for gate in actual:
        if actual.count(gate) > expected.count(gate):
            times = actual.count(gate)
            return f"gate `{gate}` appears {'twice' if times == 2 else f'{times} times'}"
    for position, (want, got) in enumerate(zip(expected, actual), 1):
        if want != got:
            return f"order differs at position {position}: expected `{want}`, found `{got}`"
    return None


def problems(files):
    """Every problem found in `files` (path to text); an empty list means they all agree."""
    out = []
    gates, error = source_gates(files.get(PACKAGE, ""))
    if error:
        return [error]
    lists = [
        (CI, "the `- run: pnpm <gate>` steps", ci_list, "`jobs:` with `run: pnpm <gate>` steps below it"),
        (HUSKY, "the `pnpm check:` list in the hooks figure", husky_list,
         "`pnpm check: ` in the hooks figure"),
        (WORKFLOWS, "the CI-run figure's chain", workflow_chain,
         "a figure titled `Figure ... one CI run` whose arrow chain has a `pnpm install` step"),
        (WORKFLOWS, "the gate table's first column", workflow_table,
         "a `## The gates` heading, a `| `gate` |` table and a later `## ` heading"),
        (ROOT_README, "the `pnpm check` sentence", root_sentence,
         "\"`pnpm check`, which runs \""),
    ]
    for path, name, reader, anchor in lists:
        if path not in files:
            out.append(f"{path}: {name}: file not found")
            continue
        actual = reader(files[path])
        notes = []
        if isinstance(actual, tuple):
            actual, notes = actual
        if actual is None:
            out.extend(f"{path}: {name}: {note}" for note in notes)
            if not notes:
                out.append(f"{path}: {name}: list not found (looked for {anchor})")
            continue
        out.extend(f"{path}: {name}: {note}" for note in notes)
        diff = difference(gates, actual)
        dropped = getattr(actual, "dropped", None)
        # The hint explains one case only: the last gate itself was read as prose. Any other missing gate
        # has its own cause, and the hint would point the reader at the wrong fix.
        if gates and dropped == gates[-1] and diff == f"missing gate `{gates[-1]}`":
            diff += (f" (the last word `{dropped}` was read as prose: end the list with a dash, a full stop "
                     "or a blank line)")
        if diff:
            out.append(f"{path}: {name}: {diff}")
    return out


# Probes: a small set of files is rendered from a gate list, then one fault is planted; each probe is
# (name, files, the problem lines that must contain these fragments, in order). Replayed on every run.
def render(gates, husky=None, chain=None, table=None, sentence=None, ci=None):
    husky = gates if husky is None else husky
    chain = gates if chain is None else chain
    table = gates if table is None else table
    sentence = gates if sentence is None else sentence
    ci = gates if ci is None else ci
    steps = "\n".join(f"      - run: pnpm {g}" for g in ci)
    prose = ", ".join(sentence[:-1]) + " and " + sentence[-1]
    return {
        PACKAGE: json.dumps({"scripts": {"check": " && ".join(f"pnpm run {g}" for g in gates)}}),
        CI: "jobs:\n  build-test:\n    steps:\n      - run: pnpm --version\n      - run: pnpm install --frozen-lockfile\n"
            "      # a comment between steps\n" + steps + "\n",
        HUSKY: "pnpm check: " + ", ".join(husky[:2]) + ",\n      " + ", ".join(husky[2:]) + " " + DASH + " in that order\n",
        WORKFLOWS: "Figure " + DASH + " one CI run (expected)\n\n checkout " + ARROW + " Node " + ARROW + " pnpm " + ARROW
                   + " pnpm install\n   " + ARROW + " " + f" {ARROW} ".join(chain[:2]) + "\n   " + ARROW + " "
                   + f" {ARROW} ".join(chain[2:]) + "\n```\n\n## The gates\n\n| Gate | What |\n| --- | --- |\n"
                   + "".join(f"| `{g}` | does it |\n" for g in table) + "\n## Where it runs\n\n| `verify` | x |\n",
        ROOT_README: "pass `pnpm install` and then `pnpm check`, which runs " + prose + ",\nwith no manual setup.\n",
    }


G = ["lint", "format:check", "check:docs", "test", "build"]
G2 = ["lint", "format:check", "check:docs", "test", "check:examples"]
PROBES = [
    ("agreeing lists pass", render(G), []),
    ("a gate missing from the hooks README", render(G, husky=["lint", "check:docs", "test", "build"]),
     [HUSKY + ": the `pnpm check:` list in the hooks figure: missing gate `format:check`"]),
    ("an extra gate in CI", render(G, ci=G + ["smoke"]), [CI + ": the `- run: pnpm <gate>` steps: extra gate `smoke`"]),
    ("two gates swapped in the figure chain", render(G, chain=["lint", "check:docs", "format:check", "test", "build"]),
     [WORKFLOWS + ": the CI-run figure's chain: order differs at position 2"]),
    ("a gate missing from the table", render(G, table=G[:-1]),
     [WORKFLOWS + ": the gate table's first column: missing gate `build`"]),
    ("a gate missing from the root sentence", render(G, sentence=G[1:]),
     [ROOT_README + ": the `pnpm check` sentence: missing gate `lint`"]),
    ("a repeated gate", render(G, husky=G + ["build"]),
     [HUSKY + ": the `pnpm check:` list in the hooks figure: gate `build` appears twice"]),
]


def _probe_cases():
    cases = list(PROBES)
    files = render(G)
    files[HUSKY] = "the hooks figure was renamed\n"
    cases.append(("a hooks list that cannot be found", files, [HUSKY + ": the `pnpm check:` list in the hooks figure: list not found"]))
    files = render(G)
    files[WORKFLOWS] = files[WORKFLOWS].replace("## The gates", "## Gates")
    cases.append(("a renamed gate-table heading", files, [WORKFLOWS + ": the gate table's first column: list not found"]))
    files = render(G)
    del files[CI]
    cases.append(("a missing file", files, [CI + ": the `- run: pnpm <gate>` steps: file not found"]))
    files = render(G)
    files[PACKAGE] = json.dumps({"scripts": {"check": "pnpm run lint && echo hi"}})
    cases.append(("a check script part that is not `pnpm run <gate>`", files, [PACKAGE + ": `scripts.check` has a part that is not"]))
    def replaced(files, path, old, new_text):
        assert old in files[path], (path, old)
        files[path] = files[path].replace(old, new_text, 1)
        return files

    def edited(path, old, new_text, gates=G):
        return replaced(render(gates), path, old, new_text)

    def root_edit(old1, new1, old2, new2):
        files = edited(ROOT_README, old1, new1)
        assert old2 in files[ROOT_README], old2
        files[ROOT_README] = files[ROOT_README].replace(old2, new2, 1)
        return files

    # the sentence or heading around a correct list may change without the list failing
    cases += [
        ("hooks tail reworded", edited(HUSKY, DASH + " in that order", DASH + " in this order"), []),
        ("hooks tail with a plain hyphen", edited(HUSKY, DASH + " in that order", "- in that order"), []),
        ("hooks tail dropped", edited(HUSKY, " " + DASH + " in that order", " (the list CI runs)"), []),
        ("root tail reworded", edited(ROOT_README, "\nwith no manual setup", "\nwithout manual setup"), []),
        ("root list with an Oxford comma", edited(ROOT_README, " and build", ", and build"), []),
        ("gate-table heading with extra words", edited(WORKFLOWS, "## The gates", "## The gates (all)"), []),
        ("a new gate placed first everywhere", render(["pre"] + G), []),
        ("the first gate renamed everywhere", render(["eslint"] + G[1:]), []),
        ("CI step with a trailing comment", edited(CI, "- run: pnpm test", "- run: pnpm test # why"), []),
        ("CI step with a name line", edited(CI, "      - run: pnpm test", "      - name: Test\n        run: pnpm test"), []),
        ("CI step in the `pnpm run <gate>` form", edited(CI, "- run: pnpm test", "- run: pnpm run test"), []),
        ("a note line after the chain", edited(WORKFLOWS, "\n```\n", "\n(a note)\n```\n"), []),
        ("CI step with arguments",
         edited(CI, "- run: pnpm test", "- run: pnpm test --silent"),
         [CI + ": the `- run: pnpm <gate>` steps: step `pnpm test --silent` is not in the `pnpm <gate>` form"]),
        ("gate steps in two CI jobs", edited(CI, "      - run: pnpm test", "      - run: pnpm test\n  other:\n    steps:\n      - run: pnpm lint"),
         [CI + ": the `- run: pnpm <gate>` steps: gate steps found in 2 jobs; expected one"]),
        ("a gate missing from the CI figure chain still caught after a new first gate",
         edited(WORKFLOWS, " " + ARROW + " pre", "", ["pre"] + G),
         [WORKFLOWS + ": the CI-run figure's chain: missing gate `pre`"]),
        ("the figure removed", edited(WORKFLOWS, "Figure " + DASH + " one CI run", "A picture"),
         [WORKFLOWS + ": the CI-run figure's chain: list not found"]),
        ("the root sentence removed", edited(ROOT_README, "`pnpm check`, which runs", "the checks"),
         [ROOT_README + ": the `pnpm check` sentence: list not found"]),
        ("prose after a trailing comma in the hooks list", edited(HUSKY, " " + DASH + " in that order", ", which is the list CI runs"), []),
        ("prose after the last item of a root sentence with no `and`", edited(ROOT_README, " and build", ", build"), []),
        ("an unknown item in the middle of the hooks list",
         render(G, husky=["lint", "format:check", "oldgate", "check:docs", "test", "build"]),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: extra gate `oldgate`"]),
        ("a stale gate with a colon at the end of the hooks list", render(G, husky=G + ["old:gate"]),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: extra gate `old:gate`"]),
        ("a stale gate after `and` in the root sentence", render(G, sentence=G + ["stale"]),
         [ROOT_README + ": the `pnpm check` sentence: extra gate `stale`"]),
        ("the CI `jobs:` anchor removed", edited(CI, "jobs:", "stages:"),
         [CI + ": the `- run: pnpm <gate>` steps: list not found (looked for `jobs:`"]),
        ("a blank line inside the chain", edited(WORKFLOWS, "\n   " + ARROW + " check:docs", "\n\n   " + ARROW + " check:docs"), []),
        ("a missing list names its anchor", edited(HUSKY, "pnpm check: ", "the gates: "),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: list not found (looked for `pnpm check: ` in the hooks figure)"]),
        ("M6: `check` as prose after the last comma, hooks list",
         edited(HUSKY, " " + DASH + " in that order", ", check with no manual setup"), []),
        ("M6: `check` as prose after the last comma, root sentence", root_edit(" and build", ", build", ",\nwith no manual", ",\ncheck with no manual"), []),
        ("a stale last item before a dash, hooks list",
         edited(HUSKY, " " + DASH + " in that order", ", stale " + DASH + " in that order"),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: extra gate `stale`"]),
        ("a stale last item before a full stop, root sentence without `and`",
         root_edit(" and build", ", build", ",\nwith no manual setup.", ", stale.\nWith no manual setup."),
         [ROOT_README + ": the `pnpm check` sentence: extra gate `stale`"]),
        ("a repeated gate in the middle names it",
         render(G, husky=["lint", "format:check", "format:check", "check:docs", "test", "build"]),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: gate `format:check` appears twice"]),
        ("M8: colon last item, hooks dash dropped", edited(HUSKY, " " + DASH + " in that order", " in that order", G2), []),
        ("M8: colon last item, dash moved to the next line",
         edited(HUSKY, " " + DASH + " in that order", "\n      " + DASH + " in that order", G2), []),
        ("M8: colon last item, root sentence without `and`",
         edited(ROOT_README, " and check:examples,\nwith", ", check:examples\nwith", G2), []),
        ("a colon-less correct last item with no terminator gets the hint",
         edited(HUSKY, " " + DASH + " in that order", " in that order"),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: missing gate `build` (the last word `build` was read as prose: end the list with a dash, a full stop or a blank line)"]),
        ("a gate missing from a hooks list with a prose tail gets no hint",
         replaced(render(G, husky=["lint", "check:docs", "test", "build"]), HUSKY,
                  " " + DASH + " in that order", ", which is the list CI runs"),
         [HUSKY + ": the `pnpm check:` list in the hooks figure: missing gate `format:check`"], ["read as prose"]),
        ("a gate missing from a root sentence with a prose tail gets no hint",
         replaced(render(G, sentence=["lint", "check:docs", "test", "build"]), ROOT_README, " and build", ", build"),
         [ROOT_README + ": the `pnpm check` sentence: missing gate `format:check`"], ["read as prose"]),
        ("a stale colon-less last item followed by words stays unseen (documented limit)",
         edited(HUSKY, " " + DASH + " in that order", ", stale in that order"), []),
    ]
    # the last item is a list item when end of text, a blank line or punctuation follows it
    for end in [" " + DASH + " x", " \u2013 x", " - x", ". x", "; x", ": x", ") x", " (x", "\n", "\n\nmore"]:
        cases.append((f"a final item followed by {end.strip()[:3]!r} is read as an item",
                      edited(HUSKY, " " + DASH + " in that order", ", stale" + end, G), 
                      [HUSKY + ": the `pnpm check:` list in the hooks figure: extra gate `stale`"]))
    return cases


def run_probes():
    bad = []
    # A case may carry a fourth item: fragments that must appear in no problem line.
    for name, files, expected, *absent in _probe_cases():
        got = problems(files)
        ok = len(got) == len(expected) and all(g.startswith(e) for g, e in zip(got, expected))
        ok = ok and not any(fragment in g for fragment in (absent[0] if absent else []) for g in got)
        if not ok:
            bad.append(name)
    for name in bad:
        print(f"probe misread: {name}")
    return not bad


def main():
    if not run_probes():
        print("gates: FAILED (the rule no longer reads its own examples)")
        return 1
    root = _repo_root()
    files = {}
    for path in FILES:
        target = root / path
        if target.is_file():
            files[path] = target.read_text(encoding="utf-8")
    found = problems(files)
    for line in found:
        print(line)
    if found:
        print(f"gates: {len(found)} problem(s) in the written-out lists of the gates. FAILED")
        return 1
    gates, _ = source_gates(files[PACKAGE])
    print(f"gates: every list of the {len(gates)} gates matches scripts.check. OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
