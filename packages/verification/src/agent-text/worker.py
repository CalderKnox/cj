"""Start fresh non-interactive workers and retain raw event transcripts.

usage: worker.py <run-directory> [run-id ...]

The condition stays hidden from the worker: it receives only its task prompt.
All subprocesses run with an allowlisted environment, bounded output and
memory, and cleanup paths are confined to the run root.
"""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys

import safety

PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())
WORKERS = 9
WORKER_TIMEOUT = 900
MAX_OUTPUT_BYTES = 64 * 1024 * 1024
MEMORY_LIMIT_BYTES = 4 * 1024 * 1024 * 1024


def load_assignments(work):
    manifest = json.loads(
        safety.read_text_inside(work, "assignments.json")
    )
    if not isinstance(manifest, dict):
        raise ValueError("assignments.json must be a JSON object")
    runs = manifest.get("runs")
    if not isinstance(runs, dict) or not runs:
        raise ValueError("assignments.json must contain a non-empty runs map")
    validated = {}
    for run_id, cell in runs.items():
        safe_id = safety.canonical_run_id(run_id)
        if not isinstance(cell, dict):
            raise ValueError(f"invalid assignment for run {safe_id}")
        if cell.get("task") not in PROTOCOL["tasks"]:
            raise ValueError(f"unknown task for run {safe_id}")
        validated[safe_id] = cell
    return validated


def discover_runs(runs_root, work, assignments):
    names = []
    for path in sorted(runs_root.iterdir()):
        if not path.is_dir():
            continue
        if runs_root == work and path.name in safety.RESERVED_CHILD_NAMES:
            continue
        safe_id = safety.canonical_run_id(path.name)
        if safe_id not in assignments:
            raise ValueError(f"unassigned run directory: {safe_id}")
        safety.canonical_run_dir(runs_root, safe_id)
        names.append(safe_id)
    return names


def worker_command(repo, task):
    return [
        "codex", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules",
        "--disable", "hooks", "--enable", "skip_host_skill_discovery",
        "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"',
        "-c", 'shell_environment_policy.set={npm_config_verify_deps_before_run="ignore"}',
        "--model", PROTOCOL["workerModel"], "--sandbox", "workspace-write",
        "--color", "never", "--json", "-C", str(repo), task,
    ]


def run_worker(
    runs_root,
    run_id,
    task,
    transcripts,
    *,
    timeout=WORKER_TIMEOUT,
    max_output_bytes=MAX_OUTPUT_BYTES,
    memory_limit_bytes=MEMORY_LIMIT_BYTES,
):
    repo = safety.canonical_run_dir(runs_root, run_id)
    events_name = f"{run_id}.jsonl"
    stderr_name = f"{run_id}.stderr"
    events_path = safety.safe_child_path(transcripts, events_name)
    stderr_path = safety.safe_child_path(transcripts, stderr_name)
    # A leftover .stderr without its .jsonl is an incomplete prior attempt.
    # Remove only the direct child link/file itself (unlink never follows).
    if not events_path.exists() and stderr_path.exists():
        stderr_path.unlink()
    command = worker_command(repo, task)
    events = None
    stderr = None
    events_created = False
    stderr_created = False

    try:
        events_path, events = safety.open_exclusive_inside(
            transcripts, events_name
        )
        events_created = True
        stderr_path, stderr = safety.open_exclusive_inside(
            transcripts, stderr_name
        )
        stderr_created = True
        result = safety.run_command(
            command,
            cwd=repo,
            timeout=timeout,
            max_output_bytes=max_output_bytes,
            memory_limit_bytes=memory_limit_bytes,
            env=safety.minimal_env(),
            binary=True,
        )
        events.write(result.stdout)
        stderr.write(result.stderr)
        if result.timed_out:
            return "timeout"
        if result.memory_exceeded:
            return "memory-limit"
        if result.output_truncated:
            return "output-limit"
        return result.returncode
    except BaseException:
        for stream in (events, stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        for created, path in (
            (events_created, events_path),
            (stderr_created, stderr_path),
        ):
            if created:
                try:
                    path.unlink()
                except OSError:
                    pass
        raise
    finally:
        for stream in (events, stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


def run_worker_safely(
    runs_root,
    run_id,
    task,
    transcripts,
    *,
    timeout=WORKER_TIMEOUT,
    max_output_bytes=MAX_OUTPUT_BYTES,
    memory_limit_bytes=MEMORY_LIMIT_BYTES,
):
    try:
        return run_worker(
            runs_root,
            run_id,
            task,
            transcripts,
            timeout=timeout,
            max_output_bytes=max_output_bytes,
            memory_limit_bytes=memory_limit_bytes,
        )
    except Exception as error:
        return f"error: {type(error).__name__}: {str(error)[:500]}"


def is_pending(transcripts, run_id):
    try:
        return not safety.safe_child_path(
            transcripts, f"{run_id}.jsonl"
        ).exists()
    except (ValueError, OSError):
        # Let run_worker_safely report the structured per-run failure.
        return True


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    try:
        if not args:
            raise ValueError("usage: worker.py <run-directory> [run-id ...]")
        work = safety.canonical_work_dir(args[0])
        runs_root = safety.canonical_runs_root(work)
        assignments = load_assignments(work)
        requested = args[1:]
        if requested:
            run_ids = []
            for raw in requested:
                safe_id = safety.canonical_run_id(raw)
                if safe_id not in assignments:
                    raise ValueError(f"unknown run id: {safe_id}")
                safety.canonical_run_dir(runs_root, safe_id)
                run_ids.append(safe_id)
        else:
            run_ids = discover_runs(runs_root, work, assignments)
        transcripts = safety.canonical_child_dir(work, "transcripts", create=True)
        pending = [
            run_id
            for run_id in run_ids
            if is_pending(transcripts, run_id)
        ]
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            results = dict(zip(pending, pool.map(
                lambda run_id: run_worker_safely(
                    runs_root,
                    run_id,
                    PROTOCOL["tasks"][assignments[run_id]["task"]]["prompt"],
                    transcripts,
                ),
                pending,
            )))
        status = {
            run_id: results.get(run_id, "already-run") for run_id in run_ids
        }
        safety.write_text_inside(
            transcripts, "worker-status.json", json.dumps(status, indent=2)
        )
    except (ValueError, OSError, json.JSONDecodeError) as error:
        print(f"worker.py: {error}", file=sys.stderr)
        return 2
    print(json.dumps(status, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
