import process from "node:process";

/**
 * 测试专用钩子的进程判定。
 *
 * `__forceEquivalence`（restore）与 `__forceContractFailure`（rebuild）只用于
 * 确定性地注入失败路径（clean-spec §5 S5），不是生产选项。它们在测试进程之外
 * 传入时必须被拒绝，避免被当作可用的“跳过验证/伪造失败”开关。
 *
 * 判定是纯查询，不修改任何状态：
 * - `NODE_ENV === "test"`；
 * - `VITEST` 为 `"true"` / `"1"`；
 * - 显式逃生口 `CJ_ALLOW_TEST_HOOKS=1`（供非 Vitest 的受控测试运行器使用）。
 *
 * @returns {boolean}
 */
export function isTestProcess() {
  return (
    process.env.NODE_ENV === "test" ||
    process.env.VITEST === "true" ||
    process.env.VITEST === "1" ||
    process.env.CJ_ALLOW_TEST_HOOKS === "1"
  );
}

/**
 * 在非测试进程中拒绝测试专用钩子。
 *
 * @param {string} name 钩子选项名（如 `__forceContractFailure`）
 * @returns {void}
 */
export function assertTestHookAllowed(name: string) {
  if (!isTestProcess()) {
    throw new Error(
      `${name} is a test-only hook; it is rejected outside a test process`
    );
  }
}
