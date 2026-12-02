import { executeSymbolically } from "./symbolic.js";

/**
 * 具体-符号（concolic）执行桥。
 *
 * MECE 定位：本模块只回答“给定一组运行时观察到的具体输入，符号执行会走
 * 哪条路径、在哪些测试节点做出什么决定”。它不执行输入、不创建 VM；输入
 * 来自调用方注入的动态证据（运行时 trace / 闭包状态快照），因此仍然属于
 * 只读静态分析。
 *
 * 用途：
 * - 把动态观察到的实参 / 全局值灌入符号状态，使原本 `unknown` 的分支
 *   坍缩成单条具体路径；
 * - 这条具体路径可以与运行时 trace 逐节点比对：不一致说明表达式模型或
 *   运行时确定性假设不健全；
 * - 该路径也可以作为“这次输入下静态模型预测的执行轨迹”公开给审计。
 *
 * @typedef {{
 *   args?: unknown[],
 *   globals?: Record<string, unknown>,
 * }} ConcolicInputs
 *
 * @typedef {{
 *   available: boolean,
 *   inputs: ConcolicInputs | null,
 *   paths: Array<{
 *     id: string,
 *     nodes: number[],
 *     branches: Array<{ nodeId: number, taken: "true" | "false" }>,
 *     feasibility: "feasible" | "infeasible" | "unknown",
 *     termination: string,
 *   }>,
 *   feasiblePaths: number,
 *   branches: Array<{ nodeId: number, taken: "true" | "false" }> | null,
 *   nodes: number[] | null,
 *   complete: boolean,
 *   truncated: boolean,
 *   limitations: string[],
 * }} ConcolicResult
 */

/**
 * 以具体输入为种子运行一次有界符号执行。
 *
 * `inputs` 可以是位置实参数组，或 `{ args, globals }`。没有任何输入时返回
 * `available: false`，调用方不得把“没跑”当作“已验证”。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {{
 *   inputs?: ConcolicInputs | unknown[],
 *   budgets?: { maxPaths?: number, maxSteps?: number, maxLoopIterations?: number },
 * }} [options]
 * @returns {ConcolicResult}
 */
export function executeConcolically(cfg, options = {}) {
  const inputs = normalizeConcolicInputs(options.inputs);

  if (!inputs) {
    return {
      available: false,
      inputs: null,
      paths: [],
      feasiblePaths: 0,
      branches: null,
      nodes: null,
      complete: false,
      truncated: false,
      limitations: ["concolic-no-inputs"],
    };
  }

  const result = executeSymbolically(cfg, {
    budgets: options.budgets,
    seed: inputs,
    includeObservations: false,
  });

  const feasible = result.paths.filter(
    (path) => path.feasibility !== "infeasible"
  );

  // 只有单条可行路径时，“具体执行轨迹”才有确定含义；否则说明仍有未建模的
  // 未知量（调用、动态成员、预算截断），此时不把它当作逐节点证据。
  const single = feasible.length === 1 ? feasible[0] : null;

  return {
    available: true,
    inputs,
    paths: result.paths.map((path) => ({
      id: path.id,
      nodes: [...path.nodes],
      branches: (path.branches ?? []).map((branch) => ({ ...branch })),
      feasibility: path.feasibility,
      termination: path.termination,
    })),
    feasiblePaths: feasible.length,
    branches: single ? single.branches.map((branch) => ({ ...branch })) : null,
    nodes: single ? [...single.nodes] : null,
    complete: result.complete && single != null,
    truncated: result.truncated,
    limitations: [...result.limitations],
  };
}

/**
 * 归一化具体输入；只有确实提供了 args 或 globals 时才视为可用。
 *
 * @param {ConcolicInputs | unknown[] | null | undefined} value
 * @returns {ConcolicInputs | null}
 */
export function normalizeConcolicInputs(value) {
  if (Array.isArray(value)) {
    return { args: [...value], globals: {} };
  }

  if (!value || typeof value !== "object") {
    return null;
  }

  const args = Array.isArray(value.args) ? [...value.args] : [];

  const globals =
    value.globals &&
    typeof value.globals === "object" &&
    !Array.isArray(value.globals)
      ? { ...value.globals }
      : {};

  if (args.length === 0 && Object.keys(globals).length === 0) {
    return null;
  }

  return { args, globals };
}
