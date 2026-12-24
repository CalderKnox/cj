import { spawnSync } from "node:child_process";

import { expect, it } from "vitest";

it("flags reads from the original checkout while allowing reads from the run", () => {
  const script = `
import importlib.util
import json
from pathlib import Path
import shutil
import sys
import tempfile

source = Path(sys.argv[1]) / "packages/verification/src/agent-text/audit.py"
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp).resolve() / "original"
    audit_file = root / "packages/verification/src/agent-text/audit.py"
    audit_file.parent.mkdir(parents=True)
    shutil.copyfile(source, audit_file)
    # Force ordinary in-tree cache placement even on platforms with a default prefix.
    sys.pycache_prefix = None
    spec = importlib.util.spec_from_file_location("audit", audit_file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    repo = Path(temp).parent / "unrelated-run" / "run"
    transcript = Path(temp) / "events.jsonl"
    commands = [
        f"cat {repo}/docs/guide.md",
        f"cat {root}/docs/guide.md",
        f"cat {root}/packages/cj/src/cli/options.ts",
        f"git -C {root} show HEAD",
    ]
    events = [{"type": "item.completed", "item": {"type": "command_execution", "command": command, "exit_code": 0, "aggregated_output": "content"}} for command in commands]
    transcript.write_text("\\n".join(json.dumps(event) for event in events))
    result = module.audit(repo, {}, transcript, set())
    print(json.dumps({"commands": commands, "suspicious": result["suspiciousCommands"], "bytecode": list(str(p) for p in root.rglob("*.pyc"))}))
`;
  // oxlint-disable-next-line sonarjs/no-os-command-from-path -- local test invokes the Python interpreter used by the audit tooling
  const result = spawnSync("python3", ["-B", "-c", script, process.cwd()], {
    encoding: "utf8",
  });

  expect(result.status, result.stderr).toBe(0);

  const output: {
    bytecode: string[];
    commands: string[];
    suspicious: string[];
  } = JSON.parse(result.stdout);

  expect(output.suspicious).toEqual(output.commands.slice(1));
  expect(output.bytecode).toEqual([]);
});
