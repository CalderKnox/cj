import { deobfuscate } from "cj";
import fc from "fast-check";

import { execute } from "../harness/execute.js";
import type { LaneFinding } from "../lanes.js";
import type { TestLane, TestLaneContext } from "./helpers.js";

/** 属性测试：对常量折叠 / 字符串 / 条件 / 查表施加任意输入，验证输出值。 */
export const propertyLane = {
  id: "test/property",
  label: "属性测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const { runs } = ctx.config.test.property;
    const { seed } = ctx.config.test.fuzz;

    const properties: readonly { id: string; run: () => void }[] = [
      {
        id: "constant-arithmetic",
        run() {
          fc.assert(
            fc.property(
              fc.integer({ min: -1_000_000, max: 1_000_000 }),
              fc.integer({ min: -1_000_000, max: 1_000_000 }),
              (a, b) => {
                const code = `(function () { return ((${a} * 2 + ${b}) | 0); })();`;

                return (
                  execute(deobfuscate(code)).value === String((a * 2 + b) | 0)
                );
              }
            ),
            { numRuns: runs, seed }
          );
        },
      },
      {
        id: "boolean-condition",
        run() {
          fc.assert(
            fc.property(fc.integer(), fc.integer(), (a, b) => {
              const code = `(function () { return ${a} > ${b} ? !0 : !1; })();`;

              return execute(deobfuscate(code)).value === String(a > b);
            }),
            { numRuns: runs, seed }
          );
        },
      },
      {
        id: "string-concatenation",
        run() {
          fc.assert(
            fc.property(
              fc.string({ maxLength: 20 }),
              fc.string({ maxLength: 20 }),
              (a, b) => {
                const code = `(function () { return ${JSON.stringify(a)} + ${JSON.stringify(b)}; })();`;

                return (
                  execute(deobfuscate(code)).value === JSON.stringify(a + b)
                );
              }
            ),
            { numRuns: runs, seed }
          );
        },
      },
      {
        id: "literal-table",
        run() {
          fc.assert(
            fc.property(
              fc.array(fc.integer(), { minLength: 1, maxLength: 5 }),
              fc.nat(),
              (table, rawIndex) => {
                const index = rawIndex % table.length;
                const code = `(function () { var t = ${JSON.stringify(table)}; return t.length + ":" + t[${index}]; })();`;

                return (
                  execute(deobfuscate(code)).value ===
                  JSON.stringify(`${table.length}:${table[index]}`)
                );
              }
            ),
            { numRuns: runs, seed }
          );
        },
      },
    ];

    const findings: LaneFinding[] = [];
    let passed = 0;

    for (const property of properties) {
      try {
        property.run();
        passed++;
      } catch (error) {
        findings.push({
          severity: "error",
          code: "property-failed",
          file: property.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        properties: properties.length,
        passed,
        failed: findings.length,
        runs,
        seed,
      },
      findings,
    };
  },
} satisfies TestLane;
