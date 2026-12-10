import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseArgs, runCli } from "cj/cli.js";
import { afterAll, describe, expect, it } from "vitest";

function makeIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    stdout: { write: (chunk: string) => stdout.push(chunk) },
    stderr: { write: (chunk: string) => stderr.push(chunk) },
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-rebuild-cli-"));
const inputPath = path.join(directory, "input.js");
const outputPath = path.join(directory, "output.js");
const auditPath = path.join(directory, "audit.json");

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("rebuild CLI", () => {
  it("parses --rebuild and --audit", () => {
    const parsed = parseArgs(["in.js", "--rebuild", "--audit", "audit.json"]);

    if ("help" in parsed) {
      throw new Error("expected a parsed command, got help");
    }

    expect(parsed.mode).toBe("rebuild");
    expect(parsed.verification.auditPath).toBe("audit.json");
  });

  it("rebuilds to stdout and does not claim success on rejection", async () => {
    fs.writeFileSync(
      inputPath,
      "(function () { var unused; return 1; })();",
      "utf-8"
    );

    const io = makeIo();
    await expect(runCli([inputPath, "--rebuild"], io)).resolves.toBe(0);
    const output = io.stdoutText().replaceAll(/\s+/g, " ").trim();
    expect(output).toBe("(() => { return 1; })();");
    expect(io.stderrText()).toBe("");
  });

  it("writes the audit manifest", async () => {
    fs.writeFileSync(
      inputPath,
      "(function () { var unused; return 1; })();",
      "utf-8"
    );

    const io = makeIo();
    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
        io
      )
    ).resolves.toBe(0);

    const audit = JSON.parse(fs.readFileSync(auditPath, "utf-8"));
    expect(audit.schemaVersion).toBe(1);
    expect(audit.status).toBe("verified");
    expect(audit.transforms.deadBindingRemoval).toBe(1);
    expect(fs.readFileSync(outputPath, "utf-8")).not.toContain("unused");
  });

  it("rejects semantics-changing options on the rebuild path", async () => {
    fs.writeFileSync(inputPath, "1;", "utf-8");

    const io = makeIo();
    await expect(
      runCli([inputPath, "--rebuild", "--decode-strings"], io)
    ).resolves.toBe(1);
    expect(io.stderrText()).toMatch(/semantics/i);
  });
});
