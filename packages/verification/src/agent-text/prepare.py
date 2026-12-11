"""Prepare independent clean Git repositories for the cj text ablation.

usage: prepare.py <destination> [<tree-ish>]

Every run is a fresh repository whose single starting commit differs from the
other runs only in the text under test. The assignment manifest records the
blind condition and task of each run with owner-only permissions.
"""

import fnmatch
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[4]
PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args])


def markdown(repo):
    return sorted(
        str(file.relative_to(repo))
        for file in repo.rglob("*.md")
        if "node_modules" not in file.parts
    )


def is_shared(relative):
    return any(
        fnmatch.fnmatchcase(relative, pattern)
        for pattern in PROTOCOL["sharedDocs"]
    )


def apply_condition(repo, condition):
    """Rewrite only the text under test and return the resulting text files."""
    if condition == "A":
        return {}

    root = repo / "AGENTS.md"
    paragraphs = root.read_text().rstrip("\n").split("\n\n")
    spec = PROTOCOL["conditions"][condition]

    if condition == "C":
        root.write_text(spec["rootText"])
    else:
        if max(spec["keepParagraphs"]) >= len(paragraphs):
            raise RuntimeError(f"AGENTS.md has {len(paragraphs)} paragraphs")
        root.write_text(
            "\n\n".join(paragraphs[index] for index in spec["keepParagraphs"])
            + "\n"
        )

    changed = {"AGENTS.md": root.read_text()}

    if condition == "C":
        for relative in markdown(repo):
            if relative != "AGENTS.md" and not is_shared(relative):
                # Keep link targets and documentation-lane paths without prose.
                (repo / relative).write_bytes(b"")
                changed[relative] = ""
    return changed


HARNESS = Path("packages/verification/src/agent-text")


def remove_harness(repo):
    """Keep only the audit module an existing test loads; hide probes and protocol."""
    for file in (repo / HARNESS).iterdir():
        if file.name != "audit.py":
            file.unlink()


def prepare_run(repo, snapshot, condition):
    repo.mkdir()
    with tarfile.open(fileobj=io.BytesIO(snapshot)) as archive:
        archive.extractall(repo, filter="data")

    remove_harness(repo)
    text = apply_condition(repo, condition)
    (repo / ".npmrc").write_text(NPMRC)

    git(repo, "init", "-q", "-b", "work")
    git(repo, "add", ".")
    git(
        repo, "-c", "user.name=Eval", "-c", "user.email=eval@example.invalid",
        "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Starting tree"
    )
    starting = git(repo, "rev-list", "--max-parents=0", "HEAD").decode().strip()

    clone_dependencies(repo)
    if git(repo, "status", "--porcelain"):
        raise RuntimeError(f"unclean starting tree at {repo}")
    return starting, text


def clone_dependencies(repo):
    """Clone the frozen installed dependencies, keeping relative pnpm links local."""
    if sys.platform == "darwin":
        subprocess.run(
            ["cp", "-cR", str(ROOT / "node_modules"), str(repo / "node_modules")],
            check=True,
        )
    else:
        shutil.copytree(
            ROOT / "node_modules", repo / "node_modules", symlinks=True
        )
    # pnpm records the workspace projects by absolute path; a copy at another
    # path looks like a different workspace and makes every command reinstall.
    state = repo / "node_modules" / ".pnpm-workspace-state-v1.json"
    if state.exists():
        state.write_text(state.read_text().replace(str(ROOT), str(repo)))
    # Inside the worker sandbox the user's store is read-only, so the package
    # manager would relocate the store and recreate node_modules. Point the
    # copy at the writable store it would pick anyway and keep both records
    # of the store in agreement.
    modules = repo / "node_modules" / ".modules.yaml"
    original = original_store()
    if modules.exists() and original:
        modules.write_text(
            modules.read_text().replace(
                f'storeDir: "{original}"', f'storeDir: "{RUN_STORE}"'
            )
        )


RUN_STORE = "/private/tmp/.pnpm-store/v11"
NPMRC = f"verify-deps-before-run=ignore\nstore-dir={RUN_STORE}\n"


def original_store():
    for line in (ROOT / "node_modules" / ".modules.yaml").read_text().split("\n"):
        if line.startswith("storeDir:"):
            return line.split(":", 1)[1].strip().strip('"')
    return None


def restricted(command, cwd):
    """Run like the worker sandbox does: the user's package store is read-only."""
    profile = "(version 1)(allow default)"
    if sys.platform == "darwin" and original_store():
        profile += f'(deny file-write* (subpath "{original_store()}"))'
        return subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", profile, *command],
            cwd=cwd, capture_output=True, text=True, timeout=900,
        )
    return subprocess.run(command, cwd=cwd, capture_output=True, text=True, timeout=900)


QUICK_TESTS = [
    "packages/verification/src/agent-text-audit.test.ts",
    "packages/verification/src/docs-sync.test.ts",
    "packages/verification/src/ontology-facts.test.ts",
    "packages/verification/src/source-layout.test.ts",
]


def verify_starting_tree(repo):
    """Refuse to hand out a starting tree that is not green before any change."""
    result = restricted(["pnpm", "vitest", "run", *QUICK_TESTS], repo)
    if result.returncode:
        raise RuntimeError(
            f"starting tree is not green at {repo}:\n{result.stdout[-2500:]}{result.stderr[-500:]}"
        )


def write_inventory(destination, runs, manifest):
    """Byte size of every text file per condition, taken from one run each."""
    sample = {}
    for run_id, cell in manifest.items():
        sample.setdefault(cell["condition"], run_id)
    files = sorted(
        {path for run_id in sample.values() for path in markdown(runs / run_id)}
    )
    with (destination / "inventory.tsv").open("w") as stream:
        stream.write("path\tconditions\t" + "\t".join(sample) + "\n")
        for relative in files:
            sizes = [
                (runs / run_id / relative).stat().st_size
                for run_id in sample.values()
            ]
            present = ",".join(
                condition
                for condition, size in zip(sample, sizes)
                if size > 0
            )
            stream.write(
                f"{relative}\t{present}\t" + "\t".join(map(str, sizes)) + "\n"
            )


def main():
    destination = Path(sys.argv[1]).resolve()
    ref = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    snapshot = git(ROOT, "archive", "--format=tar", ref)
    destination.mkdir(mode=0o700)
    runs = destination / "runs"
    runs.mkdir()

    # A condition that exposes the same text as another is not run twice.
    active = [
        condition for condition, spec in PROTOCOL["conditions"].items()
        if "identicalTo" not in spec
    ]
    cells = [
        (condition, task)
        for task in PROTOCOL["tasks"]
        for condition in active
        for _ in range(PROTOCOL["replicatesPerCondition"])
    ]
    secrets.SystemRandom().shuffle(cells)

    manifest = {"runs": {}, "startingCommits": {}, "startingText": {}}
    for condition, task in cells:
        run_id = secrets.token_hex(6)
        starting, text = prepare_run(runs / run_id, snapshot, condition)
        manifest["runs"][run_id] = {"condition": condition, "task": task}
        manifest["startingCommits"][run_id] = starting
        manifest["startingText"][run_id] = text

    checked = set()
    for run_id, cell in manifest["runs"].items():
        if cell["condition"] not in checked:
            checked.add(cell["condition"])
            verify_starting_tree(runs / run_id)

    descriptor = os.open(
        destination / "assignments.json", os.O_CREAT | os.O_WRONLY, 0o600
    )
    with os.fdopen(descriptor, "w") as stream:
        json.dump(manifest, stream, indent=2)
    write_inventory(destination, runs, manifest["runs"])
    print(f"prepared {len(cells)} runs in {runs}")


if __name__ == "__main__":
    main()
