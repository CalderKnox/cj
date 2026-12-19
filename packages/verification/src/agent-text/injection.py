"""Record which repository text sits in the worker's prompt before any tool call.

usage: injection.py <run-directory>

Renders the model-visible prompt input for one run of each condition and
checks it against the text inventory: the root instructions are injected by
the worker runtime, and no document may be present until a worker reads it.
"""

import csv
import json
from pathlib import Path
import subprocess
import sys

import safety

ROOT = Path(__file__).resolve().parents[4]


def prompt(repo):
    result = safety.run_command(
        ["codex", "debug", "prompt-input", "probe"],
        cwd=repo,
        timeout=180,
        max_output_bytes=4 * 1024 * 1024,
        memory_limit_bytes=2 * 1024 * 1024 * 1024,
        env=safety.minimal_env(),
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip()[-500:])
    return json.loads(result.stdout)


def text_of(item):
    content = item.get("content") if isinstance(item, dict) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            part.get("text", "") if isinstance(part, dict) else str(part)
            for part in content
        )
    return json.dumps(item, ensure_ascii=False)


def fingerprint(relative):
    """A line that identifies a document without being a heading or a link."""
    lines = [
        line.strip() for line in (ROOT / relative).read_text().split("\n")
    ]
    candidates = [
        line for line in lines
        if len(line) >= 24 and not line.startswith(("#", "|", "```", "<", "-", ">"))
    ]
    return candidates[0] if candidates else None


def main():
    work = Path(sys.argv[1]).resolve()
    runs = work / "runs" if (work / "runs").is_dir() else work
    assignments = json.loads((work / "assignments.json").read_text())["runs"]
    with (work / "inventory.tsv").open() as stream:
        inventory = list(csv.DictReader(stream, delimiter="\t"))

    sample = {}
    for run_id, cell in assignments.items():
        sample.setdefault(cell["condition"], run_id)

    report = {}
    for condition, run_id in sorted(sample.items()):
        items = prompt(runs / run_id)
        whole = "\n".join(text_of(item) for item in items)
        root = (runs / run_id / "AGENTS.md").read_text().strip()
        present = [
            row["path"] for row in inventory
            if row["path"] != "AGENTS.md" and condition in row["conditions"].split(",")
            and (ROOT / row["path"]).exists()
            and (mark := fingerprint(row["path"])) and mark in whole
        ]
        report[condition] = {
            "sampleRun": run_id,
            "rootInstructionsInPrompt": root in whole,
            "rootInstructionChars": len(root),
            "promptItems": len(items),
            "promptChars": len(whole),
            "documentsInPrompt": present,
        }
    (work / "prompt-check.json").write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
