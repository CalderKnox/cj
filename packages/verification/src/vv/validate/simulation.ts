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
    const findings: LaneFinding[] = [];

    if (!Number.isInteger(minimum) || minimum < 1) {
      findings.push({
        severity: "error",
        code: "simulation-invalid-minimum",
        message: `minExpectedCases 必须是正整数，实际为 ${String(minimum)}`,
      });
    }

    const expectedCases: {
      testCase: (typeof ctx.cases)[number];
      value: string;
    }[] = [];
    let invalidExpected = 0;

    for (const testCase of ctx.cases) {
      if (testCase.expected === undefined) {
        continue;
      }

      const expected: unknown = testCase.expected;
      const value =
        typeof expected === "object" && expected !== null
          ? Reflect.get(expected, "value")
          : undefined;

      if (typeof value !== "string") {
        invalidExpected++;
        findings.push({
          severity: "error",
          code: "simulation-invalid-expected",
          file: testCase.id,
          message: "expected 模型必须包含字符串 value",
          evidence: { value: typeof value === "string" ? value : null },
        });
        continue;
      }

      expectedCases.push({ testCase, value });
    }

    let checked = 0;
    let validatedNonDivergent = 0;
    let modelMismatched = 0;
    let outputMismatched = 0;
    const divergentCases: {
      id: string;
      expected: string;
      differentialReason: string | null;
      original: ReturnType<typeof executionSnapshot>;
      transformed: ReturnType<typeof executionSnapshot> | null;
    }[] = [];

    for (const { testCase, value } of expectedCases) {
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
        (original.truncated || original.value !== value)
      ) {
        modelMismatched++;
        findings.push({
          severity: "error",
          code: "simulation-model-mismatch",
          file: testCase.id,
          message: "expected 模型与原程序不一致",
          evidence: {
            expected: value,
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

        if (intendedDivergence) {
          divergentCases.push({
            id: testCase.id,
            expected: value,
            differentialReason:
              testCase.capabilities?.differentialReason ?? null,
            original: executionSnapshot(original),
            transformed: null,
          });
        }

        continue;
      }

      const transformed = execute(outcome.output, options);
      const outputMatched =
        !transformed.truncated && transformed.value === value;

      checked++;

      if (intendedDivergence) {
        divergentCases.push({
          id: testCase.id,
          expected: value,
          differentialReason: testCase.capabilities?.differentialReason ?? null,
          original: executionSnapshot(original),
          transformed: executionSnapshot(transformed),
        });
      } else if (outputMatched) {
        // 只有真正校验过模型与原程序一致且输出符合模型的非分歧 case 才
        // 计入最低覆盖率；声明式分歧只作为诊断证据保留。
        validatedNonDivergent++;
      }

      if (!outputMatched) {
        outputMismatched++;
        findings.push({
          severity: "error",
          code: "simulation-output-mismatch",
          file: testCase.id,
          message: `输出不符合模型：期望 ${truncate(value, 200)}`,
          evidence: {
            expected: value,
            transformed: executionSnapshot(transformed),
          },
        });
      }
    }

    const coverageOk =
      Number.isInteger(minimum) &&
      minimum >= 1 &&
      validatedNonDivergent >= minimum;

    if (!coverageOk) {
      findings.push({
        severity: "error",
        code: "simulation-insufficient-coverage",
        message: `非分歧模型覆盖 ${validatedNonDivergent} 个 case，低于最低要求 ${String(
          minimum
        )}`,
      });
    }

    const failed =
      modelMismatched > 0 ||
      outputMismatched > 0 ||
      invalidExpected > 0 ||
      !coverageOk;

    return {
      status: failed ? "fail" : "pass",
      summary: {
        modelCases: expectedCases.length,
        invalidExpected,
        checked,
        validatedNonDivergent,
        minimum,
        coverageOk,
        modelMismatched,
        outputMismatched,
        divergentCases: divergentCases.length,
        divergences: divergentCases,
      },
      findings,
    };
  },
};
