"""Prepare independent clean Git repositories for the cj text ablation.

usage: prepare.py <destination> [<tree-ish>]

Every run is a fresh repository whose single starting commit differs from the
other runs only in the text under test. The assignment manifest records the
blind condition and task of each run with owner-only permissions.
"""

import fnmatch
import io
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tarfile

import safety

ROOT = Path(__file__).resolve().parents[4]
PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())
SNAPSHOT_OUTPUT_LIMIT = 256 * 1024 * 1024
COMMAND_MEMORY_LIMIT = 4 * 1024 * 1024 * 1024


def git(repo, *args):
    result = safety.run_command(
        ["git", "-C", str(repo), *args],
        cwd=repo,
        timeout=120,
        max_output_bytes=SNAPSHOT_OUTPUT_LIMIT,
        memory_limit_bytes=COMMAND_MEMORY_LIMIT,
        env=safety.minimal_env(),
        binary=True,
    )
    if result.returncode:
        raise subprocess.CalledProcessError(
            result.returncode,
            ["git", "-C", str(repo), *args],
            output=result.stdout,
            stderr=result.stderr,
        )
    return result.stdout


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
    root = repo / "AGENTS.md"
    if root.is_symlink():
        raise ValueError("AGENTS.md must not be a symlink")
    if condition == "A":
        return {}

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
                target = repo / relative
                if target.is_symlink():
                    raise ValueError(f"refusing symlink text file: {relative}")
                resolved = target.resolve()
                if Path(repo).resolve() not in resolved.parents:
                    raise ValueError(f"text file escapes run root: {relative}")
                # Keep link targets and documentation-lane paths without prose.
                target.write_bytes(b"")
                changed[relative] = ""
    return changed


HARNESS = Path("packages/verification/src/agent-text")


def remove_harness(repo):
    """Keep only the audit module an existing test loads; hide probes and protocol."""
    repo = Path(repo).resolve()
    harness = repo / HARNESS
    if harness.is_symlink():
        raise ValueError("harness directory must not be a symlink")
    resolved = harness.resolve()
    if repo not in resolved.parents:
        raise ValueError("harness directory escapes run root")
    if not resolved.is_dir():
        raise ValueError("harness directory is missing")
    for file in resolved.iterdir():
        if file.name == "audit.py":
            continue
        if file.is_symlink():
            file.unlink()
            continue
        if file.is_dir():
            safety.remove_run_subtree(repo, file)
            continue
        file.unlink()


def prepare_run(repo, snapshot, condition):
    repo = Path(repo)
    if repo.is_symlink():
        raise ValueError(f"run directory must not be a symlink: {repo}")
    safety.canonical_run_id(repo.name)
    repo.mkdir()
    repo = repo.resolve()
    with tarfile.open(fileobj=io.BytesIO(snapshot)) as archive:
        archive.extractall(repo, filter="data")

    remove_harness(repo)
    text = apply_condition(repo, condition)
    safety.write_text_inside(repo, ".npmrc", NPMRC)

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
    repo = Path(repo)
    if repo.is_symlink():
        raise ValueError(f"repository must not be a symlink: {repo}")
    repo = repo.resolve()
    if not repo.is_dir():
        raise ValueError(f"repository is not a directory: {repo}")
    if sys.platform == "darwin":
        result = safety.run_command(
            ["cp", "-cR", str(ROOT / "node_modules"), str(repo / "node_modules")],
            cwd=repo,
            timeout=120,
            max_output_bytes=4096,
            memory_limit_bytes=COMMAND_MEMORY_LIMIT,
            env=safety.minimal_env(),
        )
        if result.returncode:
            raise RuntimeError(f"failed to clone dependencies: {result.stderr[-500:]}")
    else:
        shutil.copytree(
            ROOT / "node_modules", repo / "node_modules", symlinks=True
        )
    # pnpm records the workspace projects by absolute path; a copy at another
    # path looks like a different workspace and makes every command reinstall.
    state = repo / "node_modules" / ".pnpm-workspace-state-v1.json"
    if state.exists() and not state.is_symlink():
        state.write_text(state.read_text().replace(str(ROOT), str(repo)))
    # Inside the worker sandbox the user's store is read-only, so the package
    # manager would relocate the store and recreate node_modules. Point the
    # copy at the writable store it would pick anyway and keep both records
    # of the store in agreement.
    modules = repo / "node_modules" / ".modules.yaml"
    original = original_store()
    if modules.exists() and not modules.is_symlink() and original:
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
    argv = list(command)
    if sys.platform == "darwin" and original_store():
        profile += f'(deny file-write* (subpath "{original_store()}"))'
        argv = ["/usr/bin/sandbox-exec", "-p", profile, *argv]
    return safety.run_command(
        argv,
        cwd=cwd,
        timeout=900,
        max_output_bytes=64 * 1024 * 1024,
        memory_limit_bytes=COMMAND_MEMORY_LIMIT,
        env=safety.minimal_env(),
    )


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


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if not args:
        raise ValueError("usage: prepare.py <destination> [<tree-ish>]")
    destination = Path(args[0])
    if destination.is_symlink():
        raise ValueError("destination must not be a symlink")
    ref = args[1] if len(args) > 1 else "HEAD"
    snapshot = git(ROOT, "archive", "--format=tar", ref)
    destination.mkdir(mode=0o700)
    destination = destination.resolve()
    runs = safety.canonical_child_dir(destination, "runs", create=True)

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
            verify_starting_tree(
                safety.canonical_run_dir(runs, run_id)
            )

    safety.write_text_inside(
        destination,
        "assignments.json",
        json.dumps(manifest, indent=2),
        exclusive=True,
    )
    write_inventory(destination, runs, manifest["runs"])
    print(f"prepared {len(cells)} runs in {runs}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
