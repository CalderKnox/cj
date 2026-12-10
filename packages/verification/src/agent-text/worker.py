"""Start fresh non-interactive workers and retain raw event transcripts.

usage: worker.py <run-directory> [run-id ...]

The condition stays hidden from the worker: it receives only its task prompt.
"""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys

PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())
WORKERS = 9


def run_worker(repo, task, transcripts):
    command = [
        "codex", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules",
        "--disable", "hooks", "--enable", "skip_host_skill_discovery",
        "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"',
        "-c", 'shell_environment_policy.set={npm_config_verify_deps_before_run="ignore"}',
        "--model", PROTOCOL["workerModel"], "--sandbox", "workspace-write",
        "--color", "never", "--json", "-C", str(repo), task,
    ]
    with (transcripts / f"{repo.name}.jsonl").open("xb") as events, (
        transcripts / f"{repo.name}.stderr"
    ).open("xb") as stderr:
        try:
            result = subprocess.run(
                command, stdin=subprocess.DEVNULL, stdout=events, stderr=stderr,
                timeout=900,
            )
            return result.returncode
        except subprocess.TimeoutExpired:
            return "timeout"


def main():
    work = Path(sys.argv[1]).resolve()
    runs = work / "runs" if (work / "runs").is_dir() else work
    assignments = json.loads((work / "assignments.json").read_text())["runs"]
    transcripts = work / "transcripts"
    transcripts.mkdir(exist_ok=True)
    run_ids = sys.argv[2:] or sorted(
        path.name for path in runs.iterdir() if path.is_dir()
    )
    pending = [run_id for run_id in run_ids if not (transcripts / f"{run_id}.jsonl").exists()]
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        results = dict(zip(pending, pool.map(
            lambda run_id: run_worker(
                runs / run_id,
                PROTOCOL["tasks"][assignments[run_id]["task"]]["prompt"],
                transcripts,
            ),
            pending,
        )))
    (transcripts / "worker-status.json").write_text(
        json.dumps({run_id: results.get(run_id, "already-run") for run_id in run_ids}, indent=2)
    )
    print(json.dumps({run_id: results.get(run_id, "already-run") for run_id in run_ids}, indent=2))


if __name__ == "__main__":
    main()
