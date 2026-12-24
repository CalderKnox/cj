import { spawnSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vitest";

const AGENT_TEXT = path.join(
  process.cwd(),
  "packages/verification/src/agent-text"
);

function runPython(script: string) {
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- local tests invoke the Python interpreter used by the agent-text harness
  const result = spawnSync("python3", ["-B", "-c", script, AGENT_TEXT], {
    encoding: "utf8",
    timeout: 60_000,
  });

  expect(result.status, result.stderr || result.stdout).toBe(0);

  return result.stdout;
}

const PATH_SCRIPT = String.raw`
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import safety
import grade
import prepare
import worker

with tempfile.TemporaryDirectory() as raw:
    base = Path(raw).resolve()
    root = base / "run_root"
    root.mkdir()
    runs = root / "runs"
    runs.mkdir()
    run = runs / "run_1-A"
    run.mkdir()

    assert safety.canonical_run_id("run_1-A") == "run_1-A"
    assert safety.canonical_run_dir(runs, "run_1-A") == run.resolve()

    for value in ["../escape", "a/b", "a\\\\b", ".", "..", "/abs", "", "a" * 65]:
        try:
            safety.canonical_run_id(value)
            raise AssertionError(f"accepted invalid run id {value!r}")
        except ValueError:
            pass

    outside = base / "outside"
    outside.mkdir()
    (outside / "sentinel").write_text("keep")
    for value in ["../outside", "run_1-A/../../outside", "missing"]:
        try:
            safety.canonical_run_dir(runs, value)
            raise AssertionError(f"accepted traversal run id {value!r}")
        except ValueError:
            pass

    linked_run = runs / "linked"
    linked_run.symlink_to(outside, target_is_directory=True)
    try:
        safety.canonical_run_dir(runs, "linked")
        raise AssertionError("accepted symlinked run directory")
    except ValueError:
        pass

    target = root / "target.txt"
    target.write_text("outside")
    link_file = root / "link.txt"
    link_file.symlink_to(target)
    for action in (
        lambda: safety.safe_child_path(root, "link.txt"),
        lambda: safety.write_text_inside(root, "link.txt", "x"),
        lambda: safety.read_text_inside(root, "link.txt"),
    ):
        try:
            action()
            raise AssertionError("accepted symlink file path")
        except ValueError:
            pass
    assert target.read_text() == "outside"

    try:
        safety.remove_run_subtree(root, outside)
        raise AssertionError("cleanup escaped run root")
    except ValueError:
        pass
    try:
        safety.remove_run_child(root, "../outside")
        raise AssertionError("accepted traversal cleanup name")
    except ValueError:
        pass
    assert (outside / "sentinel").exists()

    node_modules = root / "node_modules"
    node_modules.symlink_to(outside, target_is_directory=True)
    safety.remove_run_child(root, "node_modules")
    assert not node_modules.exists()
    assert (outside / "sentinel").exists()

    cache = root / "cache" / "deep"
    cache.mkdir(parents=True)
    (cache / "x").write_text("x")
    safety.remove_run_child(root, "cache")
    assert not (root / "cache").exists()

    outside_node_modules = outside / "node_modules"
    outside_node_modules.mkdir()
    (outside_node_modules / "sentinel2").write_text("keep")
    try:
        grade.checked_repo(runs, outside)
        raise AssertionError("accepted repository outside run root")
    except ValueError:
        pass
    try:
        grade.build(outside, runs)
        raise AssertionError("build accepted repository outside run root")
    except ValueError:
        pass
    assert (outside_node_modules / "sentinel2").exists()
    assert (outside / "sentinel").exists()

    here = Path(sys.argv[1]).resolve()
    assert safety.canonical_probe_script(here, "probes.mjs") == (here / "probes.mjs").resolve()
    assert safety.canonical_probe_script(here, "probes-transform.mjs") == (here / "probes-transform.mjs").resolve()
    for bad in ["../safety.py", "/etc/passwd", "protocol.json", "probes.mjs/../x", ""]:
        try:
            safety.canonical_probe_script(here, bad)
            raise AssertionError(f"accepted probe script {bad!r}")
        except ValueError:
            pass

    fake_repo = root / "fake_repo"
    (fake_repo / "packages/verification/src").mkdir(parents=True)
    harness = fake_repo / "packages/verification/src/agent-text"
    harness.symlink_to(outside, target_is_directory=True)
    try:
        prepare.remove_harness(fake_repo)
        raise AssertionError("remove_harness followed symlink")
    except ValueError:
        pass
    assert (outside / "sentinel").exists()

    symlink_repo = root / "symlink_repo"
    symlink_repo.symlink_to(outside, target_is_directory=True)
    try:
        prepare.clone_dependencies(symlink_repo)
        raise AssertionError("clone_dependencies accepted symlink repository")
    except ValueError:
        pass

    condition_repo = root / "condition_repo"
    condition_repo.mkdir()
    (condition_repo / "AGENTS.md").write_text("one\n\ntwo\n\nthree\n")
    (condition_repo / "docs").mkdir()
    doc_target = root / "doc_target.md"
    doc_target.write_text("outside doc")
    (condition_repo / "docs" / "evil.md").symlink_to(doc_target)
    try:
        prepare.apply_condition(condition_repo, "C")
        raise AssertionError("apply_condition followed symlinked doc")
    except ValueError:
        pass
    assert doc_target.read_text() == "outside doc"

    work = root / "bench"
    (work / "runs" / "r1").mkdir(parents=True)
    (work / "assignments.json").write_text(json.dumps({
        "runs": {"r1": {"condition": "B", "task": "cli-delimiter"}}
    }))
    assert worker.main([str(work), "../outside"]) == 2
    assert not (work / "transcripts").exists()
    assert worker.main([str(work), "unknown"]) == 2
    assert not (work / "transcripts").exists()

    bad_dir_work = root / "bad_dir"
    (bad_dir_work / "runs" / "bad.dir").mkdir(parents=True)
    (bad_dir_work / "assignments.json").write_text(json.dumps({
        "runs": {"bad.dir": {"condition": "B", "task": "cli-delimiter"}}
    }))
    assert worker.main([str(bad_dir_work)]) == 2

print("ok")
`;

const SUBPROCESS_SCRIPT = String.raw`
import json
import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import safety
import worker

with tempfile.TemporaryDirectory() as raw:
    root = Path(raw).resolve()
    work = root / "bench"
    runs = work / "runs"
    run_dir = runs / "run_a"
    run_dir.mkdir(parents=True)
    (work / "assignments.json").write_text(json.dumps({
        "runs": {"run_a": {"condition": "B", "task": "cli-delimiter"}}
    }))

    fake_bin = root / "bin"
    fake_bin.mkdir()
    codex = fake_bin / "codex"
    codex.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "print(json.dumps({'keys': sorted(os.environ), 'argv': sys.argv[1:], 'cwd': os.getcwd()}))\n"
    )
    codex.chmod(0o755)

    os.environ["SECRET_TOKEN"] = "must-not-leak"
    os.environ["AWS_SECRET_ACCESS_KEY"] = "must-not-leak"
    os.environ["CUSTOM_PARENT_VAR"] = "must-not-leak"
    os.environ["PATH"] = f"{fake_bin}:{os.environ.get('PATH', '')}"

    assert worker.main([str(work)]) == 0
    transcript = work / "transcripts" / "run_a.jsonl"
    payload = json.loads(transcript.read_text())
    keys = set(payload["keys"])
    assert "SECRET_TOKEN" not in keys, keys
    assert "AWS_SECRET_ACCESS_KEY" not in keys, keys
    assert "CUSTOM_PARENT_VAR" not in keys, keys
    allowed = set(safety.ALLOWED_ENV_KEYS) | {"__CF_USER_TEXT_ENCODING", "LC_CTYPE"}
    assert keys <= allowed, keys - allowed
    assert str(run_dir.resolve()) in payload["argv"], payload["argv"]
    assert "Support the conventional end-of-options delimiter" in " ".join(payload["argv"])
    status = json.loads((work / "transcripts" / "worker-status.json").read_text())
    assert status == {"run_a": 0}, status

    run_b = runs / "run_b"
    run_b.mkdir()
    result = worker.run_worker(
        runs, "run_b", "prompt", work / "transcripts",
        timeout=10, max_output_bytes=32, memory_limit_bytes=512 * 1024 * 1024,
    )
    assert result == "output-limit", result
    assert (work / "transcripts" / "run_b.jsonl").stat().st_size <= 32
    assert (work / "transcripts" / "run_b.stderr").stat().st_size <= 32

    codex.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(5)\n")
    run_c = runs / "run_c"
    run_c.mkdir()
    started = time.monotonic()
    result = worker.run_worker(
        runs, "run_c", "prompt", work / "transcripts",
        timeout=0.3, max_output_bytes=4096, memory_limit_bytes=512 * 1024 * 1024,
    )
    elapsed = time.monotonic() - started
    assert result == "timeout", result
    assert elapsed < 4.0, elapsed

    timed = safety.run_command(
        [sys.executable, "-c", "import time; time.sleep(5)"],
        cwd=work, timeout=0.3, max_output_bytes=4096,
        memory_limit_bytes=512 * 1024 * 1024,
    )
    assert timed.timed_out and timed.returncode != 0

    output = safety.run_command(
        [sys.executable, "-c", "import sys; sys.stdout.write('x' * 100000); sys.stderr.write('y' * 100000)"],
        cwd=work, timeout=10, max_output_bytes=1024,
        memory_limit_bytes=512 * 1024 * 1024,
    )
    assert output.output_truncated
    assert len(output.stdout) + len(output.stderr) <= 1024

    env_result = safety.run_command(
        [sys.executable, "-c", "import json, os; print(json.dumps(sorted(os.environ)))"],
        cwd=work, timeout=10, max_output_bytes=4096,
        memory_limit_bytes=512 * 1024 * 1024,
    )
    assert env_result.returncode == 0, env_result.stderr
    child_keys = set(json.loads(env_result.stdout))
    assert "SECRET_TOKEN" not in child_keys
    assert "CUSTOM_PARENT_VAR" not in child_keys
    assert child_keys <= allowed, child_keys - allowed
    assert safety.minimal_env({
        "PATH": "/bin",
        "HOME": "/home/x",
        "SECRET_TOKEN": "no",
        "CUSTOM_PARENT_VAR": "no",
    }) == {"PATH": "/bin", "HOME": "/home/x"}

    memory = safety.run_command(
        [sys.executable, "-c", "import time; x = bytearray(80 * 1024 * 1024); time.sleep(2)"],
        cwd=work, timeout=10, max_output_bytes=4096,
        memory_limit_bytes=16 * 1024 * 1024,
    )
    assert memory.memory_exceeded, memory
    assert memory.returncode != 0

    for bad in [
        lambda: safety.run_command([], cwd=work),
        lambda: safety.run_command(["true"], cwd=work, timeout=0),
        lambda: safety.run_command(["true"], cwd=work, max_output_bytes=0),
        lambda: safety.run_command(["true"], cwd=work, memory_limit_bytes=-1),
        lambda: safety.run_command(["true"], cwd=root / "missing"),
    ]:
        try:
            bad()
            raise AssertionError("accepted invalid run_command input")
        except ValueError:
            pass

print("ok")
`;

const MALFORMED_SCRIPT = String.raw`
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import audit
import grade
import safety
import worker

with tempfile.TemporaryDirectory() as raw:
    base = Path(raw).resolve()

    root = base / "root"
    root.mkdir()
    target = base / "target"
    target.write_text("keep")
    link = root / "link"
    link.symlink_to(target)
    try:
        safety.open_exclusive_inside(root, "link")
        raise AssertionError("followed symlink in exclusive writer")
    except (ValueError, OSError):
        pass
    assert target.read_text() == "keep"

    created_path, stream = safety.open_exclusive_inside(root, "new.bin")
    stream.write(b"data")
    stream.close()
    assert created_path.read_bytes() == b"data"
    try:
        safety.open_exclusive_inside(root, "new.bin")
        raise AssertionError("accepted existing exclusive target")
    except FileExistsError:
        pass

    # grade: malformed judge/transcript/probe records are structured failures.
    output = "\n".join([
        json.dumps([]),
        json.dumps("x"),
        json.dumps({}),
        json.dumps({"type": "item.completed", "item": "bad"}),
        json.dumps({
            "type": "item.completed",
            "item": {"type": "agent_message", "text": json.dumps({
                "implementation": 1, "regressionTests": 1
            })},
        }),
    ])
    assert grade.judge_verdict(output) == {
        "implementation": 1, "regressionTests": 1
    }
    for bad_text in ["[]", '"x"']:
        try:
            grade.parse_json_object(bad_text, "test")
            raise AssertionError(f"accepted non-object {bad_text}")
        except ValueError:
            pass
    assert grade.parse_json_object("{}", "test") == {}
    for bad_line in ["[]", '"x"', "{}", '{"type": 1}']:
        bad_transcript = base / "bad_grade.jsonl"
        bad_transcript.write_text(bad_line + "\n")
        try:
            grade.parse_transcript(bad_transcript)
            raise AssertionError(f"accepted malformed transcript {bad_line!r}")
        except ValueError:
            pass
    try:
        grade.parse_automated(json.dumps({"pass": True}))
        raise AssertionError("accepted non-list probe output")
    except ValueError:
        pass
    try:
        grade.parse_automated(json.dumps([{"pass": "yes"}]))
        raise AssertionError("accepted non-boolean probe pass")
    except ValueError:
        pass
    assert len(grade.parse_automated(json.dumps([
        {"pass": True}, {"pass": False}, {"pass": 0}, {"pass": 1}
    ]))) == 4
    for bad_pass in [2, -1, 1.0, None]:
        try:
            grade.parse_automated(json.dumps([{"pass": bad_pass}]))
            raise AssertionError(f"accepted non-binary probe pass {bad_pass!r}")
        except ValueError:
            pass

    gwork = base / "gwork"
    for run_id in ("r1", "r2"):
        (gwork / "runs" / run_id).mkdir(parents=True)
    (gwork / "assignments.json").write_text(json.dumps({
        "runs": {
            "r1": {"condition": "B", "task": "cli-delimiter"},
            "r2": {"condition": "B", "task": "cli-delimiter"},
        }
    }))
    (gwork / "transcripts").mkdir()
    (gwork / "transcripts" / "r1.jsonl").write_text("[]\n")
    (gwork / "transcripts" / "r2.jsonl").write_text(
        json.dumps({"type": "turn.completed", "usage": {"total": 1}}) + "\n"
    )

    def fake_grade(runs_root, repo, results, transcript, task_id):
        events = grade.parse_transcript(Path(transcript))
        return {
            "valid": any(event.get("type") == "turn.completed" for event in events),
            "score": 1,
        }

    grade.grade = fake_grade
    assert grade.main([str(gwork)]) == 0
    r1 = json.loads((gwork / "grades" / "r1.json").read_text())
    r2 = json.loads((gwork / "grades" / "r2.json").read_text())
    assert r1["valid"] is False and "expected a JSON object" in r1["reason"], r1
    assert r2["valid"] is True and r2["score"] == 1, r2

    for bad_manifest in [{"runs": []}, []]:
        bad_work = base / f"grade_bad_{len(list(base.iterdir()))}"
        bad_work.mkdir()
        (bad_work / "assignments.json").write_text(json.dumps(bad_manifest))
        assert grade.main([str(bad_work)]) == 2

    # worker: stale .stderr and per-run symlink failures do not abort the pool.
    fake_bin = base / "bin"
    fake_bin.mkdir()
    codex = fake_bin / "codex"
    codex.write_text(
        f"#!{sys.executable}\nimport os, sys\nprint('ok')\n"
    )
    codex.chmod(0o755)
    os.environ["PATH"] = f"{fake_bin}:{os.environ.get('PATH', '')}"

    wwork = base / "wwork"
    (wwork / "runs" / "r1").mkdir(parents=True)
    (wwork / "transcripts").mkdir()
    (wwork / "transcripts" / "r1.stderr").write_text("leftover")
    (wwork / "assignments.json").write_text(json.dumps({
        "runs": {"r1": {"condition": "B", "task": "cli-delimiter"}}
    }))
    assert worker.main([str(wwork)]) == 0
    assert (wwork / "transcripts" / "r1.jsonl").exists()
    assert json.loads((wwork / "transcripts" / "worker-status.json").read_text()) == {
        "r1": 0
    }

    sentinel = base / "sentinel"
    sentinel.write_text("keep")
    wlink = base / "wlink"
    for run_id in ("r2", "r3"):
        (wlink / "runs" / run_id).mkdir(parents=True)
    (wlink / "transcripts").mkdir()
    (wlink / "transcripts" / "r2.stderr").symlink_to(sentinel)
    (wlink / "assignments.json").write_text(json.dumps({
        "runs": {
            "r2": {"condition": "B", "task": "cli-delimiter"},
            "r3": {"condition": "B", "task": "cli-delimiter"},
        }
    }))
    assert worker.main([str(wlink)]) == 0
    status = json.loads((wlink / "transcripts" / "worker-status.json").read_text())
    assert status["r3"] == 0, status
    assert isinstance(status["r2"], str) and status["r2"].startswith("error:"), status
    assert sentinel.read_text() == "keep"
    assert not (wlink / "transcripts" / "r2.jsonl").exists()

    for bad_manifest in [{"runs": []}, []]:
        bad_work = base / f"worker_bad_{len(list(base.iterdir()))}"
        (bad_work / "runs").mkdir(parents=True)
        (bad_work / "assignments.json").write_text(json.dumps(bad_manifest))
        assert worker.main([str(bad_work)]) == 2

    # audit: malformed transcript records become structured per-run failures.
    assignments = {
        "r1": {"condition": "B", "task": "cli-delimiter"},
        "r2": {"condition": "C", "task": "cli-delimiter"},
    }
    material_only = {
        "r1": {"AGENTS.md": "a", "docs/guide.md": "text-b"},
        "r2": {"AGENTS.md": "a", "docs/guide.md": "text-c"},
    }
    assert audit.manipulation(material_only, assignments) == (True, [])
    removed = {
        "r1": {"AGENTS.md": "a", "packages/cj/src/cli.ts": "blob"},
        "r2": {"AGENTS.md": "a"},
    }
    consistent, problems = audit.manipulation(removed, assignments)
    assert consistent is False and any(
        "packages/cj/src/cli.ts" in problem for problem in problems
    ), problems

    for bad_text in [
        "[]\n",
        '"x"\n',
        "{}\n",
        '{"type":"item.completed","item":[]}\n',
        '{"type":"item.completed","item":{"type":"command_execution","command":{}}}\n',
        '{"type":"item.completed","item":{"type":"command_execution","command":"true","exit_code":"0"}}\n',
    ]:
        transcript = base / "bad.jsonl"
        transcript.write_text(bad_text)
        try:
            audit.audit(root, {}, transcript, set())
            raise AssertionError(f"accepted malformed transcript {bad_text!r}")
        except ValueError:
            pass

    awork = base / "awork"
    for run_id in ("r1", "r2"):
        (awork / "runs" / run_id).mkdir(parents=True)
    (awork / "transcripts").mkdir()
    (awork / "transcripts" / "r1.jsonl").write_text("[]\n")
    (awork / "transcripts" / "r2.jsonl").write_text(
        json.dumps({"type": "turn.completed", "usage": {"total": 1}}) + "\n"
    )
    (awork / "assignments.json").write_text(json.dumps({
        "runs": {
            "r1": {"condition": "B", "task": "cli-delimiter"},
            "r2": {"condition": "B", "task": "cli-delimiter"},
        }
    }))
    (awork / "inventory.tsv").write_text(
        "path\tconditions\tA\tB\tC\nAGENTS.md\tB\t\t4\t\n"
    )
    audit.starting_tree = lambda repo: {}
    assert audit.main([str(awork)]) == 0
    report = json.loads((awork / "results.json").read_text())
    by_id = {row["id"]: row for row in report["runs"]}
    assert by_id["r1"]["audit"]["completed"] is False
    assert "expected an object" in by_id["r1"]["audit"]["error"]
    assert by_id["r2"]["audit"]["completed"] is True

    bad_audit = base / "audit_bad"
    bad_audit.mkdir()
    (bad_audit / "assignments.json").write_text(json.dumps({"runs": []}))
    assert audit.main([str(bad_audit)]) == 2

    results_target = base / "results_target"
    results_target.write_text("keep")
    link_work = base / "link_work"
    link_work.mkdir()
    (link_work / "results.json").symlink_to(results_target)
    try:
        audit.write_results(link_work, {"x": 1})
        raise AssertionError("followed symlink results.json")
    except ValueError:
        pass
    assert results_target.read_text() == "keep"
    for bad_id in ["../escape", "a/b", "", "a" * 65]:
        try:
            audit.canonical_run_id(bad_id)
            raise AssertionError(f"accepted invalid run id {bad_id!r}")
        except ValueError:
            pass
    try:
        audit._direct_child(link_work, "../outside")
        raise AssertionError("accepted traversal child")
    except ValueError:
        pass

    # audit's self-contained subprocess helper bounds output, time and memory.
    output = audit.run_bounded(
        [sys.executable, "-c", "import sys; sys.stdout.write('x' * 100000)"],
        cwd=base, timeout=10, max_output_bytes=1024,
        memory_limit_bytes=512 * 1024 * 1024,
    )
    assert output["output_truncated"]
    assert len(output["stdout"]) <= 1024
    timed = audit.run_bounded(
        [sys.executable, "-c", "import time; time.sleep(5)"],
        cwd=base, timeout=0.3, max_output_bytes=4096,
        memory_limit_bytes=512 * 1024 * 1024,
    )
    assert timed["timed_out"] and timed["returncode"] != 0
    memory = audit.run_bounded(
        [sys.executable, "-c", "import time; x = bytearray(80 * 1024 * 1024); time.sleep(2)"],
        cwd=base, timeout=10, max_output_bytes=4096,
        memory_limit_bytes=16 * 1024 * 1024,
    )
    assert memory["memory_exceeded"] and memory["returncode"] != 0

print("ok")
`;

const AUDIT_EVIDENCE_SCRIPT = String.raw`
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import audit

with tempfile.TemporaryDirectory() as raw:
    root = Path(raw).resolve()
    work = root / "work"
    runs = work / "runs"
    repo = runs / "run_a"
    sibling = runs / "run_b"
    repo.mkdir(parents=True)
    sibling.mkdir()
    transcripts = work / "transcripts"
    transcripts.mkdir()
    transcript = transcripts / "run_a.jsonl"
    events = []

    def add(command, output, exit_code=0):
        events.append({
            "type": "item.completed",
            "item": {
                "type": "command_execution",
                "command": command,
                "exit_code": exit_code,
                "aggregated_output": output,
            },
        })

    tree = {
        "docs/guide.md": "x",
        "README.md": "x",
        "packages/cj/README.md": "x",
        "packages/cj/src/options.ts": "x",
        "notes.md": "x",
    }
    add("cat ../run_b/docs/guide.md", "sibling text")
    add("cat packages/cj/README.md", "inside text")
    add("grep -n needle docs/guide.md", "2:needle")
    add("rg -n needle README.md", "1:needle")
    add("grep -l needle notes.md", "notes.md")
    add("grep -n needle packages/cj/src/options.ts", "1:needle")
    add("grep -n missing docs/guide.md", "", 1)
    transcript.write_text("\n".join(json.dumps(event) for event in events) + "\n")

    result = audit.audit(repo, tree, transcript, set(tree))
    assert result["completed"] is False, result
    assert any("run_b" in item for item in result["suspiciousCommands"]), result
    assert not any(
        "packages/cj/README.md" in item for item in result["suspiciousCommands"]
    ), result
    assert result["directReadCandidates"] == ["packages/cj/README.md"], result
    assert result["searchOutputPaths"] == [
        "README.md",
        "docs/guide.md",
        "notes.md",
        "packages/cj/src/options.ts",
    ], result

print("ok")
`;

const AUDIT_PATH_SCRIPT = String.raw`
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import audit

with tempfile.TemporaryDirectory() as raw:
    root = Path(raw).resolve()
    repo = root / "runs" / "run_a"
    sibling = root / "runs" / "run_a_sibling"
    repo.mkdir(parents=True)
    sibling.mkdir()
    tree = {"docs/guide.md": "x", "docs/other.md": "x"}
    transcript = root / "t.jsonl"

    def run(commands, output="secret"):
        events = [{
            "type": "item.completed",
            "item": {
                "type": "command_execution",
                "command": command,
                "exit_code": 0,
                "aggregated_output": output,
            },
        } for command in commands]
        events.append({"type": "turn.completed", "usage": {"total": 1}})
        transcript.write_text("\n".join(json.dumps(e) for e in events) + "\n")
        return audit.audit(repo, tree, transcript, set(tree))

    inside = run([f"cat {repo}/docs/guide.md"])
    assert inside["directReadCandidates"] == ["docs/guide.md"], inside
    assert inside["mentionedInToolArguments"] == ["docs/guide.md"], inside
    assert inside["suspiciousCommands"] == [], inside

    outside = run([f"cat {sibling}/docs/guide.md"])
    assert any(
        "run_a_sibling" in item for item in outside["suspiciousCommands"]
    ), outside
    assert outside["directReadCandidates"] == [], outside
    assert outside["mentionedInToolArguments"] == [], outside

    assert run([f"cat {repo}@2/docs/guide.md"])["suspiciousCommands"]
    search = f"rg hit {repo}/docs/guide.md {repo}/docs/other.md"
    assert run([search], f"{repo}/docs/guide.md:1:hit")["searchOutputPaths"] == ["docs/guide.md"]
    assert run([search], "hit")["searchOutputPaths"] == []
    assert run([f"rg hit {repo}/docs/guide.md"], "hit")["searchOutputPaths"] == ["docs/guide.md"]

print("ok")
`;

const AUDIT_GRADE_SCRIPT = String.raw`
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import audit

TASK = "cli-delimiter"
audit.starting_tree = lambda repo: {}

def make_work(base, cells):
    work = base
    runs = work / "runs"
    transcripts = work / "transcripts"
    grades = work / "grades"
    transcripts.mkdir(parents=True)
    grades.mkdir()
    assignments = {"runs": {}}
    for run_id, (condition, grade) in cells.items():
        (runs / run_id).mkdir(parents=True)
        assignments["runs"][run_id] = {"condition": condition, "task": TASK}
        (transcripts / f"{run_id}.jsonl").write_text(
            json.dumps({"type": "turn.completed", "usage": {"total": 1}}) + "\n"
        )
        (grades / f"{run_id}.json").write_text(json.dumps(grade))
    (work / "assignments.json").write_text(json.dumps(assignments))
    (work / "inventory.tsv").write_text(
        "path\tconditions\tA\tB\tC\nAGENTS.md\tB,C\t\t4\t4\n"
    )
    return work

def cells(b_grade, c_grade):
    return {
        **{f"b{index}": ("B", b_grade) for index in range(3)},
        **{f"c{index}": ("C", c_grade) for index in range(3)},
    }

with tempfile.TemporaryDirectory() as raw:
    base = Path(raw).resolve()
    good = make_work(base / "good", cells(
        {"valid": True, "score": 10},
        {"valid": True, "score": 0},
    ))
    assert audit.main([str(good)]) == 0
    report = json.loads((good / "results.json").read_text())
    by_id = {row["id"]: row for row in report["runs"]}
    assert by_id["b0"]["grade"] == {"valid": True, "score": 10}, by_id["b0"]
    assert report["selectedCondition"][TASK] == "B", report["selectedCondition"]

    invalid = [
        ("nan", {"valid": True, "score": float("nan")}),
        ("bool-score", {"valid": True, "score": True}),
        ("non-bool-valid", {"valid": "false", "score": 10}),
    ]
    for label, bad_grade in invalid:
        work = make_work(
            base / label,
            cells(bad_grade, {"valid": True, "score": 0}),
        )
        assert audit.main([str(work)]) == 0
        report = json.loads((work / "results.json").read_text())
        by_id = {row["id"]: row for row in report["runs"]}
        for run_id in ("b0", "b1", "b2"):
            assert by_id[run_id]["grade"]["valid"] is False, (label, by_id[run_id])
            assert "reason" in by_id[run_id]["grade"], (label, by_id[run_id])
        assert report["selectedCondition"][TASK] is None, (
            label,
            report["selectedCondition"],
        )

print("ok")
`;

describe("P0-C agent-text harness safety", () => {
  it("rejects path traversal, symlink escapes and cleanup outside the run root", () => {
    expect(runPython(PATH_SCRIPT)).toBe("ok\n");
  }, 60_000);

  it("uses minimal environments and enforces output, time and memory limits", () => {
    expect(runPython(SUBPROCESS_SCRIPT).trimEnd().endsWith("ok")).toBe(true);
  }, 60_000);

  it("returns structured per-run failures for malformed records and bounds audit git calls", () => {
    expect(runPython(MALFORMED_SCRIPT).trimEnd().endsWith("ok")).toBe(true);
  }, 60_000);

  it("flags sibling-tree reads and records single-file search output evidence", () => {
    expect(runPython(AUDIT_EVIDENCE_SCRIPT).trimEnd().endsWith("ok")).toBe(
      true
    );
  }, 60_000);

  it("records absolute in-run reads and flags shared-prefix sibling paths", () => {
    expect(runPython(AUDIT_PATH_SCRIPT).trimEnd().endsWith("ok")).toBe(true);
  }, 60_000);

  it("rejects non-boolean and non-finite audit grade records", () => {
    expect(runPython(AUDIT_GRADE_SCRIPT).trimEnd().endsWith("ok")).toBe(true);
  }, 60_000);
});
