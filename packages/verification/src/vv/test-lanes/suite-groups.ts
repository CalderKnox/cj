/**
 * 单元 / 模块 / 接口测试的分类 lane。
 *
 * Vitest 只运行一次；这里按测试文件把结果归入三类，避免重复执行套件。
 */
function createSuiteLane(id, label, patterns) {
  return {
    id,
    label,
    category: "test",
    async run(ctx) {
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

      const matched = fileResults.filter((file) =>
        patterns.some((pattern) => file.name.endsWith(pattern))
      );

      // 每个显式配置的测试文件都必须出现且真的执行了断言：文件被删除、
      // 改名或整体 skip 时不能只是“匹配数变小”而继续通过。
      const missing = patterns.filter(
        (pattern) => !fileResults.some((file) => file.name.endsWith(pattern))
      );
      const empty = matched.filter((file) => file.tests === 0);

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
      const tests = matched.reduce((sum, file) => sum + file.tests, 0);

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
        findings: [
          ...failed.map((file) => ({
            severity: "error",
            code: "classified-test-failure",
            file: file.name,
            message: `${file.failed} 个测试失败`,
          })),
          ...missing.map((pattern) => ({
            severity: "error",
            code: "missing-test-file",
            message: `配置的测试文件不存在或未运行：${pattern}`,
          })),
          ...empty.map((file) => ({
            severity: "error",
            code: "empty-test-file",
            file: file.name,
            message: "测试文件没有执行任何断言",
          })),
        ],
      };
    },
  };
}

export const unitLane = createSuiteLane("test/unit", "单元测试", [
  "tests/expression.test.js",
  "tests/declaration.test.js",
  "tests/single-bindings.test.js",
  "tests/inline.test.js",
  "tests/reference.test.js",
  "tests/sandbox.test.js",
  "tests/dynamic-evaluation.test.js",
  "tests/fixpoint.test.js",
  "tests/control-flow.test.js",
  "tests/statement.test.js",
  "tests/restore/native-source-read.test.js",
  "tests/literal-tables-alias.test.js",
  "tests/literal-tables-chain.test.js",
  "tests/literal-tables-slice.test.js",
  "tests/literal-tables-methods.test.js",
  "tests/json-literal.test.js",
  "tests/numeric-builtins.test.js",
  "tests/object-globals.test.js",
  "tests/split-string.test.js",
  "tests/array-projections.test.js",
  "tests/restore/sequence-split.test.js",
  "tests/restore/adjudication.test.js",
  "tests/restore/adjudication-decisions.test.js",
  "tests/restore/adjudication-pure-statements.test.js",
  "tests/restore/adjudication-dead-branches.test.js",
  "tests/restore/adjudication-dead-bindings.test.js",
  "tests/restore/adjudication-scalar-propagation.test.js",
  "tests/restore/adjudication-rebuild.test.js",
  "tests/restore/adjudication-restore.test.js",
  "tests/restore/adjudication-reduction.test.js",
  "tests/restore/adjudication-clean.test.js",
  "tests/restore/indirect-callee.test.js",
  "tests/restore/indirect-jump.test.js",
  "tests/restore/indirect-call-integration.test.js",
  "tests/restore/indirect-jump-integration.test.js",
  "tests/restore/rebuild-indirect.test.js",
  "tests/restore/contract-internal-bindings.test.js",
  "tests/restore/webpack-unpack.test.js",
  "tests/restore/browserify-unpack.test.js",
  "tests/restore/es6-syntax.test.js",
  "tests/restore/async-await.test.js",
  "tests/restore/class-reconstruction.test.js",
  "tests/restore/typescript-helpers.test.js",
  "tests/optimization/held-out.test.js",
  "tests/optimization/known-counterexamples.test.js",
  "tests/optimization/intra-node-property.test.js",
  "tests/table-factory.test.js",
]);

export const moduleLane = createSuiteLane("test/module", "模块测试", [
  "tests/semantics-random.test.js",
  "tests/target.test.js",
]);

export const interfaceLane = createSuiteLane("test/interface", "接口测试", [
  "tests/cli.test.js",
  "tests/cli/cli.test.js",
  "tests/cli/options.test.js",
  "tests/cli/adapters.test.js",
  "tests/vv.test.js",
  "tests/reconstruction/case-modules.test.js",
]);

export const acceptanceLane = createSuiteLane("test/acceptance", "验收测试", [
  "tests/acceptance/clean.test.js",
]);

const REQUIRED_ANALYSIS_TESTS = [
  "abstract-interpretation.test.js",
  "cfa.test.js",
  "cdg.test.js",
  "call-consumers.test.js",
  "call-op.test.js",
  "call-resolve.test.js",
  "call-shape.test.js",
  "callgraph.test.js",
  "cfg.test.js",
  "cli.test.js",
  "constraints.test.js",
  "cpg-integration.test.js",
  "cpg-mlir.test.js",
  "cpg-query.test.js",
  "cpg.test.js",
  "cross-validate.test.js",
  "dataflow.test.js",
  "dynamic.test.js",
  "eff.test.js",
  "fuzz.test.js",
  "export-surface.test.js",
  "insight-taxonomy.test.js",
  "insight.test.js",
  "integration.test.js",
  "ir-op.test.js",
  "ir-verify.test.js",
  "ir.test.js",
  "lattice.test.js",
  "loc-budget.test.js",
  "op-ast.test.js",
  "op-symbol.test.js",
  "patterns.test.js",
  "probe-plan.test.js",
  "references.test.js",
  "restore-evidence.test.js",
  "symbolic-concolic.test.js",
  "symbolic.test.js",
  "tagged-template.test.js",
  "taint.test.js",
  "taxonomy.test.js",
  "trace.test.js",
  "type-system.test.js",
];

export const analysisLane = {
  id: "test/analysis",
  label: "分析测试",
  category: "test",
  async run(ctx) {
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

    const matched = fileResults.filter((file) =>
      file.name.includes("tests/analysis/")
    );
    const missing = REQUIRED_ANALYSIS_TESTS.filter(
      (name) => !matched.some((file) => file.name.endsWith(name))
    );
    const failed = matched.filter((file) => file.status === "fail");
    const tests = matched.reduce((sum, file) => sum + file.tests, 0);
    const underBudget = matched.length < 42 || tests < 410;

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
      findings: [
        ...failed.map((file) => ({
          severity: "error",
          code: "classified-test-failure",
          file: file.name,
          message: `${file.failed} 个测试失败`,
        })),
        ...missing.map((name) => ({
          severity: "error",
          code: "missing-analysis-test",
          message: `缺少 tests/analysis/${name}`,
        })),
        ...(underBudget
          ? [
              {
                severity: "error",
                code: "analysis-test-budget",
                message: `analysis lane expects >=42 files / >=410 tests, got ${matched.length}/${tests}`,
              },
            ]
          : []),
      ],
    };
  },
};
