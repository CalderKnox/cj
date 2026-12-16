import type { DynamicValue } from "@cj/core/shared/boundary-values.js";

import type { FunctionCFG } from "./cfg.js";
import { executeSymbolically } from "./symbolic.js";

/** concolic 输入载荷，允许只提供 args 或 globals。 */
export interface ConcolicInputPayload {
  readonly args?: readonly DynamicValue[];
  readonly globals?: Readonly<{ [key: string]: DynamicValue }>;
}

/** concolic 执行的具体输入。 */
export interface ConcolicInputs {
  readonly args: DynamicValue[];
  readonly globals: Readonly<{ [key: string]: DynamicValue }>;
}

interface ConcolicBudgets {
  readonly maxPaths?: number;
  readonly maxSteps?: number;
  readonly maxLoopIterations?: number;
}

interface ConcolicOptions {
  readonly inputs?: ConcolicInputPayload | readonly DynamicValue[] | null;
  readonly budgets?: ConcolicBudgets;
}

interface ConcolicBranch {
  readonly nodeId: number;
  readonly taken: "true" | "false";
}

interface ConcolicPath {
  readonly id: string;
  readonly nodes: readonly number[];
  readonly branches: readonly ConcolicBranch[];
  readonly feasibility: "feasible" | "infeasible" | "unknown";
  readonly termination: string;
}

/** concolic 执行结果。 */
export interface ConcolicResult {
  readonly available: boolean;
  readonly inputs: ConcolicInputs | null;
  readonly paths: readonly ConcolicPath[];
  readonly feasiblePaths: number;
  readonly branches: readonly ConcolicBranch[] | null;
  readonly nodes: readonly number[] | null;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: readonly string[];
}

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
 */
export function executeConcolically(
  cfg: FunctionCFG,
  options: ConcolicOptions = {}
) {
  const inputs =
    options.inputs == null ? null : normalizeConcolicInputs(options.inputs);

  if (!inputs) {
    const unavailable: ConcolicResult = {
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

    return unavailable;
  }

  const execution = executeSymbolically(cfg, {
    budgets: options.budgets,
    seed: inputs,
    includeObservations: false,
  });
  const feasible = execution.paths.filter(
    (path) => path.feasibility === "feasible"
  );
  const indeterminate = execution.paths.some(
    (path) => path.feasibility === "unknown"
  );
  // 只有单条可行路径时，“具体执行轨迹”才有确定含义；否则说明仍有未建模的
  // 未知量（调用、动态成员、预算截断），此时不把它当作逐节点证据。
  const single = !indeterminate && feasible.length === 1 ? feasible[0] : null;
  const limitations = new Set(execution.limitations);

  if (indeterminate) {
    limitations.add("concolic-indeterminate");
  }

  const result: ConcolicResult = {
    available: true,
    inputs,
    paths: execution.paths.map((path) => ({
      id: path.id,
      nodes: [...path.nodes],
      branches: path.branches.map((branch) => ({ ...branch })),
      feasibility: path.feasibility,
      termination: path.termination,
    })),
    feasiblePaths: feasible.length,
    branches: single ? single.branches.map((branch) => ({ ...branch })) : null,
    nodes: single ? [...single.nodes] : null,
    complete: execution.complete && single != null,
    truncated: execution.truncated,
    limitations: [...limitations].sort(),
  };

  return result;
}

/** 归一化具体输入；只有确实提供了 args 或 globals 时才视为可用。 */
export function normalizeConcolicInputs(
  value: ConcolicInputPayload | readonly DynamicValue[]
) {
  try {
    return normalizeConcolicInputsInner(value);
  } catch {
    return null;
  }
}

function normalizeConcolicInputsInner(
  value: ConcolicInputPayload | readonly DynamicValue[]
) {
  if (Array.isArray(value)) {
    if (!arrayIsDynamic(value)) {
      return null;
    }

    const result: ConcolicInputs = { args: [...value], globals: {} };

    return result;
  }

  if (!value || typeof value !== "object") {
    return null;
  }

  const rawArgs: unknown = Reflect.get(value, "args");
  const rawGlobals: unknown = Reflect.get(value, "globals");
  let args: readonly unknown[] = [];

  if (rawArgs != null) {
    if (!Array.isArray(rawArgs)) {
      return null;
    }

    args = rawArgs;
  }

  let globalsRecord: object | null = null;

  if (rawGlobals != null) {
    if (typeof rawGlobals !== "object" || Array.isArray(rawGlobals)) {
      return null;
    }

    globalsRecord = rawGlobals;
  }

  if (!arrayIsDynamic(args)) {
    return null;
  }

  const entries: [string, DynamicValue][] = [];

  if (globalsRecord) {
    for (const [key, raw] of Object.entries(globalsRecord)) {
      if (!isDynamicValue(raw)) {
        return null;
      }

      entries.push([key, raw]);
    }
  }

  if (args.length === 0 && entries.length === 0) {
    return null;
  }

  const globals: { [key: string]: DynamicValue } = Object.fromEntries(entries);
  // SAFETY: arrayIsDynamic verified every element of args above.
  const result: ConcolicInputs = {
    args: [...(args as readonly DynamicValue[])],
    globals,
  };

  return result;
}

function arrayIsDynamic(value: readonly unknown[], seen?: Set<object>) {
  for (let index = 0; index < value.length; index++) {
    if (!isDynamicValue(value[index], seen)) {
      return false;
    }
  }

  return true;
}

function isDynamicValue(
  value: unknown,
  seen = new Set<object>()
): value is DynamicValue {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    typeof value === "symbol"
  ) {
    return true;
  }

  if (!value || typeof value !== "object") {
    return false;
  }

  if (seen.has(value)) {
    return false;
  }

  if (Array.isArray(value)) {
    seen.add(value);

    const valid = arrayIsDynamic(value, seen);
    seen.delete(value);

    return valid;
  }

  const prototype = Object.getPrototypeOf(value);

  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }

  seen.add(value);

  const valid = arrayIsDynamic(Object.values(value), seen);
  seen.delete(value);

  return valid;
}
