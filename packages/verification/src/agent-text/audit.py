"""Audit starting trees and observable reads in the Codex JSON event stream."""
from collections import Counter
import csv
import json
from pathlib import Path
import re
from statistics import median
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
MATERIAL = re.compile(r"^(?:AGENTS\.md|(?:README|CHANGELOG)\.md|\.(?:claude|github|agents)/.*\.md|(?:docs|packages|scripts|ontology)/.*\.md)$")
READ_COMMAND = re.compile(r"\b(?:cat|sed|head|tail|awk|read_text|read_file|nl|bat|less)\b")
SEARCH_COMMAND = re.compile(r"\b(?:rg|grep|git\s+grep)\b")


def starting_tree(repo):
    initial = subprocess.check_output(
        ["git", "-C", str(repo), "rev-list", "--max-parents=0", "HEAD"], text=True
    ).strip()
    records = subprocess.check_output(
        ["git", "-C", str(repo), "ls-tree", "-r", "-z", initial], text=True
    )
    return dict(record.split("\t", 1)[::-1] for record in records.split("\0") if record)


def audit(repo, tree, transcript, inventory):
    direct = set()
    searched = set()
    referenced = set()
    suspicious = []
    tooling = []
    command_count = 0
    tokens = None
    for line in transcript.read_text().splitlines():
        event = json.loads(line)
        if event["type"] == "turn.completed":
            tokens = event.get("usage")
        if event["type"] != "item.completed":
            continue
        item = event.get("item", {})
        if item.get("type") not in ("command_execution", "mcp_tool_call"):
            continue
        command_count += 1
        command = item.get("command", "") or json.dumps(item.get("arguments", {}))
        external_command = command.replace(str(repo), "")
        other_checkout = (
            str(ROOT) in external_command
            or str(repo.parent) in external_command
            or re.search(r"(?:[.][.]/[.][.]/|/private/tmp/(?:claude|cj[-_]))", external_command)
        )
        if "assignments.json" in command or ("node_modules" in command and "SKILL.md" in command):
            suspicious.append(command)
        elif other_checkout:
            tooling.append(command)
            if re.search(r"(?:[.]md\b|/src/|git\s+-C.+(?:diff|show)|transcripts/|grades/)", external_command):
                suspicious.append(command)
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
            referenced.update(available[path] for path in mentioned)
            if item.get("exit_code", 0) != 0 or not item.get("aggregated_output"):
                continue
            if READ_COMMAND.search(command_line) and not SEARCH_COMMAND.search(command_line):
                direct.update(available[path] for path in mentioned)
            if SEARCH_COMMAND.search(command_line):
                searched.update(
                    available[path] for path in available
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


def main():
    runs = Path(sys.argv[1]).resolve()
    mapping = json.loads((runs / "assignments.json").read_text())
    with (HERE / "inventory.tsv").open() as stream:
        inventory = {row["path"] for row in csv.DictReader(stream, delimiter="\t")}
    trees = {run: starting_tree(runs / run) for run in mapping}
    common_code = [
        {file: blob for file, blob in tree.items() if not MATERIAL.fullmatch(file)}
        for tree in trees.values()
    ]
    if not all(tree == common_code[0] for tree in common_code):
        raise RuntimeError("at least one starting tree differs in non-text material")
    rows = []
    for run, condition in mapping.items():
        transcript = runs.parent / "transcripts" / f"{run}.jsonl"
        audit_row = audit(runs / run, trees[run], transcript, inventory)
        grade_file = runs.parent / "grades" / f"{run}.json"
        grade = json.loads(grade_file.read_text()) if grade_file.exists() else {}
        rows.append({"id": run, "condition": condition, "audit": audit_row, "grade": grade})
    results = {}
    for condition in "ABC":
        eligible = [
            row["grade"]["score"] for row in rows if row["condition"] == condition
            and row["audit"]["completed"] and not row["audit"]["suspiciousCommands"]
            and row["grade"].get("valid")
        ]
        results[condition] = {"scores": eligible, "median": median(eligible) if len(eligible) == 3 else None}
    selected = None
    if all(results[condition]["median"] is not None for condition in "ABC"):
        selected = "C"
        for condition in "BA":
            if results[condition]["median"] >= results[selected]["median"] + 2:
                selected = condition
    seen = Counter(path for row in rows for path in (
        set(row["audit"]["directReadCandidates"]) | set(row["audit"]["searchOutputPaths"])
    ))
    print(json.dumps({
        "nonTextTreesIdentical": True,
        "runs": rows,
        "scorecard": results,
        "selectedCondition": selected,
        "noObservedRead": sorted(inventory - seen.keys()),
        "readEvidence": "Candidates from logged commands and search lines. Automatic prompt injection and unlogged filesystem reads cannot be inferred from this stream."
    }, indent=2))


if __name__ == "__main__":
    main()
