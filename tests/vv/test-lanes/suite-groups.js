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
          status: "skip",
          summary: { reason: "suite-result-unavailable" },
        };
      }

      const matched = fileResults.filter((file) =>
        patterns.some((pattern) => file.name.endsWith(pattern))
      );

      if (matched.length === 0) {
        return {
          status: "fail",
          summary: { matched: 0, patterns },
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
        status: failed.length === 0 ? "pass" : "fail",
        summary: {
          files: matched.length,
          tests,
          failedFiles: failed.length,
          names: matched.map((file) => file.name),
        },
        findings: failed.map((file) => ({
          severity: "error",
          code: "classified-test-failure",
          file: file.name,
          message: `${file.failed} 个测试失败`,
        })),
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
  "tests/control-flow.test.js",
  "tests/statement.test.js",
]);

export const moduleLane = createSuiteLane("test/module", "模块测试", [
  "tests/semantics-random.test.js",
  "tests/target.test.js",
]);

export const interfaceLane = createSuiteLane("test/interface", "接口测试", [
  "tests/cli.test.js",
  "tests/vv.test.js",
]);

export const acceptanceLane = createSuiteLane("test/acceptance", "验收测试", [
  "tests/acceptance/clean.test.js",
]);
