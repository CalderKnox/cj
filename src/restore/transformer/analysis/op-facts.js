/**
 * 基于 CJIR v2 op 级数据流的常量事实查询。
 *
 * 与 `facts.js` 返回相同的 `{ result, value, reasonCode }` 形状，供
 * scalar propagation 在 `opFacts` 选项下使用。读取点精度来自 op 级
 * 程序点，因此同一语句内先写后读不再一律拒绝。
 *
 * @module restore/transformer/analysis/op-facts
 */

import { runDataflow } from "../../../insights/ir-dataflow.js";
import { buildModuleIR } from "../../../insights/ir.js";
import { constantOf } from "../../../insights/lattice.js";
import { createBindingTable } from "../../../insights/references.js";

/** 事实结果；与 facts.js 的取值一致。 */
export const OP_FACT_RESULTS = Object.freeze({
  PROVEN: "proven",
  UNKNOWN: "unknown",
  CONTRADICTED: "contradicted",
});

/**
 * 创建一个绑定当前 AST 快照的 op 级事实存储。
 *
 * @param {object} programPath Babel Program 的 NodePath
 * @param {{ table?: object, sourceHash?: string, astVersion?: number }} [options]
 * @returns {object}
 */
export function createOpFacts(programPath, options = {}) {
  const table = options.table ?? createBindingTable();
  const module = buildModuleIR(programPath, {
    table,
    sourceHash: options.sourceHash,
    astVersion: options.astVersion,
  });
  const flow = runDataflow(module);
  const valueByNode = indexValues(module);
  const counters = { queried: 0, proven: 0, unknown: 0 };
  const state = { version: 0, stale: false };

  return {
    module,
    flow,
    queryConstant(path) {
      counters.queried += 1;

      const fact = buildFact(path, state, module, flow, valueByNode);

      if (fact.result === OP_FACT_RESULTS.PROVEN) {
        counters.proven += 1;
      } else {
        counters.unknown += 1;
      }

      return fact;
    },
    advance() {
      state.version += 1;
      state.stale = true;
    },
    snapshotId: () => `${options.sourceHash ?? "unknown"}#${state.version}`,
    stats: () => ({ ...counters }),
  };
}

/**
 * 建立 AST 节点到 `jsir.identifier` op 的索引。
 *
 * @param {object} module
 * @returns {WeakMap<object, object>}
 */
function indexValues(module) {
  const index = new WeakMap();

  for (const op of module.ops) {
    if (op.name === "jsir.identifier" && op.origin) {
      index.set(op.origin, op);
    }
  }

  return index;
}

/**
 * 构造一条事实。
 *
 * @param {object} path
 * @param {{ stale: boolean }} state
 * @param {object} module
 * @param {object} flow
 * @param {WeakMap<object, object>} valueByNode
 * @returns {{ result: string, value: unknown, reasonCode: string | null }}
 */
function buildFact(path, state, module, flow, valueByNode) {
  const node = path?.node ?? path;

  if (state.stale) {
    return unknown("stale-snapshot");
  }

  if (!node || node.type !== "Identifier") {
    return unknown("unmapped-read");
  }

  const op = valueByNode.get(node);

  if (!op) {
    return unknown("unmapped-read");
  }

  if (module.dynamicScope) {
    return unknown("dynamic-scope");
  }

  if (!flow.converged) {
    return unknown("not-converged");
  }

  const constant = constantOf(flow.values.get(op.id));

  if (constant.ok) {
    return {
      result: OP_FACT_RESULTS.PROVEN,
      value: constant.value,
      reasonCode: null,
    };
  }

  return unknown("not-proven");
}

/**
 * 构造 unknown 事实。
 *
 * @param {string} reasonCode
 * @returns {{ result: string, value: null, reasonCode: string }}
 */
function unknown(reasonCode) {
  return { result: OP_FACT_RESULTS.UNKNOWN, value: null, reasonCode };
}
