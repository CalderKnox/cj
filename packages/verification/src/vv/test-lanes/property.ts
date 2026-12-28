import traverseModule from "@babel/traverse";
import { deobfuscate } from "cj";
import fc from "fast-check";

import { stringSource } from "../../properties/generators.js";
import { execute } from "../harness/execute.js";
import { parseCode } from "../harness/static-analysis.js";
import type { LaneFinding } from "../lanes.js";
import { resolveSeedMatrix, saveFailureArtifact } from "./failure-evidence.js";
import type { FailureArtifact } from "./failure-evidence.js";
import type { TestLane, TestLaneContext } from "./helpers.js";

const traverse = traverseModule;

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

                return matchesExpected(
                  "constant-arithmetic",
                  code,
                  String((a * 2 + b) | 0)
                );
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

              return matchesExpected("boolean-condition", code, String(a > b));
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
                const code = `(function () { return ${stringSource(a)} + ${stringSource(b)}; })();`;

                return matchesExpected(
                  "string-concatenation",
                  code,
                  JSON.stringify(a + b)
                );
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
                const code = `(function () { var t = [${table.join(",")}]; return t.length + ":" + t[${index}]; })();`;

                return matchesExpected(
                  "literal-table",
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

/** 四类属性测试的稳定标识。 */
export type PropertyKind =
  | "constant-arithmetic"
  | "boolean-condition"
  | "string-concatenation"
  | "literal-table";

interface OutputFacts {
  numbers: number[];
  strings: string[];
  booleans: boolean[];
  binaryOperators: string[];
  hasConditional: boolean;
  hasMember: boolean;
  hasNegatedBoolean: boolean;
}

/**
 * 校验去混淆输出确实完成对应属性的折叠，而不只是保持原程序语义：
 * 输出必须改变结构（非恒等 / 非仅格式化），并包含期望的折叠字面量，
 * 同时消除该属性对应的运算 / 条件 / 成员访问形态。
 */
export function verifyPropertyOutput(input: {
  id: PropertyKind;
  code: string;
  expected: string;
  output: string;
}) {
  if (
    input.output === input.code ||
    compactSource(input.output) === compactSource(input.code)
  ) {
    return false;
  }

  const parsed = parseCode(input.output, { sourceType: "script" });

  if (!parsed.ok) {
    return false;
  }

  const facts = collectOutputFacts(parsed.ast);

  switch (input.id) {
    case "constant-arithmetic": {
      const expectedNumber = Number(input.expected);

      return (
        Number.isFinite(expectedNumber) &&
        facts.numbers.includes(expectedNumber) &&
        facts.binaryOperators.length === 0
      );
    }
    case "boolean-condition": {
      const expectedBoolean =
        input.expected === "true"
          ? true
          : input.expected === "false"
            ? false
            : null;

      return (
        expectedBoolean !== null &&
        facts.booleans.includes(expectedBoolean) &&
        !facts.hasConditional &&
        !facts.hasNegatedBoolean &&
        facts.binaryOperators.length === 0
      );
    }
    case "string-concatenation": {
      const expectedString = parseJsonString(input.expected);

      return (
        expectedString !== null &&
        facts.strings.includes(expectedString) &&
        facts.binaryOperators.length === 0
      );
    }
    case "literal-table": {
      const expectedString = parseJsonString(input.expected);

      return (
        expectedString !== null &&
        facts.strings.includes(expectedString) &&
        !facts.hasMember &&
        !facts.binaryOperators.includes("+")
      );
    }
    default: {
      return false;
    }
  }
}

/**
 * 判断一次属性变换是否同时满足：结构化折叠、期望值执行结果以及原始 /
 * 变换后行为指纹一致。`transform` 可注入以便拒绝恒等或仅格式化变换。
 */
export function matchesExpected(
  id: PropertyKind,
  code: string,
  expected: string,
  transform: (code: string) => string = deobfuscate
) {
  const output = transform(code);

  if (!verifyPropertyOutput({ id, code, expected, output })) {
    return false;
  }

  const transformed = execute(output);

  if (
    !transformed.ok ||
    transformed.truncated ||
    transformed.timedOut ||
    transformed.value !== expected
  ) {
    return false;
  }

  const original = execute(code);

  return (
    original.ok &&
    !original.truncated &&
    !original.timedOut &&
    original.value === expected &&
    original.fingerprint === transformed.fingerprint
  );
}

function compactSource(source: string) {
  return source.replaceAll(/\s+/gu, "");
}

function parseJsonString(serialized: string) {
  try {
    const value: unknown = JSON.parse(serialized);

    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function collectOutputFacts(ast: Parameters<typeof traverse>[0]) {
  const facts: OutputFacts = {
    numbers: [],
    strings: [],
    booleans: [],
    binaryOperators: [],
    hasConditional: false,
    hasMember: false,
    hasNegatedBoolean: false,
  };

  traverse(ast, {
    NumericLiteral(path) {
      facts.numbers.push(path.node.value);
    },
    StringLiteral(path) {
      facts.strings.push(path.node.value);
    },
    BooleanLiteral(path) {
      facts.booleans.push(path.node.value);
    },
    BinaryExpression(path) {
      facts.binaryOperators.push(path.node.operator);
    },
    ConditionalExpression() {
      facts.hasConditional = true;
    },
    MemberExpression() {
      facts.hasMember = true;
    },
    UnaryExpression(path) {
      if (
        path.node.operator === "-" &&
        path.node.argument.type === "NumericLiteral"
      ) {
        facts.numbers.push(-path.node.argument.value);
      }

      if (
        path.node.operator === "!" &&
        path.node.argument.type === "NumericLiteral" &&
        (path.node.argument.value === 0 || path.node.argument.value === 1)
      ) {
        facts.hasNegatedBoolean = true;
      }
    },
  });

  return facts;
}
