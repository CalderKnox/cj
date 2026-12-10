import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseArgs, runCli } from "cj/cli.js";
import { afterAll, describe, expect, it } from "vitest";

/** 参数解析成功路径：测试只会用合法参数调用，help 分支不在此列。 */
function parsedModel(argv: readonly string[]) {
  const parsed = parseArgs(argv);

  if ("help" in parsed) {
    throw new Error("expected a parsed CLI model, not a help request");
  }

  return parsed;
}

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

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-restore-cli-"));
const inputPath = path.join(directory, "input.js");
const outputPath = path.join(directory, "output.js");
const auditPath = path.join(directory, "audit.json");

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("restore CLI", () => {
  it("parses --restore and --replays", () => {
    const parsed = parsedModel([
      "in.js",
      "--restore",
      "--replays",
      "3",
      "--audit",
      "a.json",
    ]);

    expect(parsed.mode).toBe("restore");
    expect(parsed.verification.replays).toBe(3);
    expect(parsed.verification.auditPath).toBe("a.json");
  });

  it("allows --audit on the default clean path and rejects mixing modes", () => {
    const parsed = parsedModel(["in.js", "--audit", "a.json"]);
    expect(parsed.mode).toBe("clean");
    expect(parsed.verification.auditPath).toBe("a.json");
    expect(() =>
      parseArgs(["in.js", "--deobfuscate", "--audit", "a.json"])
    ).toThrow(/--audit/);
    expect(() => parseArgs(["in.js", "--restore", "--rebuild"])).toThrow(
      /mutually exclusive/
    );
    expect(() => parseArgs(["in.js", "--restore", "--replays", "0"])).toThrow(
      /positive integer/
    );
  });

  it("parses --clean and rejects mixing it with rebuild/restore", () => {
    const parsed = parsedModel([
      "in.js",
      "--clean",
      "--replays",
      "3",
      "--audit",
      "a.json",
    ]);

    expect(parsed.mode).toBe("clean");
    expect(parsed.verification.replays).toBe(3);
    expect(() => parseArgs(["in.js", "--clean", "--restore"])).toThrow(
      /mutually exclusive/
    );
    expect(() => parseArgs(["in.js", "--clean", "--rebuild"])).toThrow(
      /mutually exclusive/
    );
  });

  it("writes restored code and an audit manifest", async () => {
    fs.writeFileSync(
      inputPath,
      "(function () { var unused; return 7; })();",
      "utf-8"
    );

    const io = makeIo();
    await expect(
      runCli(
        [
          inputPath,
          "--restore",
          "--replays",
          "1",
          "-o",
          outputPath,
          "--audit",
          auditPath,
        ],
        io
      )
    ).resolves.toBe(0);

    expect(io.stderrText()).toBe("");
    expect(fs.readFileSync(outputPath, "utf-8")).not.toContain("unused");

    const audit = JSON.parse(fs.readFileSync(auditPath, "utf-8"));
    expect(audit.status).toBe("verified");
    expect(audit.tool).toBe("cj-restore");
    expect(audit.equivalence.status).toBe("equivalent");
    expect(audit.runtime.runtime).toBe("quickjs");
  });

  it("rejects semantics-changing options on the restore path", async () => {
    fs.writeFileSync(inputPath, "1;", "utf-8");

    const io = makeIo();
    await expect(
      runCli([inputPath, "--restore", "--sandbox"], io)
    ).resolves.toBe(1);
    expect(io.stderrText()).toMatch(/sandbox|execute/i);

    await expect(
      runCli([inputPath, "--restore", "--decode-strings"], io)
    ).resolves.toBe(1);
    expect(io.stderrText()).toMatch(/semantics/i);
  });

  it("runs --clean with enforced verification and records overrides", async () => {
    const cleanInput = path.join(directory, "clean-input.js");
    const cleanOutput = path.join(directory, "clean-output.js");
    const cleanAudit = path.join(directory, "clean-audit.json");
    fs.writeFileSync(
      cleanInput,
      "(function () { var unused; return 7; })();",
      "utf-8"
    );

    const io = makeIo();
    await expect(
      runCli(
        [
          cleanInput,
          "--clean",
          "--replays",
          "1",
          "--no-strict",
          "-o",
          cleanOutput,
          "--audit",
          cleanAudit,
        ],
        io
      )
    ).resolves.toBe(0);

    const audit = JSON.parse(fs.readFileSync(cleanAudit, "utf-8"));
    expect(audit.mode).toBe("clean");
    expect(audit.status).toBe("verified");
    expect(audit.clean.replays).toBe(2);
    expect(audit.clean.strict).toBe(true);
    expect(audit.clean.overrides).toContainEqual({
      option: "replays",
      requested: 1,
      applied: 2,
    });
    expect(audit.clean.overrides).toContainEqual({
      option: "strict",
      requested: false,
      applied: true,
    });
    expect(audit.clean.lint.status).toBe("pass");
    expect(audit.clean.lint.introduced).toEqual([]);
    expect(fs.readFileSync(cleanOutput, "utf-8")).not.toContain("unused");
  });

  it("allows sandbox on clean but rejects other semantics-changing options", async () => {
    fs.writeFileSync(inputPath, "1;", "utf-8");

    const io = makeIo();
    await expect(runCli([inputPath, "--clean", "--sandbox"], io)).resolves.toBe(
      0
    );
    await expect(
      runCli([inputPath, "--clean", "--decode-strings"], io)
    ).resolves.toBe(1);
  });

  it("fails closed on unparseable input and writes no output file", async () => {
    const badInput = path.join(directory, "bad.js");
    const badOutput = path.join(directory, "bad.out.js");
    const badAudit = path.join(directory, "bad.audit.json");
    fs.writeFileSync(badInput, "var = ;", "utf-8");

    const io = makeIo();
    await expect(
      runCli([badInput, "--restore", "-o", badOutput, "--audit", badAudit], io)
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("restore reverted");
    expect(fs.existsSync(badOutput)).toBe(false);

    const audit = JSON.parse(fs.readFileSync(badAudit, "utf-8"));
    expect(audit.status).toBe("reverted");
    expect(audit.rejection.check).toBe("parse");
  });

  it("writes an unverified --no-strict result and warns instead of failing", async () => {
    const moduleInput = path.join(directory, "module-input.js");
    const moduleOutput = path.join(directory, "module-output.js");
    fs.writeFileSync(moduleInput, "export const value = 0x10;\n", "utf-8");

    const io = makeIo();
    await expect(
      runCli([moduleInput, "--restore", "--no-strict", "-o", moduleOutput], io)
    ).resolves.toBe(0);

    expect(io.stderrText()).toMatch(/warning/);
    expect(io.stderrText()).toMatch(/unverified/);
    expect(fs.existsSync(moduleOutput)).toBe(true);
    expect(fs.readFileSync(moduleOutput, "utf-8")).not.toBe("");
  });

  it("fails closed on a reverted --clean run and writes no output file", async () => {
    const moduleInput = path.join(directory, "clean-module.js");
    const moduleOutput = path.join(directory, "clean-module.out.js");
    const moduleAudit = path.join(directory, "clean-module.audit.json");
    fs.writeFileSync(moduleInput, "export const value = 0x10;\n", "utf-8");

    const io = makeIo();
    await expect(
      runCli(
        [moduleInput, "--clean", "-o", moduleOutput, "--audit", moduleAudit],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("clean reverted");
    expect(fs.existsSync(moduleOutput)).toBe(false);

    const audit = JSON.parse(fs.readFileSync(moduleAudit, "utf-8"));
    expect(audit.status).toBe("reverted");
    expect(audit.mode).toBe("clean");
    expect(audit.equivalence).toMatchObject({
      status: "skipped",
      reason: "module-source-not-executable",
    });
  });

  it("ignores --no-strict on the clean path and records the override", async () => {
    const moduleInput = path.join(directory, "clean-strict-module.js");
    const moduleOutput = path.join(directory, "clean-strict-module.out.js");
    const moduleAudit = path.join(directory, "clean-strict-module.audit.json");
    fs.writeFileSync(moduleInput, "export const value = 0x10;\n", "utf-8");

    const io = makeIo();
    await expect(
      runCli(
        [
          moduleInput,
          "--clean",
          "--no-strict",
          "--replays",
          "1",
          "-o",
          moduleOutput,
          "--audit",
          moduleAudit,
        ],
        io
      )
    ).resolves.toBe(1);

    // A non-strict clean would have kept the unverified candidate; the clean
    // path must still revert because strict/verify/replays are enforced.
    expect(fs.existsSync(moduleOutput)).toBe(false);

    const audit = JSON.parse(fs.readFileSync(moduleAudit, "utf-8"));
    expect(audit.status).toBe("reverted");
    expect(audit.clean.strict).toBe(true);
    expect(audit.clean.replays).toBe(2);
    expect(audit.clean.overrides).toEqual(
      expect.arrayContaining([
        { option: "strict", requested: false, applied: true },
        { option: "replays", requested: 1, applied: 2 },
      ])
    );
  });
});
