import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseArgs, runCli } from "cj/cli.js";
import { afterAll, describe, expect, it } from "vitest";

function makeIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    stdout: {
      write: (chunk: string) => {
        stdout.push(chunk);
      },
    },
    stderr: {
      write: (chunk: string) => {
        stderr.push(chunk);
      },
    },
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

/** Parse arguments that are known to produce a normalized CLI model. */
function parseModel(argv: string[]) {
  const parsed = parseArgs(argv);

  if ("help" in parsed) {
    throw new Error("expected a parsed CLI model, got a help request");
  }

  return parsed;
}

describe(parseArgs, () => {
  it("parses input, output and options into the normalized model", () => {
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
    ).toMatchObject({
      input: "in.js",
      output: "out.js",
      mode: "deobfuscate",
      parser: { plugins: ["jsx"], sourceType: "unambiguous" },
      format: { compact: true },
      engine: { maxPasses: 3, maxRounds: 2 },
      transform: { decodeStrings: true },
    });
  });

  it("parses --timer-horizon into the normalized engine budget", () => {
    expect(parseArgs(["in.js", "--timer-horizon", "600000"])).toMatchObject({
      input: "in.js",
      output: null,
      mode: "clean",
      engine: { timerHorizonMs: 600_000 },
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
    expect(parseModel(["in.js", "--deobfuscate"]).mode).toBe("deobfuscate");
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

  it("preserves a UTF-8 BOM in verified source hashes", async () => {
    const source = "var a = 1;\n";
    const bomSource = `\uFEFF${source}`;
    fs.writeFileSync(inputPath, Buffer.from(bomSource, "utf8"));

    for (const [index, mode] of [
      "--rebuild",
      "--restore",
      "--clean",
    ].entries()) {
      const auditPath = path.join(directory, `bom-${index}.audit.json`);
      const io = makeIo();

      await expect(
        runCli([inputPath, mode, "--audit", auditPath], io)
      ).resolves.toBe(0);

      const audit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
      const expectedHash = createHash("sha256")
        .update(Buffer.from(bomSource, "utf8"))
        .digest("hex");
      const strippedHash = createHash("sha256")
        .update(Buffer.from(source, "utf8"))
        .digest("hex");

      expect(audit.inputHash).toBe(
        "5be44b8a6ebfe23d3ad5ec113339f9e9785c39f2b9670f6f77ca5c74c0091315"
      );
      expect(audit.inputHash).toBe(expectedHash);
      expect(audit.inputHash).not.toBe(strippedHash);
    }
  }, 30_000);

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

  it("writes to an inline --output=<file> value", async () => {
    fs.writeFileSync(inputPath, "var c; c = 3;", "utf-8");
    const inlineOutput = path.join(directory, "inline-output.js");
    const io = makeIo();

    await expect(
      runCli([inputPath, "--deobfuscate", `--output=${inlineOutput}`], io)
    ).resolves.toBe(0);
    expect(io.stdoutText()).toBe("");
    expect(
      fs.readFileSync(inlineOutput, "utf-8").replaceAll(/\s+/g, " ").trim()
    ).toBe("var c; c = 3;");
  });

  it("rejects empty path values instead of silently ignoring them", async () => {
    fs.writeFileSync(inputPath, "var d; d = 4;", "utf-8");

    const emptyOutput = makeIo();

    await expect(
      runCli([inputPath, "--deobfuscate", "--output="], emptyOutput)
    ).resolves.toBe(1);
    expect(emptyOutput.stdoutText()).toBe("");
    expect(emptyOutput.stderrText()).toContain("--output requires a file path");

    const emptyAudit = makeIo();

    await expect(runCli([inputPath, "--audit="], emptyAudit)).resolves.toBe(1);
    expect(emptyAudit.stderrText()).toContain("--audit requires a file path");
  });

  it("rejects coerced numeric values with exit code 1", async () => {
    const io = makeIo();

    await expect(runCli(["in.js", "--max-passes", "0x10"], io)).resolves.toBe(
      1
    );
    expect(io.stderrText()).toContain("positive integer");
  });

  it("accepts -- to end options and rejects options placed after it", async () => {
    fs.writeFileSync(inputPath, "var e; e = 5;", "utf-8");

    const io = makeIo();

    await expect(runCli(["--deobfuscate", "--", inputPath], io)).resolves.toBe(
      0
    );
    expect(io.stdoutText().replaceAll(/\s+/g, " ").trim()).toBe(
      "var e; e = 5;"
    );
    expect(io.stderrText()).toBe("");

    const refusal = makeIo();

    await expect(
      runCli(["--", inputPath, "--deobfuscate"], refusal)
    ).resolves.toBe(1);
    expect(refusal.stdoutText()).toBe("");
    expect(refusal.stderrText()).toContain(
      "Unexpected argument: --deobfuscate"
    );
  });

  it("rejects duplicate value options without touching outputs", async () => {
    fs.writeFileSync(inputPath, "var f; f = 6;", "utf-8");
    const duplicateOutput = path.join(directory, "duplicate-output.js");
    fs.writeFileSync(duplicateOutput, "sentinel", "utf-8");

    const io = makeIo();

    await expect(
      runCli(
        [
          inputPath,
          "--deobfuscate",
          "-o",
          duplicateOutput,
          "--output",
          duplicateOutput,
        ],
        io
      )
    ).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("duplicate option");
    expect(fs.readFileSync(duplicateOutput, "utf-8")).toBe("sentinel");
  });

  it("rejects a leading empty positional argument", async () => {
    fs.writeFileSync(inputPath, "var g; g = 7;", "utf-8");

    const io = makeIo();

    await expect(runCli(["", inputPath], io)).resolves.toBe(1);
    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("Missing input file");
  });
});

describe("sandbox option compatibility", () => {
  it("accepts --clean --sandbox", () => {
    expect(parseArgs(["in.js", "--clean", "--sandbox"])).toMatchObject({
      mode: "clean",
      sandbox: { enabled: true },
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
      ])
    ).toMatchObject({
      mode: "restore",
      reduction: { enabled: true, maxCandidates: 5, maxRounds: 2 },
    });

    expect(
      parseArgs(["in.js", "--clean", "--sandbox", "--reduce"])
    ).toMatchObject({
      mode: "clean",
      sandbox: { enabled: true },
      reduction: { enabled: true },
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
    const parsed = parseModel(["in.js", "--output=out.js", "--max-passes=3"]);
    const analyzed = parseModel([
      "in.js",
      "--analyze",
      "--analyses=dataflow,taint",
    ]);

    expect(parsed.output).toBe("out.js");
    expect(parsed.engine.maxPasses).toBe(3);
    expect(analyzed.analysis.layers).toEqual(["dataflow", "taint"]);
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

  it("refuses symlink and hardlink aliases of the input for outputs", async () => {
    const inputPath = path.join(directory, "alias-input.js");
    const symlinkOutput = path.join(directory, "alias-symlink.js");
    const hardlinkOutput = path.join(directory, "alias-hardlink.js");
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf-8");

    try {
      fs.symlinkSync(inputPath, symlinkOutput);
    } catch {
      return;
    }

    const symlinkIo = makeIo();

    await expect(
      runCli([inputPath, "--deobfuscate", "-o", symlinkOutput], symlinkIo)
    ).resolves.toBe(1);
    expect(symlinkIo.stderrText()).toMatch(/input file/);
    expect(fs.readFileSync(inputPath, "utf-8")).toBe("var a; a = 1;");

    try {
      fs.linkSync(inputPath, hardlinkOutput);
    } catch {
      return;
    }

    const hardlinkIo = makeIo();

    await expect(
      runCli([inputPath, "--rebuild", "-o", hardlinkOutput], hardlinkIo)
    ).resolves.toBe(1);
    expect(hardlinkIo.stderrText()).toMatch(/input file/);
    expect(fs.readFileSync(inputPath, "utf-8")).toBe("var a; a = 1;");
  });

  it("refuses case-only collisions across non-existent output and audit paths", async () => {
    const inputPath = path.join(directory, "case-input.js");
    const variantInput = path.join(directory, "CASE-INPUT.JS");
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf-8");

    const inputStat = fs.statSync(inputPath);
    let caseInsensitive = false;

    try {
      const variantStat = fs.statSync(variantInput);

      caseInsensitive =
        variantStat.dev === inputStat.dev && variantStat.ino === inputStat.ino;
    } catch {
      caseInsensitive = false;
    }

    if (!caseInsensitive) {
      return;
    }

    const inputIo = makeIo();

    await expect(
      runCli([inputPath, "--deobfuscate", "-o", variantInput], inputIo)
    ).resolves.toBe(1);
    expect(inputIo.stderrText()).toMatch(/input file/);
    expect(fs.readFileSync(inputPath, "utf-8")).toBe("var a; a = 1;");

    const output = path.join(directory, "missing-case-out.js");
    const audit = path.join(directory, "MISSING-CASE-OUT.JS");
    const pairIo = makeIo();

    await expect(
      runCli([inputPath, "--rebuild", "-o", output, "--audit", audit], pairIo)
    ).resolves.toBe(1);
    expect(pairIo.stderrText()).toMatch(/same file/);
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.existsSync(audit)).toBe(false);
  });
});

describe("runCli stdout write failures", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-stdout-"));
  const inputPath = path.join(directory, "input.js");

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each(["--help", "--version", "--analyze", "--deobfuscate", "--rebuild"])(
    "fails closed when writing stdout for %s",
    async (flag) => {
      fs.writeFileSync(
        inputPath,
        "(function () { var unused; return 12; })();",
        "utf-8"
      );
      const stderr: string[] = [];
      const argv =
        flag === "--help" || flag === "--version" ? [flag] : [inputPath, flag];
      const io = {
        stdout: {
          write: () => {
            throw new Error("EPIPE: broken pipe");
          },
        },
        stderr: {
          write: (chunk: string) => {
            stderr.push(chunk);
          },
        },
      };

      await expect(runCli(argv, io)).resolves.toBe(1);
      expect(stderr.join("")).toContain("cannot write stdout");
      expect(stderr.join("")).toContain("EPIPE: broken pipe");
    }
  );

  it("returns exit code 1 when reporting the stdout failure also throws", async () => {
    const io = {
      stdout: {
        write: () => {
          throw new Error("EPIPE");
        },
      },
      stderr: {
        write: () => {
          throw new Error("stderr closed");
        },
      },
    };

    await expect(runCli(["--help"], io)).resolves.toBe(1);
  });
});

describe("runCli verified output/audit transaction", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-txn-"));
  const inputPath = path.join(directory, "input.js");

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("writes no audit when the output staging fails", async () => {
    fs.writeFileSync(
      inputPath,
      "(function () { var unused; return 8; })();",
      "utf-8"
    );
    const missingOutput = path.join(directory, "missing-dir", "output.js");
    const auditPath = path.join(directory, "staging-failure.audit.json");

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", missingOutput, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write");
    expect(fs.existsSync(missingOutput)).toBe(false);
    expect(fs.existsSync(auditPath)).toBe(false);
  });

  it("rolls back an existing audit when publishing the output fails", async () => {
    fs.writeFileSync(
      inputPath,
      "(function () { var unused; return 9; })();",
      "utf-8"
    );
    const blockedOutput = path.join(directory, "output-as-directory");
    fs.mkdirSync(blockedOutput, { recursive: true });
    const auditPath = path.join(directory, "rollback.audit.json");
    fs.writeFileSync(auditPath, "previous-audit", "utf-8");

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", blockedOutput, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write");
    expect(fs.statSync(blockedOutput).isDirectory()).toBe(true);
    expect(fs.readFileSync(auditPath, "utf-8")).toBe("previous-audit");
  });

  it("removes a newly published audit when publishing the output fails", async () => {
    fs.writeFileSync(
      inputPath,
      "(function () { var unused; return 10; })();",
      "utf-8"
    );
    const blockedOutput = path.join(directory, "output-as-directory-2");
    fs.mkdirSync(blockedOutput, { recursive: true });
    const auditPath = path.join(directory, "rollback-absent.audit.json");

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", blockedOutput, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write");
    expect(fs.existsSync(auditPath)).toBe(false);
  });

  it("preserves existing output and audit permissions without temp leftovers", async () => {
    const permDirectory = path.join(directory, "permissions");
    const permInput = path.join(permDirectory, "input.js");
    const permOutput = path.join(permDirectory, "output.js");
    const permAudit = path.join(permDirectory, "audit.json");
    fs.mkdirSync(permDirectory, { recursive: true });
    fs.writeFileSync(
      permInput,
      "(function () { var unused; return 11; })();",
      "utf-8"
    );
    fs.writeFileSync(permOutput, "previous-output", "utf-8");
    fs.writeFileSync(permAudit, "previous-audit", "utf-8");

    if (process.platform !== "win32") {
      fs.chmodSync(permOutput, 0o600);
      fs.chmodSync(permAudit, 0o640);
    }

    const io = makeIo();

    await expect(
      runCli(
        [permInput, "--rebuild", "-o", permOutput, "--audit", permAudit],
        io
      )
    ).resolves.toBe(0);

    expect(io.stderrText()).toBe("");
    expect(fs.readFileSync(permOutput, "utf-8")).not.toContain("unused");
    expect(JSON.parse(fs.readFileSync(permAudit, "utf-8")).status).toBe(
      "verified"
    );

    if (process.platform !== "win32") {
      expect(fs.statSync(permOutput).mode & 0o777).toBe(0o600);
      expect(fs.statSync(permAudit).mode & 0o777).toBe(0o640);
    }

    expect(fs.readdirSync(permDirectory).sort()).toEqual([
      "audit.json",
      "input.js",
      "output.js",
    ]);
  });
});
