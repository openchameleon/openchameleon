#!/usr/bin/env python3
"""Every gate in `scripts.check` (the root `package.json`) is run by CI, and the other way round.

`scripts.check` is read as `pnpm run <gate>` parts joined by `&&`, and `.github/workflows/ci.yml` as its
`run: pnpm <gate>` or `run: pnpm run <gate>` steps. A step with arguments or a comment after the gate is not counted.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CI = ".github/workflows/ci.yml"


def main():
    check = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]["check"]
    local, problems = set(), []
    for part in check.split("&&"):
        gate = re.fullmatch(r"\s*pnpm run ([\w:-]+)\s*", part)
        if gate:
            local.add(gate[1])
        else:
            problems.append(f"`scripts.check` has a part that is not `pnpm run <gate>`: {part.strip()}")
    workflow = (ROOT / CI).read_text(encoding="utf-8")
    in_ci = set(re.findall(r"^\s*(?:- )?run: pnpm (?:run )?(\w[\w:-]*)[ \t]*$", workflow, re.M))
    problems += [f"`{g}` is in `scripts.check` but CI does not run it: add `- run: pnpm {g}` to {CI}"
                 for g in sorted(local - in_ci)]
    problems += [f"`{g}` is run by CI but is not in `scripts.check`: add `pnpm run {g}` to package.json"
                 for g in sorted(in_ci - local)]
    for problem in problems:
        print(f"gates: {problem}")
    if problems:
        return 1
    print(f"gates: CI runs the same {len(local)} gates as scripts.check. OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
