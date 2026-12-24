import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnSyncOptions | undefined;
}

interface SpawnResult {
  pid: number;
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error: (Error & { code?: string }) | null;
}

type SpawnSyncFn = typeof import("node:child_process").spawnSync;
type SpawnHandler = (
  call: SpawnCall
) => SpawnResult | SpawnSyncReturns<string | Buffer>;

interface SpawnState {
  handler: SpawnHandler | null;
  actual: SpawnSyncFn | null;
  calls: SpawnCall[];
}

/**
 * 拦截 spawnSync：默认透传给真实进程（用于真实 oxlint 差分），
 * 仅在 `spawnState.handler` 存在时替换返回值（用于崩溃 / 畸形报告 / 只读断言）。
 */
const spawnState = vi.hoisted(() => {
  const state: SpawnState = { handler: null, actual: null, calls: [] };

  return state;
});

vi.mock(import("node:child_process"), async (importOriginal) => {
  const actual = await importOriginal();
  spawnState.actual = actual.spawnSync;

  return {
    ...actual,
    // SAFETY: the mock only ever replaces the string/buffer overload that the
    // lint runner calls, forwarding every other call to the real spawnSync.
    spawnSync: ((
      command: string,
      args?: readonly string[],
      options?: SpawnSyncOptions
    ) => {
      const call: SpawnCall = {
        command,
        args: args === undefined ? [] : [...args],
        options,
      };
      spawnState.calls.push(call);

      return spawnState.handler
        ? spawnState.handler(call)
        : actual.spawnSync(command, args, options);
    }) as typeof actual.spawnSync,
  };
});

import { cleanBundle } from "@cj/restore/clean.js";
import {
  OUTPUT_LINT_ARGS,
  OUTPUT_LINT_FORBIDDEN_ARGS,
  assertReadOnlyArgs,
  classifyDiagnostics,
  isValidLintReport,
  lintCleanOutput,
  outputLintConfigHash,
  resolveOxlintInfo,
  summarizeLint,
} from "@cj/restore/output-lint.js";

import { outputLintLane } from "../vv/checks/output-lint.js";
import type { CheckContext, VvConfig } from "../vv/checks/shared.js";

interface LaneCase {
  id: string;
  code: string;
}

interface LaneConfig {
  outputLint?: {
    residueLimit?: number | null;
  };
}

interface LaneTransforms {
  get: (testCase: LaneCase) => Promise<{ ok: true; output: string }>;
}

interface LaneContext extends CheckContext {
  transforms: LaneTransforms;
}

const CLEAN_INPUT = "var value = 1;\nconsole.log(value);\n";
const CLEAN_OUTPUT = "let value = 1;\nconsole.log(value);\n";

const MUTATIONS = [
  {
    rule: "eslint(no-unreachable)",
    input: "function f() { return 1; }\nf();\n",
    output: "function f() { return 1; return 2; }\nf();\n",
  },
  {
    rule: "eslint(no-unsafe-finally)",
    input:
      "function f() { try { return 1; } finally { globalThis.x = 2; } }\nf();\n",
    output: "function f() { try { return 1; } finally { return 2; } }\nf();\n",
  },
  {
    rule: "eslint(no-func-assign)",
    input: "function f() { return 1; }\nf();\n",
    output: "function f() { return 1; }\nf = 2;\n",
  },
  {
    rule: "eslint(no-dupe-keys)",
    input: "var o = { a: 1, b: 2 };\nconsole.log(o.a);\n",
    output: "var o = { a: 1, a: 2 };\nconsole.log(o.a);\n",
  },
  {
    rule: "eslint(no-invalid-regexp)",
    input: 'var r = new RegExp("a");\nconsole.log(r);\n',
    output: 'var r = new RegExp("[");\nconsole.log(r);\n',
  },
];

function sha256(text: string) {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

function resetSpawn() {
  spawnState.handler = null;
  spawnState.calls.length = 0;
}

afterEach(resetSpawn);

function spawnResult(overrides: Partial<SpawnResult> = {}) {
  return {
    pid: 1,
    status: 0,
    signal: null,
    stdout: JSON.stringify({ diagnostics: [] }),
    stderr: "",
    error: null,
    ...overrides,
  };
}

function outputFor(outputs: Record<string, string>, id: string) {
  const output = outputs[id];

  if (output === undefined) {
    throw new Error(`missing lint output for ${id}`);
  }

  return output;
}

function laneCtx(
  cases: LaneCase[],
  outputs: Record<string, string>,
  config: LaneConfig = {}
) {
  const context: LaneContext = {
    cwd: process.cwd(),
    // SAFETY: the lane only reads `check.lint` and `check.outputLint`; the rest
    // of VvConfig is irrelevant to this focused harness test.
    config: { check: { lint: { timeoutMs: 60_000 }, ...config } } as VvConfig,
    cases,
    transforms: {
      async get(testCase) {
        return { ok: true, output: outputFor(outputs, testCase.id) };
      },
    },
  };

  return context;
}

describe("clean output lint gate", () => {
  it("pins the read-only correctness profile", () => {
    expect(OUTPUT_LINT_ARGS).toEqual([
      "-D",
      "correctness",
      "--deny-warnings",
      "-f",
      "json",
    ]);
    expect(Object.isFrozen(OUTPUT_LINT_ARGS)).toBe(true);

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("pass");
    expect(result.tool).toBe("oxlint");
    expect(result.profile).toBe(OUTPUT_LINT_ARGS.join(" "));
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.diagnostics).toEqual([]);
    expect(result.inputDiagnostics).toEqual([]);
    expect(result.introduced).toEqual([]);
  });

  it("passes when the output introduces no new correctness diagnostics", () => {
    const result = lintCleanOutput(
      "var a = 0x10 * 2;\na;\n",
      "var a = 32;\na;\n"
    );

    expect(result.status).toBe("pass");
    expect(result.introduced).toEqual([]);
  });

  it.each(MUTATIONS)(
    "flags $rule as introduced by the transform",
    ({ rule, input, output }) => {
      const result = lintCleanOutput(input, output);

      expect(result.inputDiagnostics).toEqual([]);
      expect(result.status).toBe("fail");
      expect(
        result.introduced.map((diagnostic) => diagnostic.code ?? "unknown")
      ).toContain(rule);
    }
  );

  it("passes purely stylistic var-to-let differences", () => {
    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("pass");
    expect(result.diagnostics).toEqual([]);
    expect(result.introduced).toEqual([]);
  });

  it("passes an unused binding that cannot be safely deleted", () => {
    const input = "(function () { return 1; })();\n";
    const output = "(function () { var unused = 1; return 1; })();\n";

    const result = lintCleanOutput(input, output);

    expect(result.status).toBe("pass");
    expect(result.introduced).toEqual([]);
    expect(
      result.allowedResidue.map((diagnostic) => diagnostic.code)
    ).toContain("eslint(no-unused-vars)");
  });

  it("classifies inherited diagnostics by per-rule input budget", () => {
    const input = [
      { code: "eslint(no-unused-vars)" },
      { code: "eslint(no-unused-vars)" },
      { code: "eslint(no-unreachable)" },
    ];

    const output = [
      { code: "eslint(no-unused-vars)" },
      { code: "eslint(no-unused-vars)" },
      { code: "eslint(no-unused-vars)" },
      { code: "eslint(no-unreachable)" },
      { code: "eslint(no-func-assign)" },
    ];

    const result = classifyDiagnostics(output, input);

    expect(result.inherited).toHaveLength(3);
    expect(result.allowed).toHaveLength(1);
    expect(result.introduced.map((diagnostic) => diagnostic.code)).toEqual([
      "eslint(no-func-assign)",
    ]);
  });

  it("budgets by rule name rather than by line number", () => {
    const input =
      "function f() {\n  return 1;\n  return 2;\n}\nconsole.log(f());\n";

    const shifted = `// line numbers drift after transforms\n${input}`;

    const inherited = lintCleanOutput(input, shifted);

    expect(inherited.status).toBe("pass");
    expect(inherited.inherited.map((diagnostic) => diagnostic.code)).toContain(
      "eslint(no-unreachable)"
    );

    const extra = `${input}function g() {\n  return 3;\n  return 4;\n}\ng();\n`;
    const introduced = lintCleanOutput(input, extra);

    expect(introduced.status).toBe("fail");
    expect(
      introduced.introduced.map((diagnostic) => diagnostic.code)
    ).toContain("eslint(no-unreachable)");
  });

  it("treats codeless diagnostics as distinct entries instead of one 'unknown' bucket", () => {
    const result = classifyDiagnostics(
      [{ message: "Unexpected token B", severity: "error" }],
      [{ message: "Unexpected token A", severity: "error" }]
    );

    expect(result.inherited).toEqual([]);
    expect(result.introduced).toHaveLength(1);
  });

  it("fails closed on a syntax error introduced into the output", () => {
    const result = lintCleanOutput(CLEAN_INPUT, "var value = ;\n");

    expect(result.status).toBe("fail");
    expect(result.introduced).toHaveLength(1);

    const [diagnostic] = result.introduced;

    if (diagnostic === undefined) {
      throw new Error("expected an introduced diagnostic");
    }

    expect(diagnostic.code).toBeUndefined();
  });
});

describe("output lint edge cases", () => {
  it("fails closed when oxlint emits no JSON report", () => {
    spawnState.handler = () =>
      spawnResult({ status: 1, stdout: "boom", stderr: "crashed" });

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("fail");
    expect(result.error?.code).toBe("output-lint-report-missing");
    expect(result.introduced).toEqual([]);
  });

  it("fails closed when a JSON report lacks a diagnostics array", () => {
    spawnState.handler = () =>
      spawnResult({
        stdout: JSON.stringify({ number_of_files: 1, diagnostics: null }),
      });

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(isValidLintReport(JSON.parse(spawnResult().stdout))).toBe(true);
    expect(
      isValidLintReport(JSON.parse(JSON.stringify({ number_of_files: 1 })))
    ).toBe(false);
    expect(result.status).toBe("fail");
    expect(result.error?.code).toBe("output-lint-report-missing");
  });

  it("reports spawn errors as tool errors", () => {
    spawnState.handler = () =>
      spawnResult({
        status: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("spawn oxlint ENOENT"), {
          code: "ENOENT",
        }),
      });

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("fail");
    expect(result.error?.code).toBe("output-lint-tool-error");
  });

  it("fails closed when the input report is unusable", () => {
    spawnState.handler = ({ args }) => {
      const target = args.at(-1);

      if (target === undefined) {
        throw new Error("expected a lint directory argument");
      }

      return path.basename(target) === "output"
        ? spawnResult()
        : spawnResult({
            status: 1,
            stdout: "not json",
            stderr: "input crashed",
          });
    };

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("fail");
    expect(result.inputReportMissing).toBe(true);
    expect(result.error?.code).toBe("output-lint-input-report-missing");
  });

  it("fails closed when a JSON report contains malformed diagnostics", () => {
    spawnState.handler = () =>
      spawnResult({
        stdout: JSON.stringify({ diagnostics: [null] }),
      });

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(isValidLintReport({ diagnostics: [null] })).toBe(false);
    expect(result.status).toBe("fail");
    expect(result.inputReportMissing).toBe(true);
    expect(result.error?.code).toBe("output-lint-report-missing");
  });

  it("fails closed when oxlint exits with an error status and no diagnostics", () => {
    spawnState.handler = () =>
      spawnResult({
        status: 2,
        stdout: JSON.stringify({ diagnostics: [] }),
      });

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("fail");
    expect(result.error?.code).toBe("output-lint-tool-error");
  });

  it("fails closed when spawn reports an error alongside a valid report", () => {
    spawnState.handler = () =>
      spawnResult({
        stdout: JSON.stringify({ diagnostics: [] }),
        error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      });

    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);

    expect(result.status).toBe("fail");
    expect(result.error?.code).toBe("output-lint-tool-error");
  });

  it("allows no-unused-vars residue by default but enforces an explicit limit", () => {
    const input = "(function () { return 1; })();\n";

    const output =
      "(function () { var unusedA = 1; var unusedB = 2; return 1; })();\n";

    const unlimited = lintCleanOutput(input, output);

    expect(unlimited.status).toBe("pass");
    expect(unlimited.allowedResidue).toHaveLength(2);
    expect(unlimited.residueLimit).toBeNull();
    expect(unlimited.residueOverLimit).toEqual([]);

    const limited = lintCleanOutput(input, output, { residueLimit: 1 });

    expect(limited.status).toBe("fail");
    expect(limited.residueLimit).toBe(1);
    expect(limited.allowedResidue).toHaveLength(1);
    expect(limited.residueOverLimit).toHaveLength(1);
    expect(limited.introduced.map((diagnostic) => diagnostic.code)).toContain(
      "eslint(no-unused-vars)"
    );

    const unit = classifyDiagnostics(
      [{ code: "eslint(no-unused-vars)" }, { code: "eslint(no-unused-vars)" }],
      [],
      undefined,
      1
    );

    expect(unit.allowed).toHaveLength(1);
    expect(unit.residueOverLimit).toHaveLength(1);
    expect(unit.introduced).toHaveLength(1);
  });
});

describe("output lint is read-only", () => {
  it.each([...OUTPUT_LINT_FORBIDDEN_ARGS])("rejects the %s flag", (flag) => {
    expect(() => assertReadOnlyArgs(["-D", "correctness", flag])).toThrow(
      /read-only/
    );
    expect(() => assertReadOnlyArgs([`${flag}=true`])).toThrow(/read-only/);
    expect(() =>
      assertReadOnlyArgs(["--deny-warnings", "-f", "json"])
    ).not.toThrow();
  });

  it("never spawns a fix flag and leaves the output bytes unchanged", () => {
    const input = CLEAN_INPUT;
    const output = CLEAN_OUTPUT;
    const before = sha256(output);
    const observed: { args: string[]; bytes: string }[] = [];

    spawnState.handler = (call) => {
      const runSpawn = spawnState.actual;

      if (runSpawn === null) {
        throw new Error("expected the real spawnSync to be captured");
      }

      const result = runSpawn(call.command, call.args, call.options);
      const directory = call.args.at(-1);

      if (directory === undefined) {
        throw new Error("expected a lint directory argument");
      }

      const name = path.basename(directory);
      observed.push({
        args: [...call.args],
        // 读取真实 oxlint 运行之后的字节，证明工具没有（也无法）改写产物。
        bytes: fs.readFileSync(path.join(directory, `${name}.js`), "utf-8"),
      });

      return result;
    };

    const result = lintCleanOutput(input, output);

    const spawnedArgs = spawnState.calls.flatMap((call) =>
      call.args.map(String)
    );

    for (const flag of OUTPUT_LINT_FORBIDDEN_ARGS) {
      expect(
        spawnedArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`))
      ).toBe(false);
    }

    expect(spawnState.calls).toHaveLength(2);
    expect(observed.map((entry) => entry.bytes).sort()).toEqual(
      [input, output].sort()
    );
    expect(sha256(output)).toBe(before);
    expect(result.status).toBe("pass");
  });
});

describe("output lint evidence binding", () => {
  it("binds the profile and pinned version into a stable config hash", () => {
    const result = lintCleanOutput(CLEAN_INPUT, CLEAN_OUTPUT);
    const info = resolveOxlintInfo();

    if (info === null) {
      throw new Error("expected oxlint to be available");
    }

    expect(info.version).toBe(result.version);
    expect(result.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.configHash).toBe(
      outputLintConfigHash({
        version: result.version,
        profileArgs: OUTPUT_LINT_ARGS,
      })
    );

    const summary = summarizeLint(result);

    expect(summary).toMatchObject({
      status: "pass",
      tool: "oxlint",
      version: result.version,
      profile: OUTPUT_LINT_ARGS.join(" "),
      configHash: result.configHash,
      residueLimit: null,
      inputReportMissing: false,
    });
  });

  it("changes the config hash when the version or residue limit changes", () => {
    const base = outputLintConfigHash({ version: "1.95.0" });

    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(base).not.toBe(outputLintConfigHash({ version: "1.96.0" }));
    expect(base).not.toBe(
      outputLintConfigHash({ version: "1.95.0", residueLimit: 1 })
    );
  });

  it("writes profile/version/configHash into the clean audit", async () => {
    const input = `(function () {
  var unused;
  0;
  if (false) { globalThis.__cj_clean_dead = 1; }
  return 7;
})();`;

    const result = await cleanBundle(input, { replays: 2 });

    expect(result.audit.status).toBe("verified");

    const lint = result.audit.clean.lint;

    if (lint === undefined) {
      throw new Error("expected clean audit lint evidence");
    }

    expect(lint).toMatchObject({
      status: "pass",
      tool: "oxlint",
      profile: OUTPUT_LINT_ARGS.join(" "),
    });
    expect(lint.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(lint.configHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("check/output-lint lane", () => {
  it("fails and reports introduced diagnostics", async () => {
    const cases = [
      {
        id: "mutation/unreachable",
        code: "function f() { return 1; }\nf();\n",
      },
    ];

    const outputs = {
      "mutation/unreachable": "function f() { return 1; return 2; }\nf();\n",
    };

    const run = await outputLintLane.run(laneCtx(cases, outputs));

    expect(run.status).toBe("fail");

    const introduced = run.findings.find(
      (finding) => finding.code === "output-lint-introduced"
    );

    expect(introduced).toMatchObject({
      rule: "eslint(no-unreachable)",
      severity: "error",
    });
    expect(run.summary.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(run.summary.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(run.summary.residueLimit).toBeNull();
  });

  it("passes stylistic-only outputs and records evidence", async () => {
    const cases = [{ id: "style/var", code: CLEAN_INPUT }];
    const outputs = { "style/var": CLEAN_OUTPUT };

    const run = await outputLintLane.run(laneCtx(cases, outputs));

    expect(run.status).toBe("pass");
    expect(run.findings).toEqual([]);
    expect(run.summary).toMatchObject({
      tool: "oxlint",
      profile: OUTPUT_LINT_ARGS.join(" "),
      configHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      residueLimit: null,
      linted: 1,
    });
  });

  it("fails when oxlint emits no valid report", async () => {
    spawnState.handler = () =>
      spawnResult({ status: 1, stdout: "garbage", stderr: "boom" });
    const cases = [{ id: "crash", code: CLEAN_INPUT }];
    const outputs = { crash: CLEAN_OUTPUT };

    const run = await outputLintLane.run(laneCtx(cases, outputs));

    expect(run.status).toBe("fail");
    expect(run.findings).toContainEqual(
      expect.objectContaining({ code: "output-lint-report-missing" })
    );
  });

  it("fails when the input report is unusable", async () => {
    spawnState.handler = ({ args }) => {
      const target = args.at(-1);

      if (target === undefined) {
        throw new Error("expected a lint directory argument");
      }

      return path.basename(target) === "output"
        ? spawnResult()
        : spawnResult({ status: 1, stdout: "garbage", stderr: "boom" });
    };
    const cases = [{ id: "input-crash", code: CLEAN_INPUT }];
    const outputs = { "input-crash": CLEAN_OUTPUT };

    const run = await outputLintLane.run(laneCtx(cases, outputs));

    expect(run.status).toBe("fail");
    expect(run.summary.inputReportMissing).toBe(true);
    expect(run.findings).toContainEqual(
      expect.objectContaining({ code: "output-lint-input-report-missing" })
    );
  });

  it("enforces an explicit residue limit and labels the excess", async () => {
    const cases = [{ id: "residue", code: "(function () { return 1; })();\n" }];

    const outputs = {
      residue:
        "(function () { var unusedA = 1; var unusedB = 2; return 1; })();\n",
    };

    const config = { outputLint: { residueLimit: 1 } };

    const run = await outputLintLane.run(laneCtx(cases, outputs, config));

    expect(run.status).toBe("fail");
    expect(run.summary.residueLimit).toBe(1);
    expect(run.summary).toMatchObject({ residueOverLimit: 1 });
    expect(run.findings).toContainEqual(
      expect.objectContaining({
        code: "output-lint-residue-limit",
        rule: "eslint(no-unused-vars)",
      })
    );
  });
});
