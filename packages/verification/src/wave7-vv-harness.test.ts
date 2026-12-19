import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeVm from "node:vm";

import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { afterAll, describe, expect, it } from "vitest";

import {
  computeOverallStatus,
  parseReportArgs,
  summarizeRuntimeReport,
} from "./engine/report.js";
import { recordOf, runWithSandbox } from "./engine/sandbox-fixture.js";
import {
  captureLogs,
  executeWithGlobals,
  observe,
  runOutcome,
} from "./fixture-execution.js";
import {
  expectEquivalentOutput,
  expectOutputFragments,
  expectRetained,
} from "./transform-assertions.js";
import {
  collectEnvironment,
  collectWorktree,
} from "./vv/harness/environment.js";
import { execute } from "./vv/harness/execute.js";
import { hashJson, sha256, stableStringify } from "./vv/harness/stable.js";
import {
  compactCode,
  createAnalyzer,
  parseCode,
} from "./vv/harness/static-analysis.js";
import type { ParseOptions } from "./vv/harness/static-analysis.js";
import { createTransformCache } from "./vv/harness/transform.js";
import type { StageContext, TestCase } from "./vv/stages/helpers.js";
import { formalLane } from "./vv/validate/formal.js";
import { simulationLane } from "./vv/validate/simulation.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-wave7-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);

  return dir;
}

describe("stable serialization fail-closed behavior", () => {
  it("rejects non-JSON root values and bigint instead of returning undefined", () => {
    expect(() => stableStringify(undefined)).toThrow(TypeError);
    expect(() => stableStringify(Symbol("s"))).toThrow(TypeError);
    expect(() => stableStringify(() => {})).toThrow(TypeError);
    expect(() => stableStringify(10n)).toThrow(TypeError);
    expect(() => stableStringify({ nested: 10n })).toThrow(TypeError);
    expect(() => hashJson(undefined)).toThrow(TypeError);
    expect(stableStringify({ a: undefined, b: [undefined, 1] })).toBe(
      '{"b":[null,1]}'
    );
  });
});

describe("execute harness hardening", () => {
  it("sanitizes custom filename locations and generic stack locations", () => {
    const first = execute('throw new Error("boom at custom-alpha.js:10:3");', {
      filename: "custom-alpha.js",
    });
    const second = execute('throw new Error("boom at custom-beta.js:10:3");', {
      filename: "custom-beta.js",
    });

    expect(first.ok).toBe(false);
    expect(first.error?.message).toBe(second.error?.message);
    expect(first.error?.message).toBe("boom at <location>");

    const stacked = execute(
      'throw new Error("boom\\n    at fn (/tmp/secret.js:1:2)");'
    );

    expect(stacked.error?.message).toBe("boom");
  });

  it("validates atob/btoa alphabet, padding and byte ranges", () => {
    expect(execute('atob("aGVsbG8=")').value).toBe('"hello"');
    expect(execute('btoa("hello")').value).toBe('"aGVsbG8="');

    const invalidAlphabet = execute('atob("!!")');
    const invalidPadding = execute('atob("a")');
    const invalidRange = execute('btoa("\\u0100")');

    for (const result of [invalidAlphabet, invalidPadding, invalidRange]) {
      expect(result.ok).toBe(false);
      expect(result.error?.name).toBe("InvalidCharacterError");
    }

    expect(invalidAlphabet.error?.message).toMatch(/invalid character/i);
    expect(invalidPadding.error?.message).toMatch(/not correctly encoded/i);
  });

  it("bounds logs with a budget and marks truncation", () => {
    const bounded = execute("for (var i = 0; i < 5; i++) console.log(i);", {
      maxLogs: 2,
    });

    expect(bounded.logs).toHaveLength(2);
    expect(bounded.truncated).toBe(true);
    expect(bounded.logsTruncated).toBe(true);

    const normal = execute('console.log("ok");');

    expect(normal.logsTruncated).toBe(false);
    expect(normal.truncated).toBe(false);
    expect(() => execute("1;", { maxLogs: -1 })).toThrow(RangeError);
  });
});

describe("environment provenance and worktree issues", () => {
  it("records installed tool versions with declared ranges as provenance", () => {
    const dir = makeTempDir("cj-wave7-env-");
    const vitestDir = path.join(dir, "node_modules", "vitest");
    const babelDir = path.join(dir, "node_modules", "@babel", "core");

    fs.mkdirSync(vitestDir, { recursive: true });
    fs.mkdirSync(babelDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        devDependencies: { vitest: "^9.0.0", "@babel/core": "^8.1.7" },
      })
    );
    fs.writeFileSync(
      path.join(vitestDir, "package.json"),
      JSON.stringify({ name: "vitest", version: "9.4.5" })
    );
    fs.writeFileSync(
      path.join(babelDir, "package.json"),
      JSON.stringify({ name: "@babel/core", version: "8.2.0" })
    );

    const environment = collectEnvironment({ cwd: dir });

    expect(environment.toolVersions.vitest).toBe("9.4.5");
    expect(environment.toolVersions["@babel/core"]).toBe("8.2.0");
    expect(environment.toolVersions["quickjs-wasi"]).toBeNull();
    expect(environment.toolVersionProvenance?.vitest).toMatchObject({
      declared: "^9.0.0",
      resolved: "9.4.5",
      source: "installed",
      path: "node_modules/vitest/package.json",
    });
  });

  it("distinguishes file stat errors from generic missing entries", () => {
    const dir = makeTempDir("cj-wave7-worktree-");

    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.js"), "const a = 1;\n");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["add", "a.js"], { cwd: dir });
    fs.rmSync(path.join(dir, "a.js"));

    const worktree = collectWorktree(dir);

    expect(worktree.available).toBe(true);
    expect(worktree.issues).toContainEqual({
      path: "a.js",
      reason: "lstat:ENOENT",
    });
  });
});

describe("static analysis error surfacing", () => {
  it("throws when compact code generation fails", () => {
    const parsed = parseCode("var a = 1;");

    expect(parsed.ok).toBe(true);

    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }

    const statement = parsed.ast.program.body[0];

    if (statement === undefined) {
      throw new Error("expected a parsed statement");
    }

    Reflect.set(statement, "type", "NoSuchNode");

    expect(() => compactCode(parsed.ast)).toThrow(
      /Compact code generation failed/
    );
  });

  it("validates analyzer options before building cache keys", () => {
    const analyze = createAnalyzer();
    const invalidOptions: unknown[] = [
      null,
      "script",
      { sourceType: "bad" },
      { parserPlugins: "jsx" },
      { unknown: true },
      { parserPlugins: [["jsx", { count: 1n }]] },
    ];

    for (const options of invalidOptions) {
      // SAFETY: invalid options are deliberately passed to exercise validation.
      expect(() => analyze("var a = 1;", options as ParseOptions)).toThrow(
        TypeError
      );
    }

    const first = analyze("var a = 1;");

    expect(analyze("var a = 1;")).toBe(first);
  });
});

describe("formal and simulation validation hardening", () => {
  it("runs bounded z3 proofs and spot-check floors", async () => {
    const result = await formalLane.run();

    expect(result.status).toBe("pass");
    expect(result.summary.laws).toBeGreaterThanOrEqual(6);
    expect(result.summary.spotChecks).toBeGreaterThanOrEqual(8);
    expect(result.summary.timeoutMs).toBeGreaterThan(0);
    expect(result.summary.rlimit).toBeGreaterThan(0);
    expect(result.summary.lawsCoverageOk).toBe(true);
    expect(result.summary.spotCoverageOk).toBe(true);
  }, 30_000);

  function simulationContext(
    cases: readonly TestCase[],
    minimum: number,
    deobfuscateAsync: (code: string) => Promise<string> = async (code) => code
  ) {
    const context = {
      cases,
      config: {
        execute: { timeoutMs: 200, maxDepth: 8, maxEntries: 1000 },
        validate: { simulation: { minExpectedCases: minimum } },
      },
      transforms: createTransformCache({ deobfuscateAsync }),
    };

    // SAFETY: simulationLane only reads cases, config and transforms.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- partial simulation lane context
    return context as unknown as StageContext;
  }

  it("records divergent-case provenance without failing intended divergence", async () => {
    const testCase: TestCase = {
      id: "simulation/divergent",
      kind: "semantic",
      code: "0;",
      options: {},
      capabilities: {
        differential: false,
        differentialReason: "intentional-rewrite",
      },
      expected: { value: "1" },
    };
    const validCase: TestCase = {
      id: "simulation/valid",
      kind: "semantic",
      code: "1;",
      options: {},
      capabilities: {},
      expected: { value: "1" },
    };
    const result = await simulationLane.run(
      simulationContext([testCase, validCase], 1, async () => "1;")
    );

    expect(result.status).toBe("pass");
    expect(result.summary.divergentCases).toBe(1);
    expect(result.summary.divergences).toEqual([
      expect.objectContaining({
        id: "simulation/divergent",
        expected: "1",
        differentialReason: "intentional-rewrite",
      }),
    ]);
  });

  it("fails closed on undefined expected value and non-positive minimum", async () => {
    const invalid: TestCase = {
      id: "simulation/invalid",
      code: "1;",
      options: {},
      capabilities: {},
      expected: { value: undefined },
    };
    const result = await simulationLane.run(simulationContext([invalid], 1));

    expect(result.status).toBe("fail");
    expect(result.summary.invalidExpected).toBe(1);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "simulation-invalid-expected" })
    );

    const valid: TestCase = {
      id: "simulation/valid",
      code: "1;",
      options: {},
      capabilities: {},
      expected: { value: "1" },
    };
    const zeroMinimum = await simulationLane.run(simulationContext([valid], 0));

    expect(zeroMinimum.status).toBe("fail");
    expect(zeroMinimum.findings).toContainEqual(
      expect.objectContaining({ code: "simulation-invalid-minimum" })
    );
  });
});

describe("fixture execution hardening", () => {
  it("applies timeouts and safely describes non-Error throws", () => {
    const started = Date.now();
    const timedOut = executeWithGlobals("while (true) {}", {}, 25);

    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toBe("Error");
    expect(Date.now() - started).toBeLessThan(2000);

    expect(() => captureLogs("while (true) {}", 25)).toThrow(/timed out/i);
    expect(
      executeWithGlobals('throw { name: "Custom", message: "x" }')
    ).toEqual({
      ok: false,
      error: "Custom",
    });
    expect(runOutcome('throw { name: "Custom", message: "x" }')).toEqual({
      ok: false,
      error: "Custom:x",
    });
    expect(runOutcome('throw "plain"')).toEqual({
      ok: false,
      error: "Error:plain",
    });
    expect(observe('throw { name: "Custom", message: "x" }')).toEqual({
      status: "throw",
      value: "x",
    });
  });
});

describe("transform assertions hardening", () => {
  it("rejects empty fragments, markers, case lists and vacuous sources", async () => {
    expect(() => expectOutputFragments([["var a = 1;", ""]])).toThrow(
      /non-empty/
    );
    expect(() => expectOutputFragments([])).toThrow(/at least one/);
    expect(() => expectRetained("", ["var a = 1;"])).toThrow(/non-empty/);
    expect(() => expectRetained("a", [])).toThrow(/at least one/);
    await expect(expectEquivalentOutput("")).rejects.toThrow(/non-empty/);
  }, 30_000);
});

describe("sandbox fixture hardening", () => {
  it("rejects cross-realm builtins and ArrayBuffer values as records", () => {
    const values: unknown[] = [
      nodeVm.runInNewContext("new Date(0)"),
      nodeVm.runInNewContext("/a/"),
      nodeVm.runInNewContext("new Map()"),
      nodeVm.runInNewContext("new Set()"),
      nodeVm.runInNewContext("new Uint8Array(2)"),
      new ArrayBuffer(4),
    ];

    for (const value of values) {
      // SAFETY: cross-realm and ArrayBuffer values are deliberately passed to exercise runtime validation.
      expect(() => recordOf(value as DecodedValue)).toThrow(/decoded record/);
    }

    expect(recordOf({ ok: true })).toEqual({ ok: true });
  });

  it("preserves the original error and attaches the dispose failure as cause", async () => {
    let caught: unknown;
    const sandbox = {
      async dispose() {
        throw new Error("dispose-boom");
      },
    };

    try {
      await runWithSandbox(sandbox, () => {
        throw new Error("original-boom");
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);

    if (!(caught instanceof Error)) {
      throw new Error("expected original error instance");
    }

    expect(caught.message).toBe("original-boom");
    expect(caught.cause).toBeInstanceOf(Error);

    if (!(caught.cause instanceof Error)) {
      throw new Error("expected dispose cause instance");
    }

    expect(caught.cause.message).toBe("dispose-boom");
  });
});

describe("engine report consistency and CLI validation", () => {
  type ProbeReportInput = Parameters<typeof summarizeRuntimeReport>[0];
  type ProbeEntry = ProbeReportInput["results"][number];

  function probe(
    id: string,
    category = "codec",
    status: "pass" | "fail" = "pass"
  ) {
    const entry: ProbeEntry = {
      id,
      category,
      description: id,
      status,
      expected: "1",
      actual: "1",
      valuesHash: sha256("v"),
      reason: null,
      durationMs: 1,
      truncated: false,
      timedOut: false,
      asyncError: null,
    };

    return entry;
  }

  function report(
    overrides: {
      readonly total?: number;
      readonly passed?: number;
      readonly failed?: number;
      readonly status?: ProbeReportInput["status"];
      readonly results?: ProbeReportInput["results"];
    } = {}
  ) {
    const results = overrides.results ?? [probe("codec.one")];
    const digest = hashJson(
      results.map(
        ({
          id,
          status,
          actual,
          reason,
          valuesHash,
          truncated,
          timedOut,
          asyncError,
        }) => ({
          id,
          status,
          actual,
          reason,
          valuesHash,
          truncated,
          timedOut,
          asyncError,
        })
      )
    );
    const groups: Record<
      string,
      { total: number; passed: number; failed: number }
    > = {};

    for (const result of results) {
      const group = (groups[result.category] ??= {
        total: 0,
        passed: 0,
        failed: 0,
      });

      group.total++;

      if (result.status === "pass") {
        group.passed++;
      } else {
        group.failed++;
      }
    }

    const built: ProbeReportInput = {
      runtime: "quickjs",
      configHash: sha256("config"),
      environmentHash: sha256("env"),
      probeSetHash: sha256("set"),
      total: overrides.total ?? results.length,
      passed: overrides.passed ?? results.length,
      failed: overrides.failed ?? 0,
      status: overrides.status ?? "pass",
      durationMs: 1,
      digest,
      groups,
      results,
    };

    return built;
  }

  it("rejects missing and malformed --output arguments", () => {
    expect(parseReportArgs(["--output"])).toMatchObject({
      ok: false,
      error: expect.stringMatching(/requires a path/),
    });
    expect(parseReportArgs(["--output", "--json"])).toMatchObject({
      ok: false,
    });
    expect(parseReportArgs(["--output", "out.json"])).toEqual({
      ok: true,
      outputPath: "out.json",
    });
    expect(parseReportArgs([])).toEqual({ ok: true, outputPath: null });
    expect(parseReportArgs(["--unknown"])).toMatchObject({ ok: false });
  });

  it("fails closed on inconsistent counts, status and empty shared probes", () => {
    const healthy = summarizeRuntimeReport(report());

    expect(healthy.status).toBe("pass");
    expect(healthy.sharedProbes).toBe(1);

    const inconsistent = summarizeRuntimeReport(
      report({ passed: 2, total: 2 })
    );
    const statusMismatch = summarizeRuntimeReport(report({ status: "fail" }));
    const isolationOnly = summarizeRuntimeReport(
      report({ results: [probe("isolation.one", "isolation")] })
    );

    expect(inconsistent.status).toBe("fail");
    expect(inconsistent.failures.length).toBeGreaterThan(0);
    expect(statusMismatch.status).toBe("fail");
    expect(isolationOnly.status).toBe("fail");
    expect(isolationOnly.sharedProbes).toBe(0);
    expect(
      isolationOnly.failures.some((entry) => entry.id === "shared-probes")
    ).toBe(true);

    const healthyVm = summarizeRuntimeReport(report());
    const base = {
      runtimes: { quickjs: healthy, vm: healthyVm },
      failures: [],
      determinism: "pass",
      differential: "pass",
      environment: "pass",
    };

    expect(computeOverallStatus(base)).toBe("pass");
    expect(
      computeOverallStatus({
        ...base,
        runtimes: { quickjs: { ...healthy, status: "fail" }, vm: healthyVm },
      })
    ).toBe("fail");
    expect(
      computeOverallStatus({
        ...base,
        runtimes: { quickjs: { ...healthy, passed: 2 }, vm: healthyVm },
      })
    ).toBe("fail");
    expect(
      computeOverallStatus({
        ...base,
        failures: [{ id: "probe", reason: "failed" }],
      })
    ).toBe("fail");
  });
});
