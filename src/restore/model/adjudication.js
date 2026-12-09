import { hashJson } from "../../engine/hash.js";

/**
 * 可信差分反例的最终裁决辅助。
 *
 * `restoreProgram()` 先做闭包运行时等价验证，再按需执行 fuzz campaign。
 * 两者观察面不同：等价验证使用固定探针，fuzz 使用调用者声明的 target 与
 * 实参。因此同一候选可能在等价验证中通过，却在 fuzz 的未插桩差分里暴露
 * 首个可观测差异。这里把后者收敛为可复用的裁决输入：只有完整执行
 * （未超时、未截断）且确实不同的反例才会否决候选。
 */

/**
 * 从 `cj-runtime-fuzz` 结果中筛选可信差分反例。
 *
 * @param {object | null | undefined} fuzz
 * @returns {object[]} `status === "different"` 且带首个差异的反例
 */
export function trustedCounterexamples(fuzz) {
  if (!fuzz || fuzz.engine !== "cj-runtime-fuzz") {
    return [];
  }

  const counterexamples = fuzz.differential?.counterexamples;

  if (!Array.isArray(counterexamples)) {
    return [];
  }

  return counterexamples.filter(
    (entry) => entry?.status === "different" && entry?.firstDifference != null
  );
}

/**
 * 把可信反例转换为 restore 拒绝记录；没有可信反例时返回 `null`。
 *
 * @param {object | null | undefined} fuzz
 * @returns {{ code: string, check: string, message: string, counterexamples: number, input: object | null, firstDifference: object | null } | null}
 */
export function fuzzRejection(fuzz) {
  const counterexamples = trustedCounterexamples(fuzz);

  if (counterexamples.length === 0) {
    return null;
  }

  const [first] = counterexamples;

  return {
    code: "behavior-mismatch",
    check: "differential",
    message: `runtime fuzz found ${counterexamples.length} counterexample(s)`,
    counterexamples: counterexamples.length,
    input: first.input ?? null,
    firstDifference: first.firstDifference ?? null,
  };
}

/**
 * 把可信 fuzz 反例收敛成一条精细化裁决；没有可信反例时返回 `null`。
 *
 * 裁决是纯数据：`evidenceHash` 绑定**首个反例摘要**（输入与首个差异），
 * 因此同一反例在任意进程 / 时序下得到同一哈希。反例的真实否决仍由
 * `fuzzRejection()` 驱动，`decideStatus()` 不受这里影响。
 *
 * @param {object | null | undefined} fuzz
 * @returns {object | null} A0 decision（recordDecision 可直接接收）
 */
export function fuzzDecision(fuzz) {
  const counterexamples = trustedCounterexamples(fuzz);

  if (counterexamples.length === 0) {
    return null;
  }

  const [first] = counterexamples;
  const summary = {
    input: first.input ?? null,
    firstDifference: first.firstDifference ?? null,
  };

  return {
    pass: "restore",
    kind: "fuzz",
    nodeType: "Program",
    start: null,
    end: null,
    path: "fuzz.differential.counterexamples[0]",
    ordinal: 0,
    verdict: "reject",
    check: "fuzz-differential",
    code: "behavior-mismatch",
    evidenceHash: `sha256:${hashJson(summary)}`,
    evidence: {
      counterexamples: counterexamples.length,
      ...summary,
    },
  };
}
