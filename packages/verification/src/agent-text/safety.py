"""Canonical paths, minimal environments and bounded subprocess helpers.

The benchmark harness runs model-generated work in per-run checkouts. Every
path used by worker.py / grade.py / prepare.py flows through this module so
run IDs, transcripts, results and cleanup cannot escape the run root.
"""

from dataclasses import dataclass
import math
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time

RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SAFE_NAME_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
PROBE_SCRIPT_PATTERN = re.compile(r"^probes(?:-[a-z0-9-]+)?\.mjs$")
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
RESERVED_CHILD_NAMES = frozenset(
    {"assignments.json", "transcripts", "grades", "results", "inventory.tsv"}
)

MEMORY_FAILURE_MARKERS = (
    "memoryerror",
    "cannot allocate memory",
    "errno 12",
    "out of memory",
    "bad_alloc",
    "failed to allocate",
    "insufficient memory",
)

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
try:
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (min(256, hard), hard))
except (OSError, ValueError, AttributeError):
    pass
os.execvp(sys.argv[3], sys.argv[3:])
"""


@dataclass
class CommandResult:
    returncode: int
    stdout: object
    stderr: object
    timed_out: bool = False
    output_truncated: bool = False
    memory_exceeded: bool = False


def _looks_like_memory_failure(stderr):
    if isinstance(stderr, bytes):
        text = stderr.decode("utf-8", "replace")
    else:
        text = str(stderr)
    lowered = text.lower()
    return any(marker in lowered for marker in MEMORY_FAILURE_MARKERS)


def minimal_env(source=None):
    """Return an explicit allowlisted environment for child processes."""
    environ = os.environ if source is None else source
    selected = {}
    for key in ALLOWED_ENV_KEYS:
        value = environ.get(key)
        if value is not None:
            selected[key] = value
    return selected


def canonical_work_dir(raw):
    if not isinstance(raw, str) or not raw:
        raise ValueError("work directory is required")
    work = Path(raw).resolve()
    if not work.is_dir():
        raise ValueError(f"work directory is not a directory: {work}")
    return work


def canonical_run_id(value):
    if not isinstance(value, str) or not RUN_ID_PATTERN.fullmatch(value):
        raise ValueError(f"invalid run id: {value!r}")
    return value


def canonical_runs_root(work):
    work = Path(work).resolve()
    candidate = work / "runs"
    if candidate.is_symlink():
        raise ValueError(f"runs directory must not be a symlink: {candidate}")
    if candidate.is_dir():
        return canonical_child_dir(work, "runs", create=False)
    return work


def _valid_child_name(name):
    return (
        isinstance(name, str)
        and name not in (".", "..")
        and SAFE_NAME_PATTERN.fullmatch(name) is not None
    )


def canonical_child_path(root, name):
    if not _valid_child_name(name):
        raise ValueError(f"invalid child name: {name!r}")
    root = Path(root).resolve()
    path = root / name
    if path.is_symlink():
        raise ValueError(f"refusing symlink path: {path}")
    resolved = path.resolve()
    if resolved.parent != root or resolved.name != name:
        raise ValueError(f"path escapes run root: {name!r}")
    return resolved


def canonical_child_dir(root, name, create=False):
    root = Path(root).resolve()
    if not _valid_child_name(name):
        raise ValueError(f"invalid directory name: {name!r}")
    path = root / name
    if path.is_symlink():
        raise ValueError(f"refusing symlink directory: {path}")
    if create and not path.exists():
        path.mkdir(mode=0o700)
    if path.is_symlink():
        raise ValueError(f"refusing symlink directory: {path}")
    resolved = path.resolve()
    if not resolved.is_dir():
        raise ValueError(f"not a directory: {path}")
    if resolved.parent != root or resolved.name != name:
        raise ValueError(f"directory escapes run root: {name!r}")
    return resolved


def canonical_run_dir(runs_root, run_id):
    runs = Path(runs_root).resolve()
    safe_id = canonical_run_id(run_id)
    candidate = runs / safe_id
    if candidate.is_symlink():
        raise ValueError(f"run directory must not be a symlink: {candidate}")
    resolved = candidate.resolve()
    if resolved.parent != runs or resolved.name != safe_id or not resolved.is_dir():
        raise ValueError(f"run directory escapes run root: {run_id!r}")
    return resolved


def canonical_probe_script(harnes_dir, name):
    root = Path(harnes_dir).resolve()
    if not isinstance(name, str) or not PROBE_SCRIPT_PATTERN.fullmatch(name):
        raise ValueError(f"probe script is not allowlisted: {name!r}")
    path = canonical_child_path(root, name)
    if not path.is_file():
        raise ValueError(f"probe script is missing: {name}")
    return path


def safe_child_path(root, name):
    """Return a direct-child path that is guaranteed to stay inside root."""
    root = Path(root).resolve()
    if not _valid_child_name(name):
        raise ValueError(f"invalid child name: {name!r}")
    path = root / name
    if path.is_symlink():
        raise ValueError(f"refusing symlink path: {path}")
    resolved = path.resolve()
    if resolved.parent != root:
        raise ValueError(f"path escapes run root: {name!r}")
    return path


def open_exclusive_inside(root, name, mode=0o600):
    """Create a new direct child file exclusively without following symlinks.

    Returns ``(path, binary_stream)``. O_NOFOLLOW + O_EXCL close the
    check-then-open symlink swap window for the final path component.
    """
    path = safe_child_path(root, name)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC
    descriptor = os.open(path, flags, mode)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"refusing non-regular child file: {name!r}")
        stream = os.fdopen(descriptor, "wb")
    except BaseException:
        os.close(descriptor)
        raise
    return path, stream


def write_text_inside(root, name, text, exclusive=False):
    path = safe_child_path(root, name)
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC
    descriptor = os.open(path, flags, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"refusing non-regular child file: {name!r}")
        with os.fdopen(descriptor, "w") as stream:
            stream.write(text)
    except BaseException:
        try:
            os.close(descriptor)
        except OSError:
            pass
        raise
    return path


def read_text_inside(root, name):
    path = safe_child_path(root, name)
    if not path.is_file():
        raise ValueError(f"missing required file: {name}")
    return path.read_text()


def remove_run_subtree(run_root, target):
    """Remove a file or subtree inside run_root without following symlinks."""
    root = Path(run_root).resolve()
    path = Path(target)
    if not path.is_absolute():
        path = root / path
    parent = path.parent.resolve()
    if parent != root and root not in parent.parents:
        raise ValueError(f"cleanup target escapes run root: {target}")
    if path.is_symlink():
        path.unlink()
        return
    resolved = path.resolve()
    if resolved == root or root not in resolved.parents:
        raise ValueError(f"cleanup target escapes run root: {target}")
    if resolved.is_dir():
        shutil.rmtree(resolved)
    elif resolved.exists():
        resolved.unlink()


def remove_run_child(run_root, name):
    if not _valid_child_name(name):
        raise ValueError(f"invalid cleanup name: {name!r}")
    root = Path(run_root).resolve()
    return remove_run_subtree(root, root / name)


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


def _write_stdin(stream, data):
    try:
        stream.write(data)
    except (BrokenPipeError, OSError):
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass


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


def run_command(
    command,
    *,
    cwd,
    timeout=900,
    max_output_bytes=8 * 1024 * 1024,
    memory_limit_bytes=2 * 1024 * 1024 * 1024,
    input_text=None,
    env=None,
    binary=False,
):
    """Run a command with minimal env, timeout, output and memory bounds."""
    if not isinstance(command, (list, tuple)) or not command:
        raise ValueError("command must be a non-empty sequence")
    if not all(isinstance(part, str) and part for part in command):
        raise ValueError("command arguments must be non-empty strings")
    if not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("timeout must be a positive finite number")
    if (
        not isinstance(max_output_bytes, int)
        or max_output_bytes <= 0
    ):
        raise ValueError("max_output_bytes must be a positive integer")
    if not isinstance(memory_limit_bytes, int) or memory_limit_bytes < 0:
        raise ValueError("memory_limit_bytes must be a non-negative integer")
    working = Path(cwd)
    if not working.is_dir():
        raise ValueError(f"command cwd is not a directory: {working}")

    child_env = minimal_env(env if env is not None else os.environ)
    argv = _wrapped_command(command, timeout, memory_limit_bytes)
    input_bytes = None
    if input_text is not None:
        if isinstance(input_text, str):
            input_bytes = input_text.encode("utf-8")
        elif isinstance(input_text, bytes):
            input_bytes = input_text
        else:
            raise ValueError("input_text must be str or bytes")

    process = subprocess.Popen(
        argv,
        cwd=str(working),
        env=child_env,
        stdin=subprocess.PIPE if input_bytes is not None else subprocess.DEVNULL,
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
    stdin_writer = None
    if input_bytes is not None:
        stdin_writer = threading.Thread(
            target=_write_stdin,
            args=(process.stdin, input_bytes),
            daemon=True,
        )
        stdin_writer.start()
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
    if stdin_writer is not None:
        stdin_writer.join(timeout=2)
    returncode = process.returncode
    if returncode is None:
        returncode = -signal.SIGKILL if hasattr(signal, "SIGKILL") else -1

    stdout = bytes(stdout_buffer) if binary else bytes(stdout_buffer).decode("utf-8", "replace")
    stderr = bytes(stderr_buffer) if binary else bytes(stderr_buffer).decode("utf-8", "replace")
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
    return CommandResult(
        returncode=returncode,
        stdout=stdout,
        stderr=stderr,
        timed_out=timed_out,
        output_truncated=budget.truncated,
        memory_exceeded=memory_exceeded,
    )
