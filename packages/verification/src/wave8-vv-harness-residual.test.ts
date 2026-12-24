import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { summarizeRuntimeReport } from "./engine/report.js";
import {
  captureLogs,
  executeWithGlobals,
  observe,
  run,
  runOutcome,
} from "./fixture-execution.js";
import { outputLintLane } from "./vv/checks/output-lint.js";
import { syntaxLane } from "./vv/checks/syntax.js";
import { DEFAULT_CONFIG, mergeConfig } from "./vv/config.js";
import {
  collectWorktree,
  WORKTREE_DIGEST_VERSION,
} from "./vv/harness/environment.js";
import { execute } from "./vv/harness/execute.js";
import { createTransformCache } from "./vv/harness/transform.js";
import { laneHasFailures, runLane, summarizeLaneResults } from "./vv/lanes.js";
import type { StageContext, TestCase } from "./vv/stages/helpers.js";
import { formalLane } from "./vv/validate/formal.js";
import { simulationLane } from "./vv/validate/simulation.js";

// SAFETY: the mocked command result is a valid CommandResult mutated at runtime.
const commandState = vi.hoisted(() => ({
  result: {
    ok: true,
    status: 0,
    stdout: '{"diagnostics":[]}',
    stderr: "",
    error: null as { code: string; message: string } | null,
    durationMs: 1,
  },
}));

vi.mock(import("./vv/harness/commands.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    runNodeBin: () => commandState.result,
  };
});

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-wave8-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);

  return dir;
}

describe("execute sanitization and bounds", () => {
  it("preserves arbitrary token:line:col message text in fingerprint", () => {
    const first = execute('throw new Error("token:12:34 version:1:2");');
    const second = execute('throw new Error("token:99:88 version:7:8");');

    expect(first.error?.message).toBe("token:12:34 version:1:2");
    expect(second.error?.message).toBe("token:99:88 version:7:8");
    expect(first.fingerprint).not.toBe(second.fingerprint);

    const multiline = execute(
      'throw new Error("line one\\n  at dawn (not a frame)");'
    );

    expect(multiline.error?.message).toBe("line one\n  at dawn (not a frame)");

    const located = execute('throw new Error("boom at /tmp/secret.js:10:3");');

    expect(located.error?.message).toBe("boom at <location>");
  });

  it("bounds rendered values, logs, errors and base64 sizes", () => {
    const value = execute('"x".repeat(100_000)');

    expect(value.ok).toBe(true);
    expect(value.truncated).toBe(true);
    expect(Buffer.byteLength(value.value ?? "", "utf-8")).toBeLessThanOrEqual(
      64 * 1024
    );
    expect(value.value).toContain("[truncated]");

    const logs = execute(
      'for (var i = 0; i < 4000; i++) console.log("x".repeat(500));',
      { maxLogs: 10_000 }
    );

    expect(logs.truncated).toBe(true);
    expect(logs.logsTruncated).toBe(true);
    expect(
      logs.logs.reduce(
        (total, line) => total + Buffer.byteLength(line, "utf-8"),
        0
      )
    ).toBeLessThanOrEqual(256 * 1024);

    const error = execute('throw new Error("e".repeat(100_000));');

    expect(error.truncated).toBe(true);
    expect(
      Buffer.byteLength(error.error?.message ?? "", "utf-8")
    ).toBeLessThanOrEqual(16 * 1024);

    for (const result of [
      execute('atob("A".repeat(100_000))'),
      execute('btoa("a".repeat(100_000))'),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.error?.name).toBe("InvalidCharacterError");
    }

    expect(execute('atob("aGVsbG8=")').value).toBe('"hello"');
    expect(execute('btoa("hello")').value).toBe('"aGVsbG8="');
  });

  it("validates maxDepth and maxEntries bounds", () => {
    for (const options of [
      { maxDepth: -1 },
      { maxDepth: 1.5 },
      { maxDepth: Number.NaN },
      { maxEntries: -1 },
      { maxEntries: 1.5 },
      { maxEntries: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => execute("1;", options)).toThrow(RangeError);
    }

    expect(execute("({a: 1});", { maxDepth: 0, maxEntries: 0 }).ok).toBe(true);
  });
});

describe("environment worktree symlink containment", () => {
  it("rejects tracked paths under a symlinked parent directory", () => {
    const root = makeTempDir("cj-wave8-worktree-");
    const repo = path.join(root, "repo");
    const outside = path.join(root, "outside");
    const linked = path.join(repo, "linked");

    fs.mkdirSync(path.join(repo, "linked"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(linked, "secret.js"), "const a = 1;\n");

    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: repo });
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["add", "linked/secret.js"], { cwd: repo });

    const before = collectWorktree(repo);

    expect(before.digestVersion).toBe(WORKTREE_DIGEST_VERSION);
    expect(before.issues).toBeUndefined();

    fs.rmSync(linked, { recursive: true, force: true });
    fs.writeFileSync(path.join(outside, "secret.js"), "first\n");
    fs.symlinkSync(outside, linked);

    const first = collectWorktree(repo);

    expect(first.available).toBe(true);
    expect(first.hash).not.toBe(before.hash);
    expect(first.issues).toContainEqual({
      path: "linked/secret.js",
      reason: "symlink-parent-escape",
    });

    fs.writeFileSync(path.join(outside, "secret.js"), "second\n");

    expect(collectWorktree(repo).hash).toBe(first.hash);
  });

  it("keeps hashing leaf symlinks by link text without reading targets", () => {
    const root = makeTempDir("cj-wave8-leaf-");
    const repo = path.join(root, "repo");
    const outside = path.join(root, "outside.js");

    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(outside, "secret\n");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.symlinkSync(outside, path.join(repo, "link.js"));

    const first = collectWorktree(repo);

    expect(first.issues).toBeUndefined();

    fs.writeFileSync(outside, "changed\n");

    expect(collectWorktree(repo).hash).toBe(first.hash);
  });
});

describe("worktree digest v2 file type binding", () => {
  it("distinguishes a file containing symlink:x from a symlink to x", () => {
    const root = makeTempDir("cj-wave8-digest-kind-");
    const repo = path.join(root, "repo");
    const entry = path.join(repo, "entry");

    fs.mkdirSync(repo, { recursive: true });
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(entry, "symlink:x");

    const asFile = collectWorktree(repo);

    expect(asFile.available).toBe(true);
    expect(asFile.digestVersion).toBe(WORKTREE_DIGEST_VERSION);
    expect(asFile.issues).toBeUndefined();
    expect(collectWorktree(repo).hash).toBe(asFile.hash);

    fs.rmSync(entry);
    fs.symlinkSync("x", entry);

    const asLink = collectWorktree(repo);

    expect(asLink.available).toBe(true);
    expect(asLink.digestVersion).toBe(WORKTREE_DIGEST_VERSION);
    expect(asLink.issues).toBeUndefined();
    expect(asLink.hash).not.toBe(asFile.hash);
    expect(collectWorktree(repo).hash).toBe(asLink.hash);
  });

  it("changes the digest when symlink link text changes", () => {
    const root = makeTempDir("cj-wave8-digest-linktext-");
    const repo = path.join(root, "repo");
    const targetA = path.join(root, "a.js");
    const targetB = path.join(root, "b.js");

    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(targetA, "same\n");
    fs.writeFileSync(targetB, "same\n");
    // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.symlinkSync(targetA, path.join(repo, "link.js"));

    const first = collectWorktree(repo);

    expect(first.digestVersion).toBe(WORKTREE_DIGEST_VERSION);

    fs.rmSync(path.join(repo, "link.js"));
    fs.symlinkSync(targetB, path.join(repo, "link.js"));

    expect(collectWorktree(repo).hash).not.toBe(first.hash);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "records read failures as issue entries instead of hashing content",
    () => {
      const repo = makeTempDir("cj-wave8-digest-read-");
      const target = path.join(repo, "a.js");

      // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
      execFileSync("git", ["init", "-q"], { cwd: repo });
      fs.writeFileSync(target, "const a = 1;\n");

      const before = collectWorktree(repo);

      expect(before.issues).toBeUndefined();

      fs.chmodSync(target, 0o000);

      try {
        const failed = collectWorktree(repo);

        expect(failed.available).toBe(true);
        expect(failed.issues).toHaveLength(1);
        expect(failed.issues?.[0]?.path).toBe("a.js");
        expect(failed.issues?.[0]?.reason).toMatch(/^read:/);
        expect(failed.hash).not.toBe(before.hash);
      } finally {
        fs.chmodSync(target, 0o600);
      }
    }
  );
});

describe("fixture execution timeout validation", () => {
  it("throws config RangeError before execution in every helper", () => {
    for (const timeout of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => executeWithGlobals("1;", {}, timeout)).toThrow(RangeError);
      expect(() => runOutcome("1;", timeout)).toThrow(RangeError);
      expect(() => observe("1;", timeout)).toThrow(RangeError);
      expect(() => run("1;", timeout)).toThrow(RangeError);
      expect(() => captureLogs("1;", timeout)).toThrow(RangeError);
    }

    expect(() => executeWithGlobals("1;", {}, { timeoutMs: 0 })).toThrow(
      RangeError
    );
    expect(executeWithGlobals("1;", {}, 100)).toEqual({ ok: true, value: 1 });
  });
});

describe("engine report result validation", () => {
  type ProbeReportInput = Parameters<typeof summarizeRuntimeReport>[0];

  function report(
    results: readonly unknown[],
    overrides: Partial<ProbeReportInput> = {}
  ) {
    const built = {
      runtime: "quickjs",
      configHash: "config",
      environmentHash: "env",
      probeSetHash: "set",
      total: results.length,
      passed: results.length,
      failed: 0,
      status: "pass",
      durationMs: 1,
      digest: "digest",
      groups: {},
      results,
      ...overrides,
    };

    // SAFETY: malformed results are deliberately injected to exercise validation.
    return built as ProbeReportInput;
  }

  it("turns null and missing-field results into failures, not shared probes", () => {
    const nullResult = summarizeRuntimeReport(
      report([null], { passed: 0, failed: 1, status: "fail" })
    );

    expect(nullResult.status).toBe("fail");
    expect(nullResult.sharedProbes).toBe(0);
    expect(nullResult.failures).toContainEqual(
      expect.objectContaining({ id: "results[0]" })
    );

    const missingCategory = summarizeRuntimeReport(
      report([{ id: "probe.no-category", status: "pass" }], {
        passed: 0,
        failed: 1,
        status: "fail",
      })
    );

    expect(missingCategory.status).toBe("fail");
    expect(missingCategory.sharedProbes).toBe(0);
    expect(missingCategory.failures).toContainEqual(
      expect.objectContaining({ id: "probe.no-category" })
    );

    const missingId = summarizeRuntimeReport(
      report([{ category: "codec", status: "pass" }], {
        passed: 0,
        failed: 1,
        status: "fail",
      })
    );

    expect(missingId.status).toBe("fail");
    expect(missingId.failures).toContainEqual(
      expect.objectContaining({ id: "results[0]" })
    );
  });
});

describe("syntax path containment for leading dots", () => {
  it("accepts JSON file names beginning with two dots", async () => {
    const cwd = makeTempDir("cj-wave8-syntax-");

    fs.writeFileSync(path.join(cwd, "..config.json"), '{"ok":true}\n');

    const result = await syntaxLane.run({
      cwd,
      config: mergeConfig(DEFAULT_CONFIG, {
        check: { syntax: { roots: [], jsonFiles: ["..config.json"] } },
      }),
    });

    expect(result.status).toBe("pass");
    expect(result.findings).toEqual([]);
  });
});

describe("output-lint partial skipped transforms", () => {
  interface TestTransformOutcome {
    ok: boolean;
    output?: string | number;
    error?: { name: string; message: string };
  }

  function laneContext(
    cases: readonly { id: string; code: string }[],
    transform: (testCase: { id: string }) => Promise<TestTransformOutcome>
  ) {
    const context = {
      cwd: process.cwd(),
      config: {
        check: {
          lint: { timeoutMs: 60_000 },
          outputLint: { residueLimit: null },
        },
      },
      cases,
      transforms: { get: transform },
    };

    // SAFETY: focused output-lint context only reads config/cases/transforms.
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- partial check context
    return context as never;
  }

  it("fails when a transform fails or returns a non-string output", async () => {
    const cases = [
      { id: "ok", code: "var a = 1;\n" },
      { id: "bad", code: "var b = 2;\n" },
    ];
    const failedRun = await outputLintLane.run(
      laneContext(cases, async (testCase) =>
        testCase.id === "bad"
          ? {
              ok: false as const,
              error: { name: "Error", message: "transform boom" },
            }
          : { ok: true as const, output: "var a = 1;\n" }
      )
    );

    expect(failedRun.status).toBe("fail");
    expect(failedRun.summary).toMatchObject({ linted: 1, skipped: 1 });
    expect(failedRun.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "output-lint-transform-failed",
      })
    );

    const nonStringRun = await outputLintLane.run(
      laneContext(cases, async (testCase) =>
        testCase.id === "bad"
          ? { ok: true as const, output: 42 }
          : { ok: true as const, output: "var a = 1;\n" }
      )
    );

    expect(nonStringRun.status).toBe("fail");
    expect(nonStringRun.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "output-lint-non-string-output",
      })
    );
  });
});

describe("lane status cross-check", () => {
  it("fails pass-status lanes carrying error findings or error objects", async () => {
    const errorFinding = await runLane(
      {
        id: "test/error-finding",
        label: "error-finding",
        category: "test",
        run: async () => ({
          status: "pass",
          summary: {},
          findings: [
            {
              severity: "error",
              code: "boom",
              message: "failed finding with pass status",
            },
          ],
        }),
      },
      {}
    );

    expect(errorFinding.status).toBe("fail");
    expect(errorFinding.findings).toContainEqual(
      expect.objectContaining({ code: "lane-invalid-result" })
    );

    const errorObject = await runLane(
      {
        id: "test/error-object",
        label: "error-object",
        category: "test",
        run: async () => ({
          status: "pass",
          summary: {},
          error: { name: "Error", message: "should not pass" },
        }),
      },
      {}
    );

    expect(errorObject.status).toBe("fail");

    const warningOnly = await runLane(
      {
        id: "test/warning",
        label: "warning",
        category: "test",
        run: async () => ({
          status: "pass",
          summary: {},
          findings: [{ severity: "warning", code: "legacy", message: "warn" }],
        }),
      },
      {}
    );

    expect(warningOnly.status).toBe("pass");
    expect(
      laneHasFailures({
        total: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        missing: 0,
        findings: { error: 1, warn: 0, info: 0 },
      })
    ).toBe(true);
    expect(laneHasFailures(summarizeLaneResults([errorFinding]))).toBe(true);
  });
});

describe("simulation non-divergent coverage", () => {
  function simulationContext(cases: readonly TestCase[], minimum: number) {
    const context = {
      cases,
      config: {
        execute: { timeoutMs: 200, maxDepth: 8, maxEntries: 1000 },
        validate: { simulation: { minExpectedCases: minimum } },
      },
      transforms: createTransformCache({
        deobfuscateAsync: async (code) => (code === "0;" ? "1;" : code),
      }),
    };

    // SAFETY: simulationLane only reads cases, config and transforms.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- partial simulation lane context
    return context as unknown as StageContext;
  }

  const divergentCase: TestCase = {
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
  const normalCase: TestCase = {
    id: "simulation/normal",
    kind: "semantic",
    code: "1;",
    options: {},
    capabilities: {},
    expected: { value: "1" },
  };

  it("does not count intended divergences toward the minimum", async () => {
    const divergentOnly = await simulationLane.run(
      simulationContext([divergentCase], 1)
    );

    expect(divergentOnly.status).toBe("fail");
    expect(divergentOnly.summary.coverageOk).toBe(false);
    expect(divergentOnly.summary.validatedNonDivergent).toBe(0);
    expect(divergentOnly.summary.divergentCases).toBe(1);
    expect(divergentOnly.findings).toContainEqual(
      expect.objectContaining({ code: "simulation-insufficient-coverage" })
    );

    const mixed = await simulationLane.run(
      simulationContext([divergentCase, normalCase], 1)
    );

    expect(mixed.status).toBe("pass");
    expect(mixed.summary.validatedNonDivergent).toBe(1);
    expect(mixed.summary.divergentCases).toBe(1);
  });
});

describe("formal law coverage and domains", () => {
  it("counts proved laws and passing spot checks for coverage", async () => {
    const result = await formalLane.run();

    expect(result.status).toBe("pass");
    expect(result.summary.proved).toBe(result.summary.laws);
    expect(result.summary.spotChecksPassed).toBe(result.summary.spotChecks);
    expect(result.summary.lawsCoverageOk).toBe(true);
    expect(result.summary.spotCoverageOk).toBe(true);
  }, 30_000);
});
