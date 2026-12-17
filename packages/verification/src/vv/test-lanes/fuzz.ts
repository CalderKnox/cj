import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import { generatePrograms } from "./generators.js";
import type { TestLane, TestLaneContext } from "./helpers.js";
import { compareBehavior, executionSnapshot } from "./helpers.js";

/** 模糊测试：seeded 随机程序 + 去混淆 + 差分执行。 */
export const fuzzLane = {
  id: "test/fuzz",
  label: "模糊测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const { cases, seed } = ctx.config.test.fuzz;
    const configuredCases = cases;
    const validCases =
      typeof configuredCases === "number" &&
      Number.isFinite(configuredCases) &&
      Number.isInteger(configuredCases) &&
      configuredCases >= 1;
    const validSeed =
      typeof seed === "number" &&
      Number.isFinite(seed) &&
      Number.isInteger(seed) &&
      seed >= 0;
    const findings: LaneFinding[] = [];
    let matched = 0;
    let mismatched = 0;
    let transformErrors = 0;
    let parseErrors = 0;

    if (!validCases) {
      findings.push({
        severity: "error",
        code: "fuzz-invalid-cases",
        message: `fuzz.cases 必须是正整数: ${String(configuredCases)}`,
      });
    }

    if (!validSeed) {
      findings.push({
        severity: "error",
        code: "fuzz-invalid-seed",
        message: `fuzz.seed 必须是有限非负整数: ${String(seed)}`,
      });
    }

    const programs = validCases
      ? generatePrograms({ count: configuredCases, seed })
      : [];

    if (validCases && programs.length !== configuredCases) {
      findings.push({
        severity: "error",
        code: "fuzz-program-count-mismatch",
        message: `生成程序数 ${programs.length} 与配置 cases=${configuredCases} 不一致`,
      });
    }

    if (validCases && programs.length === 0) {
      findings.push({
        severity: "error",
        code: "fuzz-no-programs",
        message: "模糊测试没有生成任何程序",
      });
    }

    for (const [index, code] of programs.entries()) {
      const fresh = await ctx.transforms.fresh(
        { id: `fuzz/${index}`, code, options: {} },
        code
      );

      if (!fresh.ok) {
        transformErrors++;
        findings.push({
          severity: "error",
          code: "fuzz-transform-error",
          file: `fuzz/${index}`,
          message: fresh.error?.message ?? "transform failed",
          evidence: { code: truncate(code, 1500) },
        });
        continue;
      }

      const parsed = ctx.analyze(fresh.output, {});

      if (!parsed.parse.ok) {
        parseErrors++;
        findings.push({
          severity: "error",
          code: "fuzz-parse-error",
          file: `fuzz/${index}`,
          message: parsed.parse.error.message,
          evidence: {
            code: truncate(code, 1500),
            output: truncate(fresh.output, 1500),
          },
        });
        continue;
      }

      const comparison = compareBehavior(
        ctx,
        code,
        fresh.output,
        `fuzz-${index}.js`
      );

      if (comparison.comparable && comparison.matched) {
        matched++;
        continue;
      }

      mismatched++;
      findings.push({
        severity: "error",
        code: comparison.comparable ? "fuzz-mismatch" : "fuzz-truncated",
        file: `fuzz/${index}`,
        message: "随机程序在去混淆后行为不一致",
        evidence: {
          code: truncate(code, 2000),
          original: executionSnapshot(comparison.original),
          transformed: executionSnapshot(comparison.transformed),
        },
      });
    }

    return {
      status:
        findings.length > 0 ||
        mismatched > 0 ||
        transformErrors > 0 ||
        parseErrors > 0
          ? "fail"
          : "pass",
      summary: {
        seed,
        programs: programs.length,
        configuredCases,
        matched,
        mismatched,
        transformErrors,
        parseErrors,
        coverageOk: validCases && programs.length >= configuredCases,
      },
      findings,
    };
  },
} satisfies TestLane;
