import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockRejection {
  code?: unknown;
  message?: unknown;
  extra?: unknown;
  ""?: unknown;
}

interface MockAudit {
  status: string;
  rejection?: MockRejection | null;
  extra?: unknown;
  ""?: unknown;
  rounds?: unknown;
}

interface FsMockState {
  rejectBackup: boolean;
  existingPath: string | null;
  lstatErrorPath: string | null;
  failBackupRename: boolean;
  failRestoreRename: boolean;
}

interface MockState {
  audit: MockAudit;
  resultCode: unknown;
  analyzeResult: unknown;
  deobfuscateResult: unknown;
  calls: number;
}

type RestoreModule = typeof import("@cj/restore");
type DeobfuscateModule = typeof import("@cj/restore/deobfuscate.js");

const mockState: MockState = vi.hoisted(() => ({
  audit: { status: "verified", rejection: null },
  resultCode: null,
  analyzeResult: { engine: "test-analysis" },
  deobfuscateResult: "var a = 1;",
  calls: 0,
}));

const fsState: FsMockState = vi.hoisted(() => ({
  rejectBackup: false,
  existingPath: null,
  lstatErrorPath: null,
  failBackupRename: false,
  failRestoreRename: false,
}));

vi.mock(import("node:fs"), async (importOriginal) => {
  const actual = await importOriginal();
  const actualLstatSync = actual.lstatSync;
  const actualRenameSync = actual.renameSync;

  // SAFETY: wrapper preserves the real lstatSync signature.
  const lstatSync = ((
    target: Parameters<typeof actualLstatSync>[0],
    options?: Parameters<typeof actualLstatSync>[1]
  ) => {
    if (
      fsState.lstatErrorPath !== null &&
      typeof target === "string" &&
      target === fsState.lstatErrorPath
    ) {
      throw Object.assign(new Error("EACCES: permission denied"), {
        code: "EACCES",
      });
    }

    if (
      fsState.rejectBackup &&
      typeof target === "string" &&
      target.includes(".backup") &&
      fsState.existingPath !== null
    ) {
      return actualLstatSync(fsState.existingPath);
    }

    return options === undefined
      ? actualLstatSync(target)
      : actualLstatSync(target, options);
  }) as typeof actualLstatSync;

  // SAFETY: wrapper preserves the real renameSync signature.
  const renameSync = ((
    from: Parameters<typeof actualRenameSync>[0],
    to: Parameters<typeof actualRenameSync>[1]
  ) => {
    if (
      fsState.failBackupRename &&
      typeof from === "string" &&
      from.includes(".backup")
    ) {
      throw new Error("EIO: simulated backup rename failure");
    }

    if (
      fsState.failRestoreRename &&
      typeof from === "string" &&
      from.includes(".restore")
    ) {
      throw new Error("EIO: simulated restore rename failure");
    }

    return actualRenameSync(from, to);
  }) as typeof actualRenameSync;

  return {
    ...actual,
    default: actual.default,
    lstatSync,
    renameSync,
  };
});

vi.mock(import("@cj/restore"), () => {
  const verified = (code: string) => ({
    code: mockState.resultCode === null ? code : mockState.resultCode,
    changed: false,
    audit: mockState.audit,
  });

  return {
    // SAFETY: the CLI only dereferences analyzeProgram's return value through
    // toSerializable; serialization tests inject arbitrary mock values.
    analyzeProgram: vi.fn<RestoreModule["analyzeProgram"]>(
      () =>
        mockState.analyzeResult as ReturnType<RestoreModule["analyzeProgram"]>
    ),
    cleanBundle: vi.fn<RestoreModule["cleanBundle"]>(async (code: string) => {
      mockState.calls += 1;

      // SAFETY: CLI boundary fixtures provide only code and audit.
      return verified(code) as Awaited<
        ReturnType<RestoreModule["cleanBundle"]>
      >;
    }),
    rebuildBundle: vi.fn<RestoreModule["rebuildBundle"]>((code: string) => {
      mockState.calls += 1;

      // SAFETY: CLI boundary fixtures provide only code and audit.
      return verified(code) as ReturnType<RestoreModule["rebuildBundle"]>;
    }),
    restoreProgram: vi.fn<RestoreModule["restoreProgram"]>(
      async (code: string) => {
        mockState.calls += 1;

        // SAFETY: CLI boundary fixtures provide only code and audit.
        return verified(code) as Awaited<
          ReturnType<RestoreModule["restoreProgram"]>
        >;
      }
    ),
  };
});

vi.mock(import("@cj/restore/deobfuscate.js"), () => ({
  // SAFETY: serialization tests inject invalid non-string results on purpose.
  deobfuscateAsync: vi.fn<DeobfuscateModule["deobfuscateAsync"]>(
    async () => mockState.deobfuscateResult as string
  ),
}));

import { runCli, parseArgs } from "cj/cli.js";

import { makeIo } from "./fixture-io.js";

const roots: string[] = [];

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-wave7-"));

  roots.push(directory);

  return directory;
}

function createInput(directory: string, contents = "var a = 1;") {
  const inputPath = path.join(directory, "input.js");

  fs.writeFileSync(inputPath, contents, "utf-8");

  return inputPath;
}

function leftoverTempFiles(directory: string) {
  return fs
    .readdirSync(directory)
    .filter(
      (name) =>
        name.includes(".stage") ||
        name.includes(".backup") ||
        name.includes(".restore")
    );
}

beforeEach(() => {
  mockState.audit = { status: "verified", rejection: null };
  mockState.resultCode = null;
  mockState.analyzeResult = { engine: "test-analysis" };
  mockState.deobfuscateResult = "var a = 1;";
  mockState.calls = 0;
  fsState.rejectBackup = false;
  fsState.existingPath = null;
  fsState.lstatErrorPath = null;
  fsState.failBackupRename = false;
  fsState.failRestoreRename = false;
});

afterEach(() => {
  for (const directory of roots.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("JSON serialization failures", () => {
  it("fails closed when analyze report serialization yields no string", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    mockState.analyzeResult = undefined;
    const io = makeIo();

    await expect(runCli([inputPath, "--analyze"], io)).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("cannot serialize analysis report");
    expect(io.stderrText()).toContain("not JSON-serializable");
  });

  it("fails closed when deobfuscate emits a non-string result", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const outputPath = path.join(directory, "out.js");
    mockState.deobfuscateResult = undefined;
    const io = makeIo();

    await expect(
      runCli([inputPath, "--deobfuscate", "-o", outputPath], io)
    ).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("cannot serialize deobfuscate output");
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it("serializes BigInt audit values with the explicit n-suffix policy", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const outputPath = path.join(directory, "out.js");
    const auditPath = path.join(directory, "audit.json");
    mockState.audit = { status: "verified", rejection: null, rounds: 7n };
    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
        io
      )
    ).resolves.toBe(0);

    const audit = JSON.parse(fs.readFileSync(auditPath, "utf-8"));

    expect(audit.rounds).toBe("7n");
  });
});

describe("stream write failure handling", () => {
  it("fails closed on asynchronously rejected stdout writes", async () => {
    const stderr: string[] = [];

    await expect(
      runCli(["--help"], {
        stdout: {
          write: () => Promise.reject(new Error("EPIPE: async broken pipe")),
        },
        stderr: {
          write: (chunk: string) => {
            stderr.push(chunk);
          },
        },
      })
    ).resolves.toBe(1);

    expect(stderr.join("")).toContain("cannot write stdout");
    expect(stderr.join("")).toContain("EPIPE: async broken pipe");
  });

  it("handles Node writable stream errors without escaping runCli", async () => {
    const stderr: string[] = [];
    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(
          Object.assign(new Error("EPIPE: writable broken pipe"), {
            code: "EPIPE",
          })
        );
      },
    });

    await expect(
      runCli(["--help"], {
        stdout: failing,
        stderr: {
          write: (chunk: string) => {
            stderr.push(chunk);
          },
        },
      })
    ).resolves.toBe(1);

    // oxlint-disable-next-line promise/avoid-new -- wait one turn for async Node error events
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(stderr.join("")).toContain("cannot write stdout");
    expect(stderr.join("")).toContain("EPIPE: writable broken pipe");
  });

  it("handles event-emitter stream errors emitted asynchronously", async () => {
    const stderr: string[] = [];
    const listeners = new Map<string, (error: Error) => void>();
    const stream = {
      once(event: string, listener: (error: Error) => void) {
        listeners.set(event, listener);
      },
      removeListener(event: string, listener: (error: Error) => void) {
        if (listeners.get(event) === listener) {
          listeners.delete(event);
        }
      },
      write() {
        process.nextTick(() => {
          listeners.get("error")?.(new Error("EPIPE: event stream error"));
        });

        return true;
      },
    };

    await expect(
      runCli(["--help"], {
        stdout: stream,
        stderr: {
          write: (chunk: string) => {
            stderr.push(chunk);
          },
        },
      })
    ).resolves.toBe(1);

    expect(stderr.join("")).toContain("EPIPE: event stream error");
  });

  it("never rejects when both stdout and async stderr fail", async () => {
    await expect(
      runCli(["--help"], {
        stdout: {
          write: () => {
            throw new Error("EPIPE");
          },
        },
        stderr: {
          write: () => Promise.reject(new Error("stderr closed")),
        },
      })
    ).resolves.toBe(1);
  });
});

describe("audit validation and artifact ordering", () => {
  const invalidAudits: [string, MockAudit][] = [
    ["unknown status", { status: "pending", rejection: null }],
    [
      "contradictory verified rejection",
      {
        status: "verified",
        rejection: { code: "behavior-mismatch", message: "mismatch" },
      },
    ],
    ["reverted without rejection", { status: "reverted", rejection: null }],
    [
      "reverted with empty code",
      { status: "reverted", rejection: { code: "", message: "mismatch" } },
    ],
    [
      "reverted with non-string message",
      { status: "reverted", rejection: { code: "rejected", message: 42 } },
    ],
    [
      "rejection with unknown field",
      {
        status: "reverted",
        rejection: { code: "rejected", message: "mismatch", extra: true },
      },
    ],
    [
      "audit with unknown field",
      { status: "verified", rejection: null, extra: true },
    ],
    [
      "audit with an empty key before another unknown field",
      { status: "verified", "": 1, extra: true },
    ],
    [
      "rejection with an empty key",
      {
        status: "reverted",
        rejection: { code: "rejected", message: "mismatch", "": 1 },
      },
    ],
  ];

  it("publishes known audit and rejection fields in non-strict mode", async () => {
    const directory = tempDirectory();
    const input = createInput(directory);
    const auditPath = path.join(directory, "audit.json");
    mockState.audit = {
      status: "unverified",
      rejection: { code: "inconclusive", message: "insufficient evidence" },
    };

    await expect(
      runCli(
        [input, "--rebuild", "--no-strict", "--audit", auditPath],
        makeIo()
      )
    ).resolves.toBe(0);
    expect(JSON.parse(fs.readFileSync(auditPath, "utf-8"))).toEqual(
      mockState.audit
    );
  });

  it.each(invalidAudits)(
    "rejects %s before writing audit or output",
    async (_label, audit) => {
      const directory = tempDirectory();
      const inputPath = createInput(directory);
      const outputPath = path.join(directory, "out.js");
      const auditPath = path.join(directory, "audit.json");

      fs.writeFileSync(auditPath, "previous-audit", "utf-8");
      mockState.audit = audit;
      const io = makeIo();

      await expect(
        runCli(
          [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
          io
        )
      ).resolves.toBe(1);

      expect(fs.readFileSync(auditPath, "utf-8")).toBe("previous-audit");
      expect(fs.existsSync(outputPath)).toBe(false);
      expect(io.stderrText()).not.toBe("");
      expect(leftoverTempFiles(directory)).toEqual([]);
    }
  );

  it("does not publish a verified audit when stdout fails", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const auditPath = path.join(directory, "audit.json");
    const io = {
      stdout: {
        write: () => {
          throw new Error("EPIPE: stdout failure");
        },
      },
      stderr: {
        write: () => Promise.reject(new Error("stderr failure")),
      },
    };

    await expect(
      runCli([inputPath, "--rebuild", "--audit", auditPath], io)
    ).resolves.toBe(1);

    expect(fs.existsSync(auditPath)).toBe(false);
    expect(leftoverTempFiles(directory)).toEqual([]);
  });

  it("preserves an existing audit when stdout fails", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const auditPath = path.join(directory, "audit.json");

    fs.writeFileSync(auditPath, "previous-audit", "utf-8");

    await expect(
      runCli([inputPath, "--rebuild", "--audit", auditPath], {
        stdout: {
          write: () => Promise.reject(new Error("EPIPE")),
        },
        stderr: makeIo().stderr,
      })
    ).resolves.toBe(1);

    expect(fs.readFileSync(auditPath, "utf-8")).toBe("previous-audit");
    expect(leftoverTempFiles(directory)).toEqual([]);
  });

  it("publishes the audit only after stdout succeeds", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const auditPath = path.join(directory, "audit.json");
    const seenDuringWrite: boolean[] = [];
    const io = {
      stdout: {
        write: () => {
          seenDuringWrite.push(fs.existsSync(auditPath));
        },
      },
      stderr: makeIo().stderr,
    };

    await expect(
      runCli([inputPath, "--rebuild", "--audit", auditPath], io)
    ).resolves.toBe(0);

    expect(seenDuringWrite).toEqual([false]);
    expect(fs.existsSync(auditPath)).toBe(true);
    expect(leftoverTempFiles(directory)).toEqual([]);
  });

  it("writes a validated reverted audit artifact", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const auditPath = path.join(directory, "audit.json");
    mockState.audit = {
      status: "reverted",
      rejection: { code: "behavior-mismatch", message: "mismatch" },
    };
    const io = makeIo();

    await expect(
      runCli([inputPath, "--rebuild", "--audit", auditPath], io)
    ).resolves.toBe(1);

    const audit = JSON.parse(fs.readFileSync(auditPath, "utf-8"));

    expect(audit.status).toBe("reverted");
    expect(audit.rejection.code).toBe("behavior-mismatch");
    expect(io.stderrText()).toContain("reverted");
  });
});

describe("path resolution and rollback collisions", () => {
  it("handles long basenames without exceeding NAME_MAX", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const outputPath = path.join(directory, `${"o".repeat(240)}.js`);
    const auditPath = path.join(directory, `${"a".repeat(240)}.json`);
    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
        io
      )
    ).resolves.toBe(0);

    expect(fs.readFileSync(outputPath, "utf-8")).toBe("var a = 1;");
    expect(fs.existsSync(auditPath)).toBe(true);
    expect(leftoverTempFiles(directory)).toEqual([]);
  });

  it("stages siblings in the real parent directory", async () => {
    const directory = tempDirectory();
    const realDirectory = path.join(directory, "real");
    const linkDirectory = path.join(directory, "link");
    const inputPath = createInput(directory);

    fs.mkdirSync(realDirectory);

    try {
      fs.symlinkSync(realDirectory, linkDirectory, "dir");
    } catch {
      return;
    }

    const outputPath = path.join(linkDirectory, "out.js");
    const auditPath = path.join(linkDirectory, "audit.json");
    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
        io
      )
    ).resolves.toBe(0);

    expect(fs.readdirSync(realDirectory).sort()).toEqual([
      "audit.json",
      "out.js",
    ]);
  });

  it("rejects an existing backup destination without overwriting it", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const outputPath = path.join(directory, "out.js");
    const auditPath = path.join(directory, "audit.json");

    fs.writeFileSync(auditPath, "previous-audit", "utf-8");
    fsState.existingPath = inputPath;
    fsState.rejectBackup = true;
    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("backup destination already exists");
    expect(fs.readFileSync(auditPath, "utf-8")).toBe("previous-audit");
    expect(fs.existsSync(outputPath)).toBe(false);
    expect(leftoverTempFiles(directory)).toEqual([]);
  });

  it("does not treat non-ENOENT lstat failures as absent audits", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const outputPath = path.join(directory, "out.js");
    const auditPath = path.join(directory, "audit.json");

    fs.writeFileSync(auditPath, "previous-audit", "utf-8");
    fsState.lstatErrorPath = auditPath;
    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("EACCES");
    expect(fs.readFileSync(auditPath, "utf-8")).toBe("previous-audit");
    expect(fs.existsSync(outputPath)).toBe(false);
    expect(leftoverTempFiles(directory)).toEqual([]);
  });

  it("cleans restore staging files when rollback recovery fails", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const blockedOutput = path.join(directory, "output-directory");
    const auditPath = path.join(directory, "audit.json");

    fs.mkdirSync(blockedOutput);
    fs.writeFileSync(auditPath, "previous-audit", "utf-8");
    fsState.failBackupRename = true;
    fsState.failRestoreRename = true;
    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--rebuild", "-o", blockedOutput, "--audit", auditPath],
        io
      )
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("rollback failed");
    expect(io.stderrText()).toContain("previous audit preserved at");
    expect(
      fs
        .readdirSync(directory)
        .filter((name) => name.includes(".stage") || name.includes(".restore"))
    ).toEqual([]);

    const backups = fs
      .readdirSync(directory)
      .filter((name) => name.includes(".backup"));

    expect(backups).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(directory, backups[0] ?? ""), "utf-8")
    ).toBe("previous-audit");
  });
});

describe("unsafe evidence JSON validation", () => {
  it.each([
    ["__proto__", '{"__proto__":{"polluted":true}}'],
    ["constructor", '{"inputs":{"constructor":{"prototype":1}}}'],
    ["prototype", '{"items":[{"prototype":{"x":1}}]}'],
  ])("rejects dangerous key %s in dynamic input", async (_key, payload) => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const dynamicPath = path.join(directory, "dynamic.json");

    fs.writeFileSync(dynamicPath, payload, "utf-8");
    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("forbidden JSON key");
  });

  it("rejects dangerous keys in trace input before running the pipeline", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const tracePath = path.join(directory, "trace.json");

    fs.writeFileSync(tracePath, '{"constructor":{"x":1}}', "utf-8");
    const io = makeIo();

    await expect(
      runCli([inputPath, "--rebuild", "--insight", "--trace", tracePath], io)
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("forbidden JSON key: constructor");
    expect(mockState.calls).toBe(0);
  });

  it("rejects oversized JSON evidence", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const dynamicPath = path.join(directory, "large.json");

    fs.writeFileSync(dynamicPath, `{"x":"${"a".repeat(1_048_576)}"}`, "utf-8");
    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("exceeds");
    expect(io.stderrText()).toContain("bytes");
  });

  it("rejects excessively deep JSON evidence", async () => {
    const directory = tempDirectory();
    const inputPath = createInput(directory);
    const dynamicPath = path.join(directory, "deep.json");
    const nested = `{"root":${"[".repeat(70)}0${"]".repeat(70)}}`;

    fs.writeFileSync(dynamicPath, nested, "utf-8");
    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("maximum depth");
  });
});

describe("option bounds and version usage", () => {
  it("requires at least two replays for restore while keeping clean overrides", () => {
    expect(() => parseArgs(["in.js", "--restore", "--replays", "1"])).toThrow(
      /at least 2/
    );
    expect(() =>
      parseArgs(["in.js", "--restore", "--replays", "2"])
    ).not.toThrow();
    expect(parseArgs(["in.js", "--clean", "--replays", "1"])).toMatchObject({
      mode: "clean",
      verification: { replays: 1 },
    });
  });

  it.each([
    [["in.js", "--max-passes", "10001"], /at most 10000/],
    [["in.js", "--max-rounds", "1001"], /at most 1000/],
    [["in.js", "--sandbox", "--sandbox-timeout", "3600001"], /at most 3600000/],
    [["in.js", "--timer-horizon", "86400001"], /at most 86400000/],
    [["in.js", "--replays", "1001"], /at most 1000/],
    [["in.js", "--reduce", "--reduce-candidates", "10001"], /at most 10000/],
    [["in.js", "--reduce", "--reduce-rounds", "1001"], /at most 1000/],
  ])("rejects out-of-range numeric budget %j", (argv, pattern) => {
    expect(() => parseArgs(argv)).toThrow(pattern);
  });

  function parsedModel(argv: readonly string[]) {
    const parsed = parseArgs(argv);

    if ("help" in parsed) {
      throw new Error("expected parsed CLI model");
    }

    return parsed;
  }

  it("accepts numeric budgets at their upper bounds", () => {
    expect(
      parsedModel(["in.js", "--max-passes", "10000"]).engine.maxPasses
    ).toBe(10_000);
    expect(
      parsedModel(["in.js", "--max-rounds", "1000"]).engine.maxRounds
    ).toBe(1_000);
    expect(
      parsedModel(["in.js", "--sandbox", "--sandbox-timeout", "3600000"])
        .sandbox.timeoutMs
    ).toBe(3_600_000);
    expect(
      parsedModel(["in.js", "--timer-horizon", "86400000"]).engine
        .timerHorizonMs
    ).toBe(86_400_000);
  });

  it("rejects --version combined with inputs, modes, or other options", async () => {
    expect(() => parseArgs(["--version", "--compact"])).toThrow(
      /cannot be combined/
    );
    expect(() => parseArgs(["in.js", "--version"])).toThrow(
      /cannot be combined/
    );
    expect(() => parseArgs(["--version", "--clean"])).toThrow(
      /cannot be combined/
    );
    expect(parsedModel(["--version"]).meta.version).toBe(true);

    const io = makeIo();

    await expect(runCli(["--version", "--compact"], io)).resolves.toBe(1);
    expect(io.stderrText()).toContain("cannot be combined");
  });
});
