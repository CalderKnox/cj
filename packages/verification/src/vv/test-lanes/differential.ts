import type { LaneFinding } from "../lanes.js";
import type { TestLane, TestLaneContext } from "./helpers.js";
import { compareBehavior, executionSnapshot } from "./helpers.js";

/** 差分测试：原程序 vs 去混淆输出的运行时行为。 */
export const differentialLane = {
  id: "test/differential",
  label: "差分测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const cases = ctx.cases.filter(
      (testCase) => testCase.capabilities?.differential !== false
    );

    const findings: LaneFinding[] = [];
    let checked = 0;
    let matched = 0;
    let mismatched = 0;
    let unverified = 0;

    for (const testCase of cases) {
      const outcome = await ctx.transforms.get(testCase);

      if (!outcome.ok) {
        mismatched++;
        findings.push({
          severity: "error",
          code: "differential-transform-error",
          file: testCase.id,
          message: outcome.error?.message ?? "transform failed",
        });
        continue;
      }

      const comparison = compareBehavior(
        ctx,
        testCase.code,
        outcome.output,
        `${testCase.id}.js`
      );

      checked++;

      if (!comparison.comparable) {
        unverified++;
        findings.push({
          severity: "error",
          code: "differential-truncated",
          file: testCase.id,
          message: "执行结果超出比较上限，无法证明等价",
        });
        continue;
      }

      if (comparison.matched) {
        matched++;
      } else {
        mismatched++;
        findings.push({
          severity: "error",
          code: "differential-mismatch",
          file: testCase.id,
          message: "原程序与输出的运行时行为不一致",
          evidence: {
            original: executionSnapshot(comparison.original),
            transformed: executionSnapshot(comparison.transformed),
          },
        });
      }
    }

    return {
      status: mismatched > 0 || unverified > 0 ? "fail" : "pass",
      summary: {
        cases: cases.length,
        checked,
        matched,
        mismatched,
        unverified,
      },
      findings,
    };
  },
} satisfies TestLane;
