"""Start fresh non-interactive workers and retain raw event transcripts."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys

PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())


def run_worker(repo, transcripts):
    command = [
        "codex", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules",
        "--disable", "hooks", "--enable", "skip_host_skill_discovery",
        "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"',
        "-c", 'shell_environment_policy.set={npm_config_verify_deps_before_run="ignore"}',
        "--model", PROTOCOL["workerModel"], "--sandbox", "workspace-write",
        "--color", "never", "--json", "-C", str(repo), PROTOCOL["task"],
    ]
    with (transcripts / f"{repo.name}.jsonl").open("xb") as events, (
        transcripts / f"{repo.name}.stderr"
    ).open("xb") as stderr:
        try:
            result = subprocess.run(
                command, stdin=subprocess.DEVNULL, stdout=events, stderr=stderr,
                timeout=720,
            )
            return result.returncode
        except subprocess.TimeoutExpired:
            return "timeout"


def main():
    work = Path(sys.argv[1]).resolve()
    transcripts = work.parent / "transcripts"
    transcripts.mkdir(exist_ok=True)
    run_ids = sys.argv[2:] or sorted(
        path.name for path in work.iterdir() if path.is_dir()
    )
    with ThreadPoolExecutor(max_workers=9) as pool:
        results = dict(zip(run_ids, pool.map(
            lambda run_id: run_worker(work / run_id, transcripts), run_ids
        )))
    (transcripts / "worker-status.json").write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
