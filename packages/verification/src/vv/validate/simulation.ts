import { execute } from "../harness/execute.js";
import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";
import { executionSnapshot } from "../test-lanes/helpers.js";

/**
 * 模型仿真验证：用独立维护的 expected 模型（预言机）检验输出，
 * 同时校验模型本身与原程序一致，避免“模型写错了也算通过”。
 */
export const simulationLane = {
  id: "validate/simulation",
  label: "仿真验证",
  category: "validate",
  async run(ctx: StageContext) {
    const minimum = ctx.config.validate.simulation.minExpectedCases;

    const cases = ctx.cases.filter(
      (testCase) => testCase.expected?.value !== undefined
    );

    const findings: LaneFinding[] = [];
    let checked = 0;
    let modelMismatched = 0;
    let outputMismatched = 0;

    for (const testCase of cases) {
      const expected = testCase.expected;

      if (expected === undefined) {
        continue;
      }

      const options = {
        timeoutMs: ctx.config.execute.timeoutMs,
        maxDepth: ctx.config.execute.maxDepth,
        maxEntries: ctx.config.execute.maxEntries,
        filename: `${testCase.id.replaceAll(/[^\w.-]+/g, "_")}.js`,
      };

      const original = execute(testCase.code, options);
      const intendedDivergence = testCase.capabilities?.differential === false;

      // 声明式分歧 case 的 expected 描述“输出应有的新语义”，原程序本来
      // 就应当不同；其余 case 才校验模型与原程序一致。
      if (
        !intendedDivergence &&
        (original.truncated || original.value !== expected.value)
      ) {
        modelMismatched++;
        findings.push({
          severity: "error",
          code: "simulation-model-mismatch",
          file: testCase.id,
          message: "expected 模型与原程序不一致",
          evidence: {
            expected: expected.value,
            original: executionSnapshot(original),
          },
        });
        continue;
      }

      const outcome = await ctx.transforms.get(testCase);

      if (!outcome.ok) {
        outputMismatched++;
        findings.push({
          severity: "error",
          code: "simulation-transform-error",
          file: testCase.id,
          message: outcome.error.message,
        });
        continue;
      }

      const transformed = execute(outcome.output, options);
      checked++;

      if (transformed.truncated || transformed.value !== expected.value) {
        outputMismatched++;
        findings.push({
          severity: "error",
          code: "simulation-output-mismatch",
          file: testCase.id,
          message: `输出不符合模型：期望 ${truncate(expected.value, 200)}`,
          evidence: { transformed: executionSnapshot(transformed) },
        });
      }
    }

    const coverageOk = checked >= minimum;

    return {
      status:
        modelMismatched > 0 || outputMismatched > 0 || !coverageOk
          ? "fail"
          : "pass",
      summary: {
        modelCases: cases.length,
        checked,
        minimum,
        coverageOk,
        modelMismatched,
        outputMismatched,
      },
      findings: coverageOk
        ? findings
        : [
            ...findings,
            {
              severity: "error",
              code: "simulation-insufficient-coverage",
              message: `expected 模型覆盖 ${checked} 个 case，低于最低要求 ${minimum}`,
            },
          ],
    };
  },
};
