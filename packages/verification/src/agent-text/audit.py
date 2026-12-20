"""Audit starting trees and observable reads, then apply the pre-registered rule.

usage: audit.py <run-directory>

Reads assignments.json, transcripts/, grades/ and inventory.tsv. Prints one
JSON report: manipulation check, per-run read evidence, per-task scorecard and
the condition selected by the decision rule in protocol.json.
"""

from collections import Counter
import csv
import json
import math
import os
from pathlib import Path
import re
import signal
from statistics import median
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent
ALLOWED_ENV_KEYS = (
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TZ",
)
RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SAFE_NAME_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
GIT_TIMEOUT = 120
MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024
GIT_MEMORY_LIMIT_BYTES = 2 * 1024 * 1024 * 1024
MEMORY_FAILURE_MARKERS = (
    "memoryerror",
    "cannot allocate memory",
    "errno 12",
    "out of memory",
    "bad_alloc",
    "failed to allocate",
    "insufficient memory",
)


def minimal_env():
    return {
        key: os.environ[key]
        for key in ALLOWED_ENV_KEYS
        if key in os.environ
    }

_LIMIT_EXEC_SOURCE = r"""
import os
import resource
import sys

def _apply(name, soft, hard):
    limit = getattr(resource, name, None)
    if limit is None:
        return False
    try:
        resource.setrlimit(limit, (soft, hard))
        return True
    except (OSError, ValueError):
        return False

cpu = int(sys.argv[1])
memory = int(sys.argv[2])
if cpu > 0:
    _apply("RLIMIT_CPU", cpu, cpu)
if memory > 0:
    for name in ("RLIMIT_AS", "RLIMIT_DATA", "RLIMIT_RSS"):
        if _apply(name, memory, memory):
            break
try:
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
except (OSError, ValueError, AttributeError):
    pass
os.execvp(sys.argv[3], sys.argv[3:])
"""


class _OutputBudget:
    def __init__(self, limit):
        self.limit = limit
        self.used = 0
        self.truncated = False
        self.lock = threading.Lock()

    def take(self, size):
        with self.lock:
            remaining = max(0, self.limit - self.used)
            allowed = min(size, remaining)
            self.used += allowed
            if allowed < size:
                self.truncated = True
            return allowed


def _read_stream(stream, buffer, budget):
    try:
        while True:
            chunk = stream.read(8192)
            if not chunk:
                break
            allowed = budget.take(len(chunk))
            if allowed:
                buffer.extend(chunk[:allowed])
    except (OSError, ValueError):
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass


def _kill_process_group(process):
    try:
        if os.name == "posix":
            os.killpg(process.pid, signal.SIGKILL)
        else:
            process.kill()
    except (OSError, ProcessLookupError):
        try:
            process.kill()
        except (OSError, ProcessLookupError):
            pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


_MACOS_RUSAGE = None


def _macos_rss_bytes(pid):
    global _MACOS_RUSAGE
    if sys.platform != "darwin":
        return 0
    try:
        import ctypes
        import ctypes.util

        if _MACOS_RUSAGE is None:
            library_path = ctypes.util.find_library("proc") or "/usr/lib/libproc.dylib"
            library = ctypes.CDLL(library_path, use_errno=True)

            class RUsageInfo(ctypes.Structure):
                _fields_ = [
                    ("ri_uuid", ctypes.c_uint8 * 16),
                    ("ri_user_time", ctypes.c_uint64),
                    ("ri_system_time", ctypes.c_uint64),
                    ("ri_pkg_idle_wkups", ctypes.c_uint64),
                    ("ri_interrupt_wkups", ctypes.c_uint64),
                    ("ri_pageins", ctypes.c_uint64),
                    ("ri_wired_size", ctypes.c_uint64),
                    ("ri_resident_size", ctypes.c_uint64),
                    ("ri_phys_footprint", ctypes.c_uint64),
                    ("ri_proc_start_abstime", ctypes.c_uint64),
                    ("ri_proc_exit_abstime", ctypes.c_uint64),
                ]

            library.proc_pid_rusage.argtypes = [
                ctypes.c_int,
                ctypes.c_int,
                ctypes.c_void_p,
            ]
            library.proc_pid_rusage.restype = ctypes.c_int
            _MACOS_RUSAGE = (library, RUsageInfo)
        library, rusage_class = _MACOS_RUSAGE
        info = rusage_class()
        if library.proc_pid_rusage(int(pid), 0, ctypes.byref(info)) == 0:
            return int(info.ri_phys_footprint or info.ri_resident_size)
    except (OSError, AttributeError, ValueError):
        return 0
    return 0


def _process_rss_bytes(pid):
    try:
        statm = Path(f"/proc/{pid}/statm")
        if statm.exists():
            fields = statm.read_text().split()
            return int(fields[1]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError, IndexError):
        pass
    macos = _macos_rss_bytes(pid)
    if macos > 0:
        return macos
    try:
        output = subprocess.check_output(
            ["ps", "-o", "rss=", "-p", str(pid)],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=1,
        ).strip()
        return int(output) * 1024 if output else 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def _looks_like_memory_failure(stderr):
    lowered = str(stderr).lower()
    return any(marker in lowered for marker in MEMORY_FAILURE_MARKERS)


def _wrapped_command(command, timeout, memory_limit_bytes):
    if os.name != "posix":
        return list(command)
    cpu_seconds = max(1, int(math.ceil(timeout)) + 5)
    return [
        sys.executable,
        "-I",
        "-c",
        _LIMIT_EXEC_SOURCE,
        str(cpu_seconds),
        str(max(0, int(memory_limit_bytes))),
        *command,
    ]


def run_bounded(
    command,
    *,
    cwd,
    timeout=GIT_TIMEOUT,
    max_output_bytes=MAX_GIT_OUTPUT_BYTES,
    memory_limit_bytes=GIT_MEMORY_LIMIT_BYTES,
):
    """Run a bounded subprocess without importing safety.py (standalone audit)."""
    argv = _wrapped_command(command, timeout, memory_limit_bytes)
    process = subprocess.Popen(
        argv,
        cwd=str(cwd),
        env=minimal_env(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=(os.name == "posix"),
    )
    budget = _OutputBudget(max_output_bytes)
    stdout_buffer = bytearray()
    stderr_buffer = bytearray()
    stdout_reader = threading.Thread(
        target=_read_stream,
        args=(process.stdout, stdout_buffer, budget),
        daemon=True,
    )
    stderr_reader = threading.Thread(
        target=_read_stream,
        args=(process.stderr, stderr_buffer, budget),
        daemon=True,
    )
    stdout_reader.start()
    stderr_reader.start()
    started = time.monotonic()
    timed_out = False
    memory_exceeded = False
    next_memory_check = started
    while process.poll() is None:
        now = time.monotonic()
        if now - started > timeout:
            timed_out = True
            _kill_process_group(process)
            break
        if memory_limit_bytes > 0 and now >= next_memory_check:
            next_memory_check = now + 0.2
            if _process_rss_bytes(process.pid) > memory_limit_bytes:
                memory_exceeded = True
                _kill_process_group(process)
                break
        time.sleep(0.02)
    if timed_out or memory_exceeded:
        _kill_process_group(process)
    else:
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            _kill_process_group(process)
    for thread in (stdout_reader, stderr_reader):
        thread.join(timeout=2)
    returncode = process.returncode if process.returncode is not None else -1
    stdout = bytes(stdout_buffer).decode("utf-8", "replace")
    stderr = bytes(stderr_buffer).decode("utf-8", "replace")
    if (
        not memory_exceeded
        and not timed_out
        and memory_limit_bytes > 0
        and returncode != 0
        and (
            _looks_like_memory_failure(stderr)
            or returncode == -getattr(signal, "SIGKILL", 9)
        )
    ):
        memory_exceeded = True
    return {
        "returncode": returncode,
        "stdout": stdout,
        "stderr": stderr,
        "timed_out": timed_out,
        "output_truncated": budget.truncated,
        "memory_exceeded": memory_exceeded,
    }


def _git(cwd, *args):
    result = run_bounded(["git", "-C", str(cwd), *args], cwd=cwd)
    if result["timed_out"]:
        raise ValueError("git command timed out")
    if result["memory_exceeded"]:
        raise ValueError("git command exceeded memory limit")
    if result["output_truncated"]:
        raise ValueError("git command output exceeded limit")
    if result["returncode"] != 0:
        raise ValueError(
            f"git command failed ({result['returncode']}): {result['stderr'][:200]}"
        )
    return result["stdout"]


def canonical_run_id(value):
    if not isinstance(value, str) or not RUN_ID_PATTERN.fullmatch(value):
        raise ValueError(f"invalid run id: {value!r}")
    return value


def _direct_child(root, name):
    base = Path(root)
    if base.is_symlink():
        raise ValueError(f"refusing symlink directory: {base}")
    base = base.resolve()
    if not isinstance(name, str) or not SAFE_NAME_PATTERN.fullmatch(name):
        raise ValueError(f"invalid child name: {name!r}")
    candidate = base / name
    if candidate.is_symlink():
        raise ValueError(f"refusing symlink path: {candidate}")
    resolved = candidate.resolve()
    if resolved.parent != base or resolved.name != name:
        raise ValueError(f"path escapes root: {name!r}")
    return candidate


def canonical_run_dir(runs_root, run_id):
    runs = Path(runs_root)
    if runs.is_symlink():
        raise ValueError(f"runs root must not be a symlink: {runs}")
    runs = runs.resolve()
    safe_id = canonical_run_id(run_id)
    candidate = runs / safe_id
    if candidate.is_symlink():
        raise ValueError(f"run directory must not be a symlink: {candidate}")
    resolved = candidate.resolve()
    if resolved.parent != runs or resolved.name != safe_id or not resolved.is_dir():
        raise ValueError(f"run directory escapes run root: {run_id!r}")
    return resolved


def write_results(work, report):
    base = Path(work)
    if base.is_symlink():
        raise ValueError(f"work directory must not be a symlink: {base}")
    base = base.resolve()
    target = base / "results.json"
    if target.is_symlink():
        raise ValueError("refusing symlink results.json")
    resolved = target.resolve()
    if resolved.parent != base or resolved.name != "results.json":
        raise ValueError("results.json escapes work root")
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC
    descriptor = os.open(target, flags, 0o600)
    try:
        with os.fdopen(descriptor, "w") as stream:
            stream.write(json.dumps(report, indent=2))
    except BaseException:
        try:
            os.close(descriptor)
        except OSError:
            pass
        raise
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
    initial = _git(repo, "rev-list", "--max-parents=0", "HEAD").strip()
    if not re.fullmatch(r"[0-9a-fA-F]{7,64}", initial):
        raise ValueError("git rev-list returned a malformed commit id")
    records = _git(repo, "ls-tree", "-r", "-z", initial)
    tree = {}
    for record in records.split("\0"):
        if not record:
            continue
        if "\t" not in record:
            raise ValueError("git ls-tree returned a malformed record")
        meta, path = record.split("\t", 1)
        if not path or len(meta.split()) != 3:
            raise ValueError("git ls-tree returned a malformed record")
        tree[path] = meta
    return tree


def audit_failure(reason):
    return {
        "completed": False,
        "directReadCandidates": [],
        "externalToolingCommands": [],
        "loggedToolCalls": 0,
        "mentionedInToolArguments": [],
        "searchOutputPaths": [],
        "suspiciousCommands": [],
        "usage": None,
        "error": str(reason)[:1000],
    }


def _strip_repo_root(text, repo_text):
    """Remove the run checkout root but never a sibling sharing its prefix."""
    if not repo_text or repo_text in ("/", "\\"):
        return text
    pattern = re.escape(repo_text) + r"(?=$|[/\\\s\x22\x27;&|)])"
    return re.sub(pattern, "", text)


def _repo_relative_command(text, repo_text):
    """Rewrite absolute paths inside the run checkout to workspace-relative ones."""
    if not repo_text or repo_text in ("/", "\\"):
        return text
    return re.sub(re.escape(repo_text) + r"[/\\]+", "", text)


def audit(repo, tree, transcript, inventory):
    direct, searched, referenced, suspicious, tooling = set(), set(), set(), [], []
    command_count = 0
    tokens = None
    repo_text = str(repo)
    if not transcript.exists():
        return {"completed": False, "directReadCandidates": [], "externalToolingCommands": [],
                "loggedToolCalls": 0, "mentionedInToolArguments": [], "searchOutputPaths": [],
                "suspiciousCommands": [], "usage": None}
    for line_number, line in enumerate(transcript.read_text().splitlines(), 1):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(
                f"transcript line {line_number}: invalid JSON: {error.msg}"
            ) from error
        if not isinstance(event, dict):
            raise ValueError(f"transcript line {line_number}: expected an object")
        event_type = event.get("type")
        if not isinstance(event_type, str):
            raise ValueError(
                f"transcript line {line_number}: missing string event type"
            )
        if event_type == "turn.completed":
            usage = event.get("usage")
            if usage is not None and not isinstance(usage, dict):
                raise ValueError(
                    f"transcript line {line_number}: usage must be an object or null"
                )
            tokens = usage
        if event_type != "item.completed":
            continue
        item = event.get("item")
        if not isinstance(item, dict):
            raise ValueError(
                f"transcript line {line_number}: item must be an object"
            )
        if item.get("type") not in ("command_execution", "mcp_tool_call"):
            continue
        command_count += 1
        raw_command = item.get("command", "")
        if raw_command in (None, ""):
            arguments = item.get("arguments", {})
            try:
                command = json.dumps(arguments)
            except (TypeError, ValueError) as error:
                raise ValueError(
                    f"transcript line {line_number}: arguments are not JSON-serializable"
                ) from error
        elif isinstance(raw_command, str):
            command = raw_command
        else:
            raise ValueError(
                f"transcript line {line_number}: command must be a string"
            )
        aggregated_output = item.get("aggregated_output")
        if aggregated_output is not None and not isinstance(aggregated_output, str):
            raise ValueError(
                f"transcript line {line_number}: aggregated_output must be a string"
            )
        exit_code = item.get("exit_code", 0)
        if exit_code is not None and not isinstance(exit_code, int):
            raise ValueError(
                f"transcript line {line_number}: exit_code must be an integer"
            )
        for segment in re.split(r"\n|;|&&|\|\||\|", command):
            # Dependencies are not text under test: copying them from another
            # checkout is an environment event, not a leak of the text under test.
            external = re.sub(
                r"\S*node_modules\S*", " ", _strip_repo_root(segment, repo_text)
            )
            outside = (
                str(HERE.parents[3]) in external
                or str(repo.parent) in external
                or str(repo.parent.parent) in external
                or re.search(
                    r"(?:[.][.]/[.][.]/|/private/tmp/(?:claude|cj[-_]))",
                    external,
                )
                or re.search(r"(?:^|[\s\\;&|(\"'=])[.][.][/\\]", external)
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
            path_line = _repo_relative_command(command_line, repo_text)
            mentioned = {
                path for path in available
                if re.search(r"(?<![\w./-])(?:[.]/)?" + re.escape(path) + r"(?![\w./-])", path_line)
            }
            referenced.update(mentioned)
            if SEARCH_COMMAND.search(command_line):
                if exit_code in (0, None):
                    matched_paths = set()
                    for output_line in (aggregated_output or "").splitlines():
                        if output_line.startswith((repo_text + "/", repo_text + "\\")):
                            output_line = output_line[len(repo_text) + 1:]
                        if output_line in available:
                            matched_paths.add(output_line)
                            continue
                        name, separator, _rest = output_line.partition(":")
                        if separator and name in available:
                            matched_paths.add(name)
                    if matched_paths:
                        searched.update(matched_paths)
                    elif len(mentioned) == 1 and (aggregated_output or exit_code == 0):
                        # Single-file grep/rg (or -h) omits the filename; the
                        # command line names the only files it could have read.
                        searched.update(mentioned)
                continue
            if exit_code not in (0, None) or not aggregated_output:
                continue
            if READ_COMMAND.search(command_line):
                direct.update(mentioned)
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
        tree = members[0]
        for path in sorted(set(reference) | set(tree)):
            if reference.get(path) != tree.get(path) and not MATERIAL.fullmatch(path):
                problems.append(f"non-text file differs in {condition}: {path}")
    return not problems, problems


def _valid_grade_score(grade):
    score = grade.get("score") if isinstance(grade, dict) else None
    return (
        isinstance(grade, dict)
        and grade.get("valid") is True
        and type(score) in (int, float)
        and math.isfinite(score)
    )


def scorecard(rows, task, protocol):
    result = {}
    for condition in protocol["conditions"]:
        eligible = [
            row["grade"]["score"] for row in rows
            if row["condition"] == condition and row["task"] == task
            and row["audit"]["completed"] and not row["audit"]["suspiciousCommands"]
            and _valid_grade_score(row["grade"])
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


def load_inventory(work):
    path = _direct_child(work, "inventory.tsv")
    if not path.is_file():
        raise ValueError("inventory.tsv is missing")
    inventory = {}
    with path.open() as stream:
        for row in csv.DictReader(stream, delimiter="\t"):
            name = row.get("path")
            if not isinstance(name, str) or not name:
                raise ValueError("inventory.tsv has a malformed row")
            inventory[name] = row
    return inventory


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    try:
        if not args:
            raise ValueError("usage: audit.py <run-directory>")
        raw_work = Path(args[0])
        if raw_work.is_symlink():
            raise ValueError("work directory must not be a symlink")
        work = raw_work.resolve()
        if not work.is_dir():
            raise ValueError("work directory is not a directory")
        runs_candidate = work / "runs"
        if runs_candidate.is_symlink():
            raise ValueError("runs directory must not be a symlink")
        runs = runs_candidate if runs_candidate.is_dir() else work
        manifest = json.loads(
            _direct_child(work, "assignments.json").read_text()
        )
        if not isinstance(manifest, dict):
            raise ValueError("assignments.json must be a JSON object")
        assignments = manifest.get("runs")
        if not isinstance(assignments, dict) or not assignments:
            raise ValueError("assignments.json must contain a non-empty runs map")
        for run_id, cell in assignments.items():
            canonical_run_id(run_id)
            if not isinstance(cell, dict):
                raise ValueError(f"invalid assignment for run {run_id}")
            if not isinstance(cell.get("condition"), str):
                raise ValueError(f"invalid condition for run {run_id}")
            if not isinstance(cell.get("task"), str):
                raise ValueError(f"invalid task for run {run_id}")
        inventory = load_inventory(work)
        protocol = json.loads((HERE / "protocol.json").read_text())

        trees = {}
        run_errors = {}
        for run_id in assignments:
            try:
                repo = canonical_run_dir(runs, run_id)
                trees[run_id] = starting_tree(repo)
            except (
                ValueError,
                OSError,
                subprocess.SubprocessError,
                KeyError,
                TypeError,
            ) as error:
                trees[run_id] = {}
                run_errors[run_id] = str(error)[:1000]
        consistent, problems = manipulation(trees, assignments)

        rows = []
        for run_id, cell in assignments.items():
            if run_id in run_errors:
                audit_row = audit_failure(run_errors[run_id])
            else:
                try:
                    repo = canonical_run_dir(runs, run_id)
                    transcript = _direct_child(
                        work / "transcripts", f"{run_id}.jsonl"
                    )
                    audit_row = audit(
                        repo, trees[run_id], transcript, set(inventory)
                    )
                except (
                    ValueError,
                    OSError,
                    subprocess.SubprocessError,
                    KeyError,
                    TypeError,
                    AttributeError,
                ) as error:
                    audit_row = audit_failure(error)
            try:
                grade_file = _direct_child(work / "grades", f"{run_id}.json")
                if grade_file.exists():
                    grade = json.loads(grade_file.read_text())
                    if not isinstance(grade, dict):
                        raise ValueError("grade record must be a JSON object")
                    valid = grade.get("valid")
                    if valid is not None and not isinstance(valid, bool):
                        raise ValueError("grade record valid must be a boolean")
                    if valid is True:
                        score = grade.get("score")
                        if (
                            type(score) not in (int, float)
                            or not math.isfinite(score)
                        ):
                            raise ValueError(
                                "valid grade record needs a finite numeric score"
                            )
                else:
                    grade = {}
            except (ValueError, OSError, json.JSONDecodeError, TypeError) as error:
                grade = {"valid": False, "reason": str(error)[:1000]}
            rows.append({
                "id": run_id, "condition": cell["condition"], "task": cell["task"],
                "audit": audit_row, "grade": grade,
            })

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
        ] if inventory else []
        exposed = {
            path: details["conditions"] for path, details in inventory.items()
            if details.get("conditions")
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
        write_results(work, report)
        print(json.dumps({
            key: report[key] for key in (
                "manipulationCheck", "scorecard", "selectedCondition", "textBytesPerCondition"
            )
        }, indent=2))
        return 0
    except (
        ValueError,
        OSError,
        json.JSONDecodeError,
        KeyError,
        TypeError,
        AttributeError,
    ) as error:
        print(f"audit.py: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
