import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseChildSize,
  parseRepeat,
  parseSizes,
} from "./optimization/cfa-scale-benchmark.js";
import { parseArgs as parseBundleArgs } from "./optimization/investigate-bundle-benchmark.js";
import { expectSameBehavior } from "./rebuild/helpers.js";
import {
  CaseModuleError,
  createCaseRegistry,
} from "./reconstruction/cases/contract.js";
import { runBenchmarkCli, writeReport } from "./reconstruction/cli-output.js";
import {
  measureReconstruction,
  ratio,
  tokenize,
  treeDistance,
} from "./reconstruction/fidelity.js";
import { sha256, stableStringify } from "./vv/harness/stable.js";

describe("fidelity metric fail-closed hardening", () => {
  it("never treats array versus non-array comparisons as equal", () => {
    expect(treeDistance([], 5)).toBeGreaterThan(0);
    expect(treeDistance(5, [])).toBeGreaterThan(0);
    expect(treeDistance([], [])).toBe(0);
    expect(treeDistance([null], [])).toBeGreaterThan(0);
  });

  it("tokenizes regexps and numbers without object collapse or precision loss", () => {
    expect(tokenize("/ab+c/gi")[0]).toBe("regexp:/ab+c/gi");
    expect(tokenize("/ab+c/gi")).not.toEqual(tokenize("/ab+c/g"));
    expect(tokenize("9007199254740993")[0]).toBe("num:9007199254740993");
    expect(tokenize("9007199254740993")).not.toEqual(
      tokenize("9007199254740992")
    );
    expect(tokenize("1e3")).toEqual(tokenize("1000"));
    expect(tokenize("0x10")).toEqual(tokenize("16"));
  });

  it("returns a zero recovery ratio for empty or invalid sizes", () => {
    expect(ratio(0, 0)).toBe(0);
    expect(ratio(2, 0)).toBe(0);
    expect(ratio(Number.NaN, 10)).toBe(0);
    expect(ratio(0, 5)).toBe(1);
    expect(ratio(5, 5)).toBe(0);
  });

  it("fails closed instead of throwing on malformed source input", () => {
    const metrics = measureReconstruction("a +", "a +");

    expect(metrics.ok).toBe(false);
    expect(metrics.exact).toBe(false);
    expect(metrics.error).toBeTruthy();
    expect(metrics.ast.equal).toBe(false);
    expect(metrics.ast.recovery).toBe(0);
    expect(metrics.tokens.recovery).toBe(0);
    expect(metrics.residue.before).toBeNull();
  });

  it("keeps successful metrics intact", () => {
    const metrics = measureReconstruction("a + 1", "a + 1");

    expect(metrics.ok).toBe(true);
    expect(metrics.error).toBeNull();
    expect(metrics.exact).toBe(true);
    expect(metrics.ast.distance).toBe(0);
    expect(metrics.tokens.distance).toBe(0);
    expect(metrics.residue.before).toBeTypeOf("number");
  });
});

describe("rebuild expectSameBehavior hardening", () => {
  it("accepts complete matching executions", () => {
    const { before, after } = expectSameBehavior(
      "console.log(1);",
      "console.log(1);"
    );

    expect(before.ok).toBe(true);
    expect(after.ok).toBe(true);
  });

  it("rejects timed out or truncated observations even when equal", () => {
    expect(() =>
      expectSameBehavior("while (true) {}", "while (true) {}", "loop")
    ).toThrow(/complete observation/);
    expect(() =>
      expectSameBehavior(
        "console.log(Array.from({ length: 1500 }, (_, i) => i));",
        "console.log(Array.from({ length: 1500 }, (_, i) => i));",
        "truncated"
      )
    ).toThrow(/complete observation/);
    expect(() =>
      expectSameBehavior(
        "throw new Error('left');",
        "throw new Error('right');",
        "mismatch"
      )
    ).toThrow(/mismatch/);
  });
});

describe("reconstruction CLI output hardening", () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("awaits the benchmark promise and preserves exit codes", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(runBenchmarkCli(Promise.resolve(3), 2)).resolves.toBe(3);
    expect(process.exitCode).toBe(3);

    await expect(
      runBenchmarkCli(Promise.reject(new Error("boom")), 4)
    ).resolves.toBe(4);
    expect(process.exitCode).toBe(4);

    await expect(
      runBenchmarkCli(() => {
        throw new Error("sync failure");
      }, 5)
    ).resolves.toBe(5);
    expect(process.exitCode).toBe(5);
    expect(stderr).toHaveBeenCalledWith(expect.any(String));
  });

  it("fails closed on invalid returned or fallback exit codes", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(runBenchmarkCli(Promise.resolve(Number.NaN), 0)).resolves.toBe(
      1
    );
    expect(process.exitCode).toBe(1);
  });

  it("validates serialized reports before writing any artifact", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-wave7-"));
    const out = path.join(directory, "report.json");

    try {
      expect(() =>
        writeReport(undefined, { out, json: true }, () => "table")
      ).toThrow(/serialize/i);
      expect(fs.existsSync(out)).toBe(false);

      expect(() =>
        writeReport({ value: 1n }, { out, json: true }, () => "table")
      ).toThrow(/serialization failed/i);
      expect(fs.existsSync(out)).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("writes complete JSON artifacts and rendered output", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-wave7-"));
    const out = path.join(directory, "report.json");
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    try {
      writeReport({ ok: true }, { out, json: true }, () => "unused", "\n");

      const serialized = JSON.stringify({ ok: true }, null, 2);

      expect(fs.readFileSync(out, "utf8")).toBe(`${serialized}\n`);
      expect(stdout).toHaveBeenCalledWith(`${serialized}\n`);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("case contract generation validation", () => {
  const variants = [
    {
      name: "first",
      verdict: "accept" as const,
      reason: null,
      check: "check",
      code: null,
    },
    {
      name: "second",
      verdict: "accept" as const,
      reason: null,
      check: "check",
      code: null,
    },
  ];

  function makeRegistry() {
    return createCaseRegistry([
      {
        id: "synthetic",
        kind: "synthetic",
        resolver: "resolveSynthetic",
        variants,
        generate({
          seed = 1,
          index = 0,
        }: { seed?: number; index?: number } = {}) {
          const variant = variants[index % variants.length];

          if (!variant) {
            throw new Error("expected variant");
          }

          const original = `console.log(${seed});`;
          const obfuscated = `console.log(${seed} + ${index});`;
          const config = {
            kind: "synthetic",
            seed,
            index,
            variant: variant.name,
            verdict: variant.verdict,
          };
          const testCase = {
            id: `synthetic-${variant.name}-${seed}-${index}`,
            kind: "synthetic",
            variant: variant.name,
            verdict: variant.verdict,
            env: {},
            original,
            obfuscated,
            config,
            provenance: {
              originalHash: sha256(original),
              obfuscatedHash: sha256(obfuscated),
              configHash: sha256(stableStringify(config)),
            },
          };

          return index === 1 ? { ...testCase, kind: "broken" } : testCase;
        },
      },
    ]);
  }

  function caseErrorCode(run: () => void) {
    try {
      run();
    } catch (error) {
      if (error instanceof CaseModuleError) {
        return error.code;
      }

      throw error;
    }

    throw new Error("expected CaseModuleError");
  }

  it("validates seed and index on generateCase and generateCases", () => {
    const registry = makeRegistry();

    expect(
      caseErrorCode(() =>
        registry.generateCase("synthetic", { seed: 1.5, index: 0 })
      )
    ).toBe("case-registry-seed");
    expect(
      caseErrorCode(() => registry.generateCase("synthetic", { index: -1 }))
    ).toBe("case-registry-index");
    expect(
      caseErrorCode(() => registry.generateCases("synthetic", { seed: 1.5 }))
    ).toBe("case-registry-seed");
    expect(
      caseErrorCode(() =>
        registry.generateCases("synthetic", { seed: 1, count: -1 })
      )
    ).toBe("case-registry-count");
  });

  it("validates non-default variant outputs during generation", () => {
    const registry = makeRegistry();

    expect(registry.generateCase("synthetic", { seed: 2, index: 0 }).kind).toBe(
      "synthetic"
    );
    expect(
      caseErrorCode(() => registry.generateCases("synthetic", { seed: 2 }))
    ).toBe("case-module-case-kind");
    expect(
      caseErrorCode(() =>
        registry.generateCase("synthetic", { seed: 2, index: 1 })
      )
    ).toBe("case-module-case-kind");
  });
});

describe("optimization benchmark argument hardening", () => {
  it("requires valid positive integer CFA benchmark arguments", () => {
    expect(parseSizes([])).toEqual([1000, 10000, 50000, 100000]);
    expect(parseSizes(["--sizes", "25, 50"])).toEqual([25, 50]);
    expect(parseRepeat([])).toBe(3);
    expect(parseRepeat(["--repeat", "2"])).toBe(2);
    expect(parseChildSize([])).toBeNull();
    expect(parseChildSize(["--child", "12"])).toBe(12);

    for (const argv of [
      ["--sizes"],
      ["--sizes", ""],
      ["--sizes", "10,bad"],
      ["--sizes", "10,0"],
      ["--sizes", "10,-1"],
      ["--sizes", "1.5"],
      ["--sizes", "10,"],
    ]) {
      expect(() => parseSizes(argv), argv.join(" ")).toThrow(/sizes/);
    }

    for (const argv of [
      ["--repeat"],
      ["--repeat", "0"],
      ["--repeat", "-1"],
      ["--repeat", "abc"],
      ["--repeat", "1.5"],
    ]) {
      expect(() => parseRepeat(argv), argv.join(" ")).toThrow(/repeat/);
    }

    for (const argv of [["--child"], ["--child", "0"], ["--child", "abc"]]) {
      expect(() => parseChildSize(argv), argv.join(" ")).toThrow(/child/);
    }
  });

  it("rejects unknown or malformed investigate bundle benchmark options", () => {
    const defaults = parseBundleArgs([]);

    expect(defaults).toMatchObject({
      file: "sample/mssdk.min.js",
      repeat: 3,
      timeoutMs: 300_000,
      maxOldSpaceMb: 4_096,
      configs: ["default", "no-cpg"],
      mode: "investigate",
      legacy: false,
      cfa: false,
      child: false,
      baselineModule: null,
    });

    const parsed = parseBundleArgs([
      "--file",
      "bundle.js",
      "--repeat",
      "2",
      "--timeout-ms",
      "5000",
      "--max-old-space-mb",
      "512",
      "--config",
      "no-cpg",
      "--cfa",
      "--legacy",
      "--mode",
      "cfa",
    ]);

    expect(parsed).toMatchObject({
      file: "bundle.js",
      repeat: 2,
      timeoutMs: 5000,
      maxOldSpaceMb: 512,
      configs: ["no-cpg"],
      mode: "cfa",
      cfa: true,
      legacy: true,
    });

    const child = parseBundleArgs([
      "--child",
      "--mode",
      "cfa",
      "--config",
      "no-cpg",
      "--repeat",
      "1",
    ]);

    expect(child).toMatchObject({
      child: true,
      mode: "cfa",
      configs: ["no-cpg"],
      configName: "no-cpg",
      repeat: 1,
    });

    for (const argv of [
      ["--file"],
      ["--file", ""],
      ["--file", "--repeat", "1"],
      ["--config"],
      ["--config", ""],
      ["--config", "unknown"],
      ["--config", "default,"],
      ["--repeat"],
      ["--repeat", "0"],
      ["--repeat", "abc"],
      ["--timeout-ms", "0"],
      ["--timeout-ms", "abc"],
      ["--max-old-space-mb", "0"],
      ["--max-old-space-mb", "abc"],
      ["--mode", "bogus"],
      ["--bogus"],
      ["--child", "--config", "default,no-cpg"],
      ["--module"],
      ["--baseline-module"],
    ]) {
      expect(() => parseBundleArgs(argv), argv.join(" ")).toThrow(
        /requires|unknown|must|value/
      );
    }
  });
});
