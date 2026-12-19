import { deobfuscate } from "cj";
import fc from "fast-check";

import { execute } from "../harness/execute.js";
import type { LaneFinding } from "../lanes.js";
import { resolveSeedMatrix, saveFailureArtifact } from "./failure-evidence.js";
import type { FailureArtifact } from "./failure-evidence.js";
import type { TestLane, TestLaneContext } from "./helpers.js";

/** 属性测试：对常量折叠 / 字符串 / 条件 / 查表施加任意输入，验证输出值。 */
export const propertyLane = {
  id: "test/property",
  label: "属性测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const { runs, seedMatrix } = ctx.config.test.property;
    const { seed } = ctx.config.test.fuzz;
    const validRuns =
      typeof runs === "number" &&
      Number.isFinite(runs) &&
      Number.isInteger(runs) &&
      runs >= 1;
    const validSeed =
      typeof seed === "number" &&
      Number.isFinite(seed) &&
      Number.isInteger(seed) &&
      seed >= 0;
    const matrix = resolveSeedMatrix(seed, seedMatrix);

    if (!validRuns || !validSeed) {
      const findings: LaneFinding[] = [];

      if (!validRuns) {
        findings.push({
          severity: "error",
          code: "property-invalid-runs",
          message: `property.runs 必须是正整数: ${String(runs)}`,
        });
      }

      if (!validSeed) {
        findings.push({
          severity: "error",
          code: "property-invalid-seed",
          message: `fuzz.seed 必须是有限非负整数: ${String(seed)}`,
        });
      }

      return {
        status: "fail",
        summary: {
          properties: 4,
          passed: 0,
          failed: findings.length,
          runs,
          seed,
          seeds: [],
          executed: 0,
          coverageOk: false,
        },
        findings,
      };
    }

    const seeds = matrix.seeds;
    const findings: LaneFinding[] = [];

    if (matrix.invalidIndex >= 0) {
      findings.push({
        severity: "error",
        code: "property-invalid-seed-matrix",
        message: `property.seedMatrix[${matrix.invalidIndex}] 必须是有限非负整数: ${String(seeds[matrix.invalidIndex])}`,
      });
    }

    if (matrix.duplicate) {
      findings.push({
        severity: "error",
        code: "property-duplicate-seed",
        message: "property.seedMatrix 不能包含重复 seed",
      });
    }

    if (matrix.invalidIndex >= 0 || matrix.duplicate) {
      return {
        status: "fail",
        summary: {
          properties: 4,
          passed: 0,
          failed: findings.length,
          runs,
          seed,
          seeds: [...seeds],
          executed: 0,
          coverageOk: false,
        },
        findings,
      };
    }

    const properties = [
      {
        id: "constant-arithmetic",
        check: (propertySeed: number) =>
          fc.check(
            fc.property(
              fc.integer({ min: -1_000_000, max: 1_000_000 }),
              fc.integer({ min: -1_000_000, max: 1_000_000 }),
              (a, b) => {
                const code = `(function () { return ((${a} * 2 + ${b}) | 0); })();`;

                return matchesExpected(code, String((a * 2 + b) | 0));
              }
            ),
            { numRuns: runs, seed: propertySeed }
          ),
      },
      {
        id: "boolean-condition",
        check: (propertySeed: number) =>
          fc.check(
            fc.property(fc.integer(), fc.integer(), (a, b) => {
              const code = `(function () { return ${a} > ${b} ? !0 : !1; })();`;

              return matchesExpected(code, String(a > b));
            }),
            { numRuns: runs, seed: propertySeed }
          ),
      },
      {
        id: "string-concatenation",
        check: (propertySeed: number) =>
          fc.check(
            fc.property(
              fc.string({ maxLength: 20 }),
              fc.string({ maxLength: 20 }),
              (a, b) => {
                const code = `(function () { return ${JSON.stringify(a)} + ${JSON.stringify(b)}; })();`;

                return matchesExpected(code, JSON.stringify(a + b));
              }
            ),
            { numRuns: runs, seed: propertySeed }
          ),
      },
      {
        id: "literal-table",
        check: (propertySeed: number) =>
          fc.check(
            fc.property(
              fc.array(fc.integer(), { minLength: 1, maxLength: 5 }),
              fc.nat(),
              (table, rawIndex) => {
                const index = rawIndex % table.length;
                const code = `(function () { var t = ${JSON.stringify(table)}; return t.length + ":" + t[${index}]; })();`;

                return matchesExpected(
                  code,
                  JSON.stringify(`${table.length}:${table[index]}`)
                );
              }
            ),
            { numRuns: runs, seed: propertySeed }
          ),
      },
    ];

    let passed = 0;
    let executed = 0;

    for (const [propertyIndex, property] of properties.entries()) {
      for (const propertySeed of seeds) {
        executed++;

        try {
          const details = property.check(propertySeed);

          if (!details.failed) {
            passed++;
            continue;
          }

          const counterexample = Array.isArray(details.counterexample)
            ? details.counterexample
            : [];
          const message =
            details.errorInstance instanceof Error
              ? details.errorInstance.message
              : `属性 ${property.id} 在 seed=${propertySeed} 失败`;
          const artifact: FailureArtifact = {
            schemaVersion: 1,
            family: "property",
            seed: propertySeed,
            caseIndex: propertyIndex,
            kind: "property-failed",
            message,
            original: null,
            minimalCorpus: counterexample,
            shrinkPath: details.counterexamplePath
              ? [details.counterexamplePath]
              : [],
            shrinks: details.numShrinks,
          };
          let evidencePath: string | null = null;

          if (typeof ctx.cwd === "string" && ctx.cwd.length > 0) {
            try {
              evidencePath = saveFailureArtifact({
                cwd: ctx.cwd,
                artifact,
              }).relativePath;
            } catch (error) {
              findings.push({
                severity: "error",
                code: "property-failure-evidence",
                message: `无法保存 property 失败证据: ${error instanceof Error ? error.message : String(error)}`,
                evidence: { property: property.id, seed: propertySeed },
              });
            }
          }

          findings.push({
            severity: "error",
            code: "property-failed",
            file: `${property.id}/${propertySeed}`,
            message,
            evidence: {
              property: property.id,
              seed: propertySeed,
              shrinkPath: artifact.shrinkPath,
              shrinks: details.numShrinks,
              minimalCorpus: counterexample,
              evidencePath,
            },
          });
        } catch (error) {
          findings.push({
            severity: "error",
            code: "property-failed",
            file: `${property.id}/${propertySeed}`,
            message: error instanceof Error ? error.message : String(error),
            evidence: {
              property: property.id,
              seed: propertySeed,
            },
          });
        }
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
        seeds: [...seeds],
        executed,
        coverageOk:
          passed === executed &&
          properties.length > 0 &&
          executed === properties.length * seeds.length,
      },
      findings,
    };
  },
} satisfies TestLane;

function matchesExpected(code: string, expected: string) {
  const result = execute(deobfuscate(code));

  return (
    result.ok &&
    !result.truncated &&
    !result.timedOut &&
    result.value === expected
  );
}
