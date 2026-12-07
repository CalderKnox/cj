import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseArgs, runCli } from "../src/cli.js";

function makeIo() {
  const stdout = [];
  const stderr = [];

  return {
    stdout: { write: (chunk) => stdout.push(chunk) },
    stderr: { write: (chunk) => stderr.push(chunk) },
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

describe(parseArgs, () => {
  it("parses input, output and options", () => {
    expect(
      parseArgs([
        "in.js",
        "-o",
        "out.js",
        "--jsx",
        "--compact",
        "--max-passes",
        "3",
        "--decode-strings",
        "--max-rounds",
        "2",
      ])
    ).toEqual({
      input: "in.js",
      output: "out.js",
      options: {
        parserPlugins: ["jsx"],
        compact: true,
        maxPasses: 3,
        decodeStrings: true,
        maxRounds: 2,
      },
    });
  });

  it("parses --timer-horizon into closed-runtime limits", () => {
    expect(parseArgs(["in.js", "--timer-horizon", "600000"])).toEqual({
      input: "in.js",
      output: null,
      options: {
        parserPlugins: [],
        compact: false,
        limits: { maxTimerHorizonMs: 600_000 },
      },
    });
    expect(() => parseArgs(["in.js", "--timer-horizon", "0"])).toThrow(
      "positive integer"
    );
    expect(() => parseArgs(["in.js", "--timer-horizon"])).toThrow(
      "positive integer"
    );
  });

  it("rejects --timer-horizon under --analyze", () => {
    expect(() =>
      parseArgs(["in.js", "--analyze", "--timer-horizon", "5000"])
    ).toThrow("--analyze cannot be combined with --timer-horizon");
  });

  it("returns help without performing IO", () => {
    expect(parseArgs(["--help"])).toEqual({ help: true });
  });

  it("parses the explicit fast path and rejects mixing it with verified modes", () => {
    expect(parseArgs(["in.js", "--deobfuscate"]).options.deobfuscate).toBe(
      true
    );
    expect(() => parseArgs(["in.js", "--deobfuscate", "--clean"])).toThrow(
      /mutually exclusive/
    );
    expect(() =>
      parseArgs(["in.js", "--deobfuscate", "--audit", "a.json"])
    ).toThrow(/--audit/);
  });

  it("throws on invalid arguments", () => {
    expect(() => parseArgs([])).toThrow("Missing input file");
    expect(() => parseArgs(["a.js", "--nope"])).toThrow("Unknown option");
    expect(() => parseArgs(["a.js", "--max-passes", "0"])).toThrow(
      "positive integer"
    );
    expect(() => parseArgs(["a.js", "--sandbox-timeout", "0"])).toThrow(
      "positive integer"
    );
  });
});

describe(runCli, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-"));
  const inputPath = path.join(directory, "input.js");
  const outputPath = path.join(directory, "output.js");

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("runs clean by default and preserves the completion value", async () => {
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf-8");

    const io = makeIo();
    await expect(runCli([inputPath], io)).resolves.toBe(0);
    expect(io.stdoutText().replaceAll(/\s+/g, " ").trim()).toBe(
      "var a; a = 1;"
    );
    expect(io.stderrText()).toBe("");
  });

  it("writes the default-clean audit manifest when requested", async () => {
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf-8");
    const auditPath = path.join(directory, "default.audit.json");

    const io = makeIo();
    await expect(runCli([inputPath, "--audit", auditPath], io)).resolves.toBe(
      0
    );
    const audit = JSON.parse(fs.readFileSync(auditPath, "utf-8"));
    expect(audit.mode).toBe("clean");
    expect(audit.status).toBe("verified");
  }, 30_000);

  it("runs the fast deobfuscate path when explicitly requested", async () => {
    fs.writeFileSync(inputPath, "var a; a = 0x10;", "utf-8");

    const io = makeIo();
    await expect(runCli([inputPath, "--deobfuscate"], io)).resolves.toBe(0);
    expect(io.stdoutText().replaceAll(/\s+/g, " ").trim()).toBe(
      "var a; a = 16;"
    );
  });

  it("writes to an output file when requested", async () => {
    fs.writeFileSync(inputPath, "let b; b = 2;", "utf-8");

    const io = makeIo();
    await expect(runCli([inputPath, "-o", outputPath], io)).resolves.toBe(0);
    expect(io.stdoutText()).toBe("");
    expect(
      fs.readFileSync(outputPath, "utf-8").replaceAll(/\s+/g, " ").trim()
    ).toBe("let b; b = 2;");
  }, 30_000);

  it("drains long-delay timers under the default --timer-horizon", async () => {
    const longInput = path.join(directory, "long-timer.js");
    const longOutput = path.join(directory, "long-timer.out.js");
    const longAudit = path.join(directory, "long-timer.audit.json");
    fs.writeFileSync(
      longInput,
      '(function () { var unused; return 7; })(); setTimeout(function () { console.log("late"); }, 5000);',
      "utf-8"
    );

    const io = makeIo();
    await expect(
      runCli([longInput, "-o", longOutput, "--audit", longAudit], io)
    ).resolves.toBe(0);

    const audit = JSON.parse(fs.readFileSync(longAudit, "utf-8"));
    expect(audit.status).toBe("verified");
    expect(audit.equivalence.status).toBe("equivalent");
    expect(audit.equivalence.original.truncated).toBe(false);
    expect(audit.equivalence.restored.truncated).toBe(false);
  }, 30_000);

  it("fails closed when --timer-horizon truncates the observation", async () => {
    const longInput = path.join(directory, "long-timer-small-horizon.js");
    const longOutput = path.join(directory, "long-timer-small-horizon.out.js");
    const longAudit = path.join(
      directory,
      "long-timer-small-horizon.audit.json"
    );
    fs.writeFileSync(
      longInput,
      '(function () { var unused; return 7; })(); setTimeout(function () { console.log("late"); }, 5000);',
      "utf-8"
    );

    const io = makeIo();
    await expect(
      runCli(
        [
          longInput,
          "-o",
          longOutput,
          "--audit",
          longAudit,
          "--timer-horizon",
          "1000",
        ],
        io
      )
    ).resolves.toBe(1);

    const audit = JSON.parse(fs.readFileSync(longAudit, "utf-8"));
    expect(audit.status).toBe("reverted");
    expect(audit.rejection.code).toBe("behavior-mismatch");
    expect(audit.equivalence.status).toBe("inconclusive");
    expect(audit.equivalence.original.truncated).toBe(true);
  }, 30_000);

  it("returns exit code 1 when the input cannot be read", async () => {
    const io = makeIo();
    await expect(
      runCli([path.join(directory, "missing.js")], io)
    ).resolves.toBe(1);
    expect(io.stderrText()).toContain("cannot read");
  });

  it("returns exit code 1 on invalid options", async () => {
    const io = makeIo();
    await expect(runCli([inputPath, "--nope"], io)).resolves.toBe(1);
    expect(io.stderrText()).toContain("Unknown option");
  });
});

describe("sandbox option compatibility", () => {
  it("accepts --clean --sandbox", () => {
    expect(parseArgs(["in.js", "--clean", "--sandbox"]).options).toMatchObject({
      clean: true,
      sandbox: true,
    });
  });

  it("rejects --sandbox with verified rebuild modes", () => {
    for (const mode of ["--rebuild", "--restore"]) {
      expect(() => parseArgs(["in.js", mode, "--sandbox"])).toThrow(
        /semantics-changing/
      );
    }
  });

  it("rejects --decode-strings on verified clean", () => {
    expect(() => parseArgs(["in.js", "--clean", "--decode-strings"])).toThrow(
      /semantics-changing/
    );
  });
});

describe("verified reduction option compatibility", () => {
  it("accepts --reduce on restore and clean paths", () => {
    expect(
      parseArgs([
        "in.js",
        "--restore",
        "--reduce",
        "--reduce-candidates",
        "5",
        "--reduce-rounds",
        "2",
      ]).options
    ).toMatchObject({
      restore: true,
      reduce: true,
      reduction: { maxCandidates: 5, maxRounds: 2 },
    });

    expect(
      parseArgs(["in.js", "--clean", "--sandbox", "--reduce"]).options
    ).toMatchObject({
      clean: true,
      sandbox: true,
      reduce: true,
    });
  });

  it("rejects --reduce on non-executing modes", () => {
    for (const mode of ["--rebuild", "--deobfuscate", "--analyze"]) {
      expect(() => parseArgs(["in.js", mode, "--reduce"])).toThrow(/--reduce/);
    }
  });

  it("requires --reduce for reduction budget options", () => {
    expect(() =>
      parseArgs(["in.js", "--clean", "--reduce-candidates", "5"])
    ).toThrow(/require --reduce/);
  });

  it("accepts --option=value and rejects a flag as a value", () => {
    const parsed = parseArgs(["in.js", "--output=out.js", "--max-passes=3"]);
    const analyzed = parseArgs([
      "in.js",
      "--analyze",
      "--analyses=dataflow,taint",
    ]);

    expect(parsed.output).toBe("out.js");
    expect(parsed.options.maxPasses).toBe(3);
    expect(analyzed.options.analyses).toEqual(["dataflow", "taint"]);
    expect(() => parseArgs(["in.js", "--output", "--compact"])).toThrow(
      /--output requires/
    );
  });
});

describe("runCli output-path safety", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-safety-"));

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("refuses to overwrite the input file via --audit", async () => {
    const inputPath = path.join(directory, "audit-target.js");
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf-8");
    const before = fs.readFileSync(inputPath, "utf-8");

    const io = makeIo();
    await expect(runCli([inputPath, "--audit", inputPath], io)).resolves.toBe(
      1
    );

    expect(io.stderrText()).toMatch(/input file/);
    expect(fs.readFileSync(inputPath, "utf-8")).toBe(before);
  });

  it("refuses to overwrite the input file via --analyze -o", async () => {
    const inputPath = path.join(directory, "analyze-target.js");
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf-8");
    const before = fs.readFileSync(inputPath, "utf-8");

    const io = makeIo();
    await expect(
      runCli([inputPath, "--analyze", "-o", inputPath], io)
    ).resolves.toBe(1);

    expect(fs.readFileSync(inputPath, "utf-8")).toBe(before);
  });

  it("rejects non-UTF-8 input instead of silently replacing bytes", async () => {
    const inputPath = path.join(directory, "invalid-utf8.js");
    fs.writeFileSync(inputPath, Buffer.from([0x76, 0x61, 0x72, 0xff, 0xfe]));

    const io = makeIo();
    await expect(runCli([inputPath], io)).resolves.toBe(1);

    expect(io.stderrText()).toMatch(/not valid UTF-8/);
  });
});
