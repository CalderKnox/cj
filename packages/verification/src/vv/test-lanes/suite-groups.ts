import type { LaneFinding } from "../lanes.js";
import type { SuiteFileResult, TestLane, TestLaneContext } from "./helpers.js";

/**
 * 单元 / 模块 / 接口测试的分类 lane。
 *
 * Vitest 只运行一次；这里按测试文件把结果归入三类，避免重复执行套件。
 */
function createSuiteLane(
  id: string,
  label: string,
  configuredPatterns: readonly string[]
) {
  const patterns = configuredPatterns.map(normalizeTestPath);

  return {
    id,
    label,
    category: "test",
    async run(ctx: TestLaneContext) {
      const fileResults = ctx.suiteResult?.fileResults;

      if (!Array.isArray(fileResults) || fileResults.length === 0) {
        return {
          status: "fail",
          summary: { reason: "suite-result-unavailable" },
          findings: [
            {
              severity: "error",
              code: "suite-result-unavailable",
              message: "测试套件结果不可用，无法核对 lane 覆盖",
            },
          ],
        };
      }

      const files: readonly SuiteFileResult[] = fileResults;
      const normalized = files.map((file) => normalizeTestPath(file.name));
      const matched = files.filter((_file, index) =>
        patterns.some((pattern) => normalized[index] === pattern)
      );

      // 每个显式配置的测试文件都必须出现且真的执行了断言：文件被删除、
      // 改名或整体 skip 时不能只是“匹配数变小”而继续通过。
      const missing = patterns.filter(
        (pattern) => !normalized.some((name) => name === pattern)
      );
      const empty = matched.filter(
        (file) =>
          typeof file.tests !== "number" ||
          !Number.isInteger(file.tests) ||
          file.tests <= 0
      );

      if (matched.length === 0) {
        return {
          status: "fail",
          summary: { matched: 0, patterns, missing },
          findings: [
            {
              severity: "error",
              code: "missing-test-files",
              message: `未找到 ${label} 对应的测试文件`,
              evidence: { patterns },
            },
          ],
        };
      }

      const failed = matched.filter((file) => file.status === "fail");
      const tests = matched.reduce(
        (sum, file) => sum + validTestCount(file.tests),
        0
      );

      const findings: LaneFinding[] = [
        ...failed.map((file) => ({
          severity: "error" as const,
          code: "classified-test-failure",
          file: file.name,
          message: `${file.failed} 个测试失败`,
        })),
        ...missing.map((pattern) => ({
          severity: "error" as const,
          code: "missing-test-file",
          message: `配置的测试文件不存在或未运行：${pattern}`,
        })),
        ...empty.map((file) => ({
          severity: "error" as const,
          code: "empty-test-file",
          file: file.name,
          message: "测试文件没有执行任何断言",
        })),
      ];

      return {
        status:
          failed.length === 0 && missing.length === 0 && empty.length === 0
            ? "pass"
            : "fail",
        summary: {
          files: matched.length,
          tests,
          failedFiles: failed.length,
          missing,
          empty: empty.map((file) => file.name),
          names: matched.map((file) => file.name),
        },
        findings,
      };
    },
  } satisfies TestLane;
}

function validTestCount(value: number | undefined) {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

function normalizeTestPath(value: string) {
  let normalized = value.replaceAll("\\", "/");

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

/** 单元测试 lane。 */
export const unitLane = createSuiteLane("test/unit", "单元测试", [
  "packages/verification/src/expression.test.ts",
  "packages/verification/src/declaration.test.ts",
  "packages/verification/src/single-bindings.test.ts",
  "packages/verification/src/inline.test.ts",
  "packages/verification/src/reference.test.ts",
  "packages/verification/src/sandbox.test.ts",
  "packages/verification/src/dynamic-evaluation.test.ts",
  "packages/verification/src/fixpoint.test.ts",
  "packages/verification/src/control-flow.test.ts",
  "packages/verification/src/statement.test.ts",
  "packages/verification/src/restore/native-source-read.test.ts",
  "packages/verification/src/literal-tables-alias.test.ts",
  "packages/verification/src/literal-tables-chain.test.ts",
  "packages/verification/src/literal-tables-slice.test.ts",
  "packages/verification/src/literal-tables-methods.test.ts",
  "packages/verification/src/json-literal.test.ts",
  "packages/verification/src/numeric-builtins.test.ts",
  "packages/verification/src/object-globals.test.ts",
  "packages/verification/src/split-string.test.ts",
  "packages/verification/src/array-projections.test.ts",
  "packages/verification/src/restore/sequence-split.test.ts",
  "packages/verification/src/restore/adjudication.test.ts",
  "packages/verification/src/restore/adjudication-decisions.test.ts",
  "packages/verification/src/restore/adjudication-pure-statements.test.ts",
  "packages/verification/src/restore/adjudication-dead-branches.test.ts",
  "packages/verification/src/restore/adjudication-dead-bindings.test.ts",
  "packages/verification/src/restore/adjudication-scalar-propagation.test.ts",
  "packages/verification/src/restore/adjudication-rebuild.test.ts",
  "packages/verification/src/restore/adjudication-restore.test.ts",
  "packages/verification/src/restore/adjudication-reduction.test.ts",
  "packages/verification/src/restore/adjudication-clean.test.ts",
  "packages/verification/src/restore/indirect-callee.test.ts",
  "packages/verification/src/restore/indirect-jump.test.ts",
  "packages/verification/src/restore/indirect-call-integration.test.ts",
  "packages/verification/src/restore/indirect-jump-integration.test.ts",
  "packages/verification/src/restore/rebuild-indirect.test.ts",
  "packages/verification/src/restore/contract-internal-bindings.test.ts",
  "packages/verification/src/restore/webpack-unpack.test.ts",
  "packages/verification/src/restore/browserify-unpack.test.ts",
  "packages/verification/src/restore/es6-syntax.test.ts",
  "packages/verification/src/restore/async-await.test.ts",
  "packages/verification/src/restore/class-reconstruction.test.ts",
  "packages/verification/src/restore/typescript-helpers.test.ts",
  "packages/verification/src/optimization/held-out.test.ts",
  "packages/verification/src/optimization/known-counterexamples.test.ts",
  "packages/verification/src/optimization/intra-node-property.test.ts",
  "packages/verification/src/table-factory.test.ts",
]);

/** 模块测试 lane。 */
export const moduleLane = createSuiteLane("test/module", "模块测试", [
  "packages/verification/src/semantics-random.test.ts",
  "packages/verification/src/target.test.ts",
]);

/** 接口测试 lane。 */
export const interfaceLane = createSuiteLane("test/interface", "接口测试", [
  "packages/verification/src/cli.test.ts",
  "packages/verification/src/cli/cli.test.ts",
  "packages/verification/src/cli/options.test.ts",
  "packages/verification/src/cli/adapters.test.ts",
  "packages/verification/src/vv.test.ts",
  "packages/verification/src/reconstruction/case-modules.test.ts",
]);

/** 验收测试 lane。 */
export const acceptanceLane = createSuiteLane("test/acceptance", "验收测试", [
  "packages/verification/src/acceptance/clean.test.ts",
]);

const REQUIRED_ANALYSIS_TESTS = [
  "abstract-interpretation.test.ts",
  "cfa.test.ts",
  "cdg.test.ts",
  "call-consumers.test.ts",
  "call-op.test.ts",
  "call-resolve.test.ts",
  "call-shape.test.ts",
  "callgraph.test.ts",
  "cfg.test.ts",
  "cli.test.ts",
  "constraints.test.ts",
  "cpg-integration.test.ts",
  "cpg-mlir.test.ts",
  "cpg-query.test.ts",
  "cpg.test.ts",
  "cross-validate.test.ts",
  "dataflow.test.ts",
  "dynamic.test.ts",
  "eff.test.ts",
  "fuzz.test.ts",
  "export-surface.test.ts",
  "insight-taxonomy.test.ts",
  "insight.test.ts",
  "integration.test.ts",
  "ir-op.test.ts",
  "ir-verify.test.ts",
  "ir.test.ts",
  "lattice.test.ts",
  "loc-budget.test.ts",
  "op-ast.test.ts",
  "op-symbol.test.ts",
  "patterns.test.ts",
  "probe-plan.test.ts",
  "references.test.ts",
  "restore-evidence.test.ts",
  "symbolic-concolic.test.ts",
  "symbolic.test.ts",
  "tagged-template.test.ts",
  "taint.test.ts",
  "taxonomy.test.ts",
  "trace.test.ts",
  "type-system.test.ts",
];

/** 分析测试 lane：按文件清单与预算核对 `packages/verification/src/analysis/`。 */
export const analysisLane = {
  id: "test/analysis",
  label: "分析测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const fileResults = ctx.suiteResult?.fileResults;

    if (!Array.isArray(fileResults) || fileResults.length === 0) {
      return {
        status: "fail",
        summary: { reason: "suite-result-unavailable" },
        findings: [
          {
            severity: "error",
            code: "suite-result-unavailable",
            message: "测试套件结果不可用，无法核对 analysis lane 覆盖",
          },
        ],
      };
    }

    const files: readonly SuiteFileResult[] = fileResults;
    const normalized = files.map((file) => normalizeTestPath(file.name));
    const matched = files.filter((_file, index) =>
      normalized[index]?.startsWith("packages/verification/src/analysis/")
    );
    const missing = REQUIRED_ANALYSIS_TESTS.filter((name) => {
      const expected = `packages/verification/src/analysis/${name}`;

      return !normalized.some((value) => value === expected);
    });
    const failed = matched.filter((file) => file.status === "fail");
    const tests = matched.reduce(
      (sum, file) => sum + validTestCount(file.tests),
      0
    );
    const invalidCounts = matched.filter(
      (file) =>
        typeof file.tests !== "number" ||
        !Number.isInteger(file.tests) ||
        file.tests <= 0
    );
    const underBudget =
      matched.length < 42 || tests < 410 || invalidCounts.length > 0;

    const findings: LaneFinding[] = [
      ...failed.map((file) => ({
        severity: "error" as const,
        code: "classified-test-failure",
        file: file.name,
        message: `${file.failed} 个测试失败`,
      })),
      ...missing.map((name) => ({
        severity: "error" as const,
        code: "missing-analysis-test",
        message: `缺少 packages/verification/src/analysis/${name}`,
      })),
      ...(invalidCounts.length > 0
        ? [
            {
              severity: "error" as const,
              code: "invalid-test-count",
              message: `analysis lane received ${invalidCounts.length} file(s) without a valid test count`,
            },
          ]
        : []),
      ...(underBudget
        ? [
            {
              severity: "error" as const,
              code: "analysis-test-budget",
              message: `analysis lane expects >=42 files / >=410 tests, got ${matched.length}/${tests}`,
            },
          ]
        : []),
    ];

    return {
      status:
        !underBudget && failed.length === 0 && missing.length === 0
          ? "pass"
          : "fail",
      summary: {
        files: matched.length,
        tests,
        failedFiles: failed.length,
        missing,
        names: matched.map((file) => file.name),
      },
      findings,
    };
  },
} satisfies TestLane;
