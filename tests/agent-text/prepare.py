"""Prepare independent clean Git repositories for the cj text ablation."""
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[2]
PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args])


def instruction_file(path):
    return (
        path == Path(".claude/CLAUDE.md")
        or path.parts[:2] == (".claude", "rules")
        or path.parts[:2] == (".github", "instructions")
        or path == Path(".github/copilot-instructions.md")
    )


def domain_reference(path):
    return (
        path.parts[0] in {"docs", "packages", "scripts", "ontology"}
        and path.suffix == ".md"
    )


def prepare_run(repo, snapshot, condition):
    repo.mkdir()
    with tarfile.open(fileobj=io.BytesIO(snapshot)) as archive:
        archive.extractall(repo, filter="data")

    if condition != "A":
        for file in repo.rglob("*.md"):
            relative = file.relative_to(repo)
            if instruction_file(relative):
                file.unlink()
            elif condition == "C" and domain_reference(relative):
                # Keep link targets and V&V's required paths without any prose.
                file.write_bytes(b"")

        root = repo / "AGENTS.md"
        if condition == "B":
            original = root.read_text().split("\n\n")
            root.write_text("\n\n".join([original[0], *original[2:]]))
        else:
            root.write_text("Run `pnpm vv` before handoff.\n")
    else:
        skill = ROOT / "node_modules/ultracite/skills/ultracite"
        if not skill.is_dir():
            raise RuntimeError("Install the pinned Ultracite dependency before preparing condition A")
        # Use the same published skill text at Codex's discovery path.
        shutil.copytree(skill, repo / ".agents/skills/ultracite")

    git(repo, "init", "-q", "-b", "work")
    git(repo, "add", ".")
    if condition == "A" and (repo / ".agents/skills").exists():
        git(repo, "add", "-f", ".agents/skills")
    git(
        repo, "-c", "user.name=Eval", "-c", "user.email=eval@example.invalid",
        "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Starting tree"
    )

    # Copy the frozen installed dependencies, keeping relative pnpm links local.
    if sys.platform == "darwin":
        subprocess.run(
            ["cp", "-cR", str(ROOT / "node_modules"), str(repo / "node_modules")],
            check=True,
        )
    else:
        shutil.copytree(ROOT / "node_modules", repo / "node_modules", symlinks=True)
    if git(repo, "status", "--porcelain"):
        raise RuntimeError(f"unclean starting tree at {repo}")


def main():
    destination = Path(sys.argv[1]).resolve()
    destination.mkdir(mode=0o700)
    ref = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    snapshot = git(ROOT, "archive", ref)
    conditions = list(PROTOCOL["conditions"]) * PROTOCOL["replicatesPerCondition"]
    secrets.SystemRandom().shuffle(conditions)
    manifest = {}
    for condition in conditions:
        run_id = secrets.token_hex(6)
        prepare_run(destination / run_id, snapshot, condition)
        manifest[run_id] = condition
    descriptor = os.open(destination / "assignments.json", os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        json.dump(manifest, stream, indent=2)


if __name__ == "__main__":
    main()
