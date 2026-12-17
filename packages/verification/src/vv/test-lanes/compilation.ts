import vm from "node:vm";

import { truncate } from "../harness/stable.js";
import { parseCode } from "../harness/static-analysis.js";
import type { LaneFinding } from "../lanes.js";
import type { TestLane, TestLaneContext } from "./helpers.js";

/** 编译测试：输出不仅能解析，还应能通过 V8 的脚本编译。 */
export const compilationLane = {
  id: "test/compilation",
  label: "编译测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const findings: LaneFinding[] = [];
    let compiled = 0;
    let parsedModules = 0;

    if (ctx.cases.length === 0) {
      findings.push({
        severity: "error",
        code: "compile-no-cases",
        message: "编译测试没有可用的语料 case",
      });
    }

    for (const testCase of ctx.cases) {
      const outcome = await ctx.transforms.get(testCase);

      if (!outcome.ok) {
        findings.push({
          severity: "error",
          code: "compile-transform-error",
          file: testCase.id,
          message: outcome.error?.message ?? "transform failed",
        });
        continue;
      }

      const sourceType = testCase.options?.sourceType ?? "unambiguous";

      if (sourceType === "module") {
        const parsed = parseCode(outcome.output, { sourceType: "module" });

        if (parsed.ok) {
          parsedModules++;
        } else {
          findings.push({
            severity: "error",
            code: "compile-module-error",
            file: testCase.id,
            message: parsed.error.message,
          });
        }

        continue;
      }

      try {
        new vm.Script(outcome.output, { filename: `${testCase.id}.js` });
        compiled++;
      } catch (error) {
        findings.push({
          severity: "error",
          code: "compile-error",
          file: testCase.id,
          message: error instanceof Error ? error.message : String(error),
          evidence: { output: truncate(outcome.output, 2000) },
        });
      }
    }

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        cases: ctx.cases.length,
        compiled,
        parsedModules,
        failed: findings.filter(
          (finding) => finding.code !== "compile-no-cases"
        ).length,
        minimum: 1,
        coverageOk: ctx.cases.length >= 1,
      },
      findings,
    };
  },
} satisfies TestLane;
