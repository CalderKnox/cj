import type { LaneFinding } from "../lanes.js";
import type { TestLane, TestLaneContext } from "./helpers.js";
import { compareBehavior, executionSnapshot } from "./helpers.js";

/** 一个组合维度：键名与至少一个可选值。 */
interface Dimension {
  key: string;
  values: readonly [boolean | number, ...(boolean | number)[]];
}

const DIMENSIONS: readonly Dimension[] = [
  { key: "compact", values: [false, true] },
  { key: "comments", values: [true, false] },
  { key: "maxRounds", values: [1, 4] },
  { key: "maxPasses", values: [1, 10] },
];

/**
 * 组合测试：对选项做 pairwise 组合，验证不同配置下语义仍然一致。
 */
export const combinatorialLane = {
  id: "test/combinatorial",
  label: "组合测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const { maxCases } = ctx.config.test.combinatorial;
    const combinations = pairwise(DIMENSIONS);

    const eligible = ctx.cases.filter(
      (testCase) =>
        testCase.capabilities?.differential !== false &&
        !testCase.options?.sandbox &&
        testCase.options?.sourceType !== "module"
    );

    const selected = eligible.slice(0, maxCases);

    if (selected.length === 0) {
      return {
        status: "fail",
        summary: { cases: 0, combinations: combinations.length, executed: 0 },
        findings: [
          {
            severity: "error",
            code: "combinatorial-no-cases",
            message: "没有可用于组合测试的语料",
          },
        ],
      };
    }

    const findings: LaneFinding[] = [];
    let executed = 0;
    let mismatched = 0;

    for (const testCase of selected) {
      for (const combination of combinations) {
        const options = { ...testCase.options, ...combination };

        const fresh = await ctx.transforms.fresh(
          { ...testCase, options },
          testCase.code
        );

        executed++;

        if (!fresh.ok) {
          mismatched++;
          findings.push({
            severity: "error",
            code: "combinatorial-transform-error",
            file: testCase.id,
            message: JSON.stringify(combination),
            evidence: { options: combination, error: fresh.error },
          });
          continue;
        }

        const comparison = compareBehavior(
          ctx,
          testCase.code,
          fresh.output,
          `${testCase.id}-combinatorial.js`
        );

        if (!comparison.comparable || !comparison.matched) {
          mismatched++;
          findings.push({
            severity: "error",
            code: comparison.comparable
              ? "combinatorial-mismatch"
              : "combinatorial-truncated",
            file: testCase.id,
            message: "选项组合下语义不一致",
            evidence: {
              options: combination,
              original: executionSnapshot(comparison.original),
              transformed: executionSnapshot(comparison.transformed),
            },
          });
        }
      }
    }

    return {
      status: mismatched > 0 ? "fail" : "pass",
      summary: {
        cases: selected.length,
        combinations: combinations.length,
        executed,
        mismatched,
      },
      findings,
    };
  },
} satisfies TestLane;

/** 生成覆盖任意两个维度取值对的 pairwise 组合。其余维度取首值。 */
function pairwise(dimensions: readonly Dimension[]) {
  const combinations: Record<string, boolean | number>[] = [];
  const seen = new Set<string>();

  for (let left = 0; left < dimensions.length; left++) {
    for (let right = left + 1; right < dimensions.length; right++) {
      const leftDimension = dimensions[left];
      const rightDimension = dimensions[right];

      if (!leftDimension || !rightDimension) {
        continue;
      }

      for (const leftValue of leftDimension.values) {
        for (const rightValue of rightDimension.values) {
          const combination: Record<string, boolean | number> = {};

          for (const dimension of dimensions) {
            combination[dimension.key] = dimension.values[0];
          }

          combination[leftDimension.key] = leftValue;
          combination[rightDimension.key] = rightValue;

          const key = JSON.stringify(combination);

          if (seen.has(key)) {
            continue;
          }

          seen.add(key);
          combinations.push(combination);
        }
      }
    }
  }

  return combinations;
}
