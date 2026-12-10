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
    const programs = generatePrograms({ count: cases, seed });
    const findings: LaneFinding[] = [];
    let matched = 0;
    let mismatched = 0;
    let transformErrors = 0;
    let parseErrors = 0;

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
        mismatched > 0 || transformErrors > 0 || parseErrors > 0
          ? "fail"
          : "pass",
      summary: {
        seed,
        programs: programs.length,
        matched,
        mismatched,
        transformErrors,
        parseErrors,
      },
      findings,
    };
  },
} satisfies TestLane;
