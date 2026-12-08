import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { parseArgs, runCli } from "../../src/cli.js";
import * as engine from "../../src/engine/index.js";
import { engineCounters } from "../../src/engine/sandbox.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-analyze-facts-"));

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function io() {
  let stdout = "";
  let stderr = "";

  return {
    stdout: { write: (chunk) => (stdout += chunk) },
    stderr: { write: (chunk) => (stderr += chunk) },
    stdoutText: () => stdout,
    stderrText: () => stderr,
  };
}

describe("--analyze read-only contract", () => {
  it("returns a report without executing input or changing the file", async () => {
    const input = path.join(directory, "observable.js");
    const code = [
      'console.log("EXECUTED");',
      "globalThis.answer = 42;",
      "function f(p){if(p){return 1}return 2}",
    ].join("\n");

    fs.writeFileSync(input, code);
    const traceFile = path.join(directory, "trace.json");
    fs.writeFileSync(
      traceFile,
      JSON.stringify({ calls: [], branches: [], values: [], taint: [] })
    );
    const before = fs.readFileSync(input);
    const creationsBefore = engineCounters.sandboxCreations;
    const sandbox = vi.spyOn(engine, "createSandbox");
    const streams = io();

    try {
      const exitCode = await runCli(
        [input, "--analyze", "--insight", "--trace", traceFile],
        streams
      );

      expect(exitCode).toBe(0);
      expect(sandbox).not.toHaveBeenCalled();
      expect(engineCounters.sandboxCreations).toBe(creationsBefore);
      expect(fs.readFileSync(input).equals(before)).toBe(true);
      expect(streams.stderrText()).toBe("");

      const report = JSON.parse(streams.stdoutText());
      expect(report.engine).toBe("cj-insight");
      expect(streams.stdoutText()).not.toContain("EXECUTED");
    } finally {
      sandbox.mockRestore();
    }
  });

  it("rejects execution flags at parse time", () => {
    expect(() => parseArgs(["in.js", "--analyze", "--runtime-trace"])).toThrow(
      /require --restore or --clean/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--fuzz"])).toThrow(
      /require --restore or --clean/
    );
  });

  it("is deterministic across two runs", async () => {
    const input = path.join(directory, "deterministic.js");
    fs.writeFileSync(input, "function f(p){return p+1}\nf(1);\n");

    const first = io();
    const second = io();

    await expect(runCli([input, "--analyze"], first)).resolves.toBe(0);
    await expect(runCli([input, "--analyze"], second)).resolves.toBe(0);
    expect(first.stdoutText()).toBe(second.stdoutText());
  });
});
