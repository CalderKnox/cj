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

    const configuredMinimum = ctx.config.verify?.minDifferentialCases;
    const validMinimum =
      configuredMinimum === undefined ||
      (typeof configuredMinimum === "number" &&
        Number.isFinite(configuredMinimum) &&
        Number.isInteger(configuredMinimum) &&
        configuredMinimum >= 0);
    const minimum = validMinimum ? Math.max(1, configuredMinimum ?? 0) : 1;

    if (!validMinimum) {
      findings.push({
        severity: "error",
        code: "differential-invalid-minimum",
        message: `minDifferentialCases 必须是有限非负整数: ${String(configuredMinimum)}`,
      });
    }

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

    const coverageOk =
      validMinimum && cases.length >= minimum && checked >= minimum;

    if (validMinimum && !coverageOk) {
      findings.push({
        severity: "error",
        code: "differential-insufficient-coverage",
        message: `差分测试覆盖不足：cases=${cases.length}, checked=${checked}, 最低要求=${minimum}`,
      });
    }

    return {
      status:
        mismatched > 0 ||
        unverified > 0 ||
        !coverageOk ||
        findings.some((finding) => finding.severity === "error")
          ? "fail"
          : "pass",
      summary: {
        cases: cases.length,
        checked,
        matched,
        mismatched,
        unverified,
        minimum,
        coverageOk,
      },
      findings,
    };
  },
} satisfies TestLane;
