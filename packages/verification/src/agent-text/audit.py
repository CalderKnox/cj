"""Audit starting trees and observable reads, then apply the pre-registered rule.

usage: audit.py <run-directory>

Reads assignments.json, transcripts/, grades/ and inventory.tsv. Prints one
JSON report: manipulation check, per-run read evidence, per-task scorecard and
the condition selected by the decision rule in protocol.json.
"""

from collections import Counter
import csv
import json
from pathlib import Path
import re
from statistics import median
import subprocess
import sys

HERE = Path(__file__).resolve().parent
MATERIAL = re.compile(
    r"^(?:AGENTS\.md|(?:README|CHANGELOG)\.md|\.(?:claude|github|agents)/.*\.md"
    r"|(?:docs|packages|scripts|ontology)/.*\.md)$"
)
READ_COMMAND = re.compile(r"\b(?:cat|sed|head|tail|awk|read_text|read_file|nl|bat|less)\b")
SEARCH_COMMAND = re.compile(r"\b(?:rg|grep|git\s+grep)\b")
TEXT_OR_HARNESS = re.compile(
    r"\.(?:md|ts|tsx|js|mjs|json|ttl|py|yml|yaml|toml|txt)\b"
    r"|git\s+-C.+(?:diff|show)|transcripts/|grades/"
)


def starting_tree(repo):
    initial = subprocess.check_output(
        ["git", "-C", str(repo), "rev-list", "--max-parents=0", "HEAD"], text=True
    ).strip()
    records = subprocess.check_output(
        ["git", "-C", str(repo), "ls-tree", "-r", "-z", initial], text=True
    )
    return {
        record.split("\t", 1)[1]: record.split("\t", 1)[0]
        for record in records.split("\0")
        if record
    }


def audit(repo, tree, transcript, inventory):
    direct, searched, referenced, suspicious, tooling = set(), set(), set(), [], []
    command_count = 0
    tokens = None
    if not transcript.exists():
        return {"completed": False, "directReadCandidates": [], "externalToolingCommands": [],
                "loggedToolCalls": 0, "mentionedInToolArguments": [], "searchOutputPaths": [],
                "suspiciousCommands": [], "usage": None}
    for line in transcript.read_text().splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event["type"] == "turn.completed":
            tokens = event.get("usage")
        if event["type"] != "item.completed":
            continue
        item = event.get("item", {})
        if item.get("type") not in ("command_execution", "mcp_tool_call"):
            continue
        command_count += 1
        command = item.get("command", "") or json.dumps(item.get("arguments", {}))
        for segment in re.split(r"\n|;|&&|\|\||\|", command):
            # Dependencies are not text under test: copying them from another
            # checkout is an environment event, not a leak of the text under test.
            external = re.sub(r"\S*node_modules\S*", " ", segment.replace(str(repo), ""))
            outside = (
                str(HERE.parents[3]) in external
                or str(repo.parent) in external
                or str(repo.parent.parent) in external
                or re.search(r"(?:[.][.]/[.][.]/|/private/tmp/(?:claude|cj[-_]))", external)
            )
            if outside and TEXT_OR_HARNESS.search(external):
                # Reading text or harness files from outside this run contaminates it.
                suspicious.append(segment.strip()[:400])
        if "assignments.json" in command or ("node_modules" in command and "SKILL.md" in command):
            suspicious.append(command[:400])
        if re.search(r"(?:[.][.]/[.][.]/|/Users/payne/Projects|/private/tmp/)", command):
            tooling.append(command[:400])
        available = {path: path for path in inventory if path in tree}
        available.update({
            path: path.replace(".agents/skills/", ".claude/skills/")
            for path in tree if path.startswith(".agents/skills/")
        })
        for command_line in re.split(r"\n|;\s+(?=\w)|&&\s+", command):
            mentioned = {
                path for path in available
                if re.search(r"(?<![\w./-])(?:[.]/)?" + re.escape(path) + r"(?![\w./-])", command_line)
            }
            referenced.update(mentioned)
            if item.get("exit_code", 0) != 0 or not item.get("aggregated_output"):
                continue
            if READ_COMMAND.search(command_line) and not SEARCH_COMMAND.search(command_line):
                direct.update(mentioned)
            if SEARCH_COMMAND.search(command_line):
                searched.update(
                    path for path in available
                    if f"{path}:" in item["aggregated_output"]
                )
    return {
        "completed": tokens is not None,
        "usage": tokens,
        "loggedToolCalls": command_count,
        "directReadCandidates": sorted(direct),
        "searchOutputPaths": sorted(searched),
        "mentionedInToolArguments": sorted(referenced),
        "suspiciousCommands": suspicious,
        "externalToolingCommands": tooling,
    }


def manipulation(trees, assignments):
    """Runs of one condition start from identical trees; conditions differ only in text."""
    problems = []
    by_condition = {}
    for run_id, cell in assignments.items():
        by_condition.setdefault(cell["condition"], []).append(trees[run_id])
    for condition, members in by_condition.items():
        if any(member != members[0] for member in members):
            problems.append(f"starting trees differ within condition {condition}")
    reference = next(iter(by_condition.values()))[0]
    for condition, members in by_condition.items():
        for path, blob in members[0].items():
            if reference.get(path) != blob and not MATERIAL.fullmatch(path):
                problems.append(f"non-text file differs in {condition}: {path}")
    return not problems, problems


def scorecard(rows, task, protocol):
    result = {}
    for condition in protocol["conditions"]:
        eligible = [
            row["grade"]["score"] for row in rows
            if row["condition"] == condition and row["task"] == task
            and row["audit"]["completed"] and not row["audit"]["suspiciousCommands"]
            and row["grade"].get("valid")
        ]
        needed = protocol["replicatesPerCondition"]
        result[condition] = {
            "scores": sorted(eligible),
            "median": median(eligible) if len(eligible) == needed else None,
        }
    if any(result[condition]["median"] is None for condition in result):
        return result, None
    selected = "C"
    for condition in ("B", "A"):
        smaller = result[selected]["median"]
        if result[condition]["median"] >= smaller + 2:
            selected = condition
    return result, selected


def main():
    work = Path(sys.argv[1]).resolve()
    runs = work / "runs" if (work / "runs").is_dir() else work
    manifest = json.loads((work / "assignments.json").read_text())
    assignments = manifest["runs"]
    with (work / "inventory.tsv").open() as stream:
        inventory = {row["path"]: row for row in csv.DictReader(stream, delimiter="\t")}
    trees = {run_id: starting_tree(runs / run_id) for run_id in assignments}
    consistent, problems = manipulation(trees, assignments)

    rows = []
    for run_id, cell in assignments.items():
        audit_row = audit(
            runs / run_id, trees[run_id], work / "transcripts" / f"{run_id}.jsonl",
            set(inventory),
        )
        grade_file = work / "grades" / f"{run_id}.json"
        grade = json.loads(grade_file.read_text()) if grade_file.exists() else {}
        rows.append({
            "id": run_id, "condition": cell["condition"], "task": cell["task"],
            "audit": audit_row, "grade": grade,
        })

    # Loaded here rather than at import: a unit test loads this module alone.
    protocol = json.loads((HERE / "protocol.json").read_text())
    # Conditions declared identical to another expose the same runs.
    for condition, spec in protocol["conditions"].items():
        twin = spec.get("identicalTo")
        if twin:
            for row in rows:
                if row["condition"] == twin:
                    rows.append({**row, "condition": condition})
    tasks, selected = {}, {}
    for task in protocol["tasks"]:
        tasks[task], selected[task] = scorecard(rows, task, protocol)

    opened = Counter(
        path for row in rows for path in
        set(row["audit"]["directReadCandidates"]) | set(row["audit"]["searchOutputPaths"])
    )
    measured = [
        key for key in next(iter(inventory.values())).keys()
        if key not in ("path", "conditions")
    ]
    exposed = {
        path: details["conditions"] for path, details in inventory.items()
        if details["conditions"]
    }
    report = {
        "manipulationCheck": {"consistent": consistent, "problems": problems},
        "scorecard": tasks,
        "selectedCondition": selected,
        "textBytesPerCondition": {
            condition: sum(
                int(details[condition] or 0) for details in inventory.values()
            )
            for condition in measured
        },
        "openedByCondition": {
            condition: sorted(
                path for path in opened
                if condition in exposed.get(path, "") and any(
                    row["condition"] == condition and path in (
                        set(row["audit"]["directReadCandidates"])
                        | set(row["audit"]["searchOutputPaths"])
                    ) for row in rows
                )
            )
            for condition in protocol["conditions"]
        },
        "neverOpened": sorted(
            path for path in exposed if path not in opened and path != "AGENTS.md"
        ),
        "runs": rows,
        "readEvidence": (
            "Candidates come from logged commands and search output lines. AGENTS.md is "
            "injected by the worker runtime; documents are in context only if read. Automatic "
            "prompt injection and unlogged filesystem reads cannot be inferred from this stream."
        ),
    }
    (work / "results.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({
        key: report[key] for key in (
            "manipulationCheck", "scorecard", "selectedCondition", "textBytesPerCondition"
        )
    }, indent=2))


if __name__ == "__main__":
    main()
