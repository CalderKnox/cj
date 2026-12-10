/**
 * 基于 CJIR v2 op 级数据流的常量事实查询。
 *
 * 与 `facts.js` 返回相同的 `{ result, value, reasonCode }` 形状，供
 * scalar propagation 在 `opFacts` 选项下使用。读取点精度来自 op 级
 * 程序点，因此同一语句内先写后读不再一律拒绝。
 *
 * @module restore/transformer/analysis/op-facts
 */

import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

type AbstractValue = Parameters<typeof constantOf>[0];
import type { IROp, ModuleIR } from "@cj/analysis/ir-core.js";
import { runDataflow } from "@cj/analysis/ir-dataflow.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { constantOf } from "@cj/analysis/lattice.js";
import { createBindingTable } from "@cj/analysis/references.js";

type OpIR = IROp;
type FactPath = NodePath | t.Node | null | undefined;

interface DataflowResult {
  readonly converged: boolean;
  readonly values: ReadonlyMap<number, AbstractValue>;
}

interface OpFactsOptions {
  readonly table?: ReturnType<typeof createBindingTable>;
  readonly sourceHash?: string;
  readonly astVersion?: number;
}

interface OpFact {
  readonly result: string;
  readonly value: unknown;
  readonly reasonCode: string | null;
}

/** 事实结果；与 facts.js 的取值一致。 */
export const OP_FACT_RESULTS = Object.freeze({
  PROVEN: "proven",
  UNKNOWN: "unknown",
  CONTRADICTED: "contradicted",
} as const);

/**
 * 创建一个绑定当前 AST 快照的 op 级事实存储。
 *
 */
export function createOpFacts(
  programPath: NodePath<t.Program>,
  options: OpFactsOptions = {}
) {
  const table = options.table ?? createBindingTable();
  // SAFETY: buildModuleIR() returns the CJIR module shape indexed below.
  const module = buildModuleIR(programPath, {
    table,
    sourceHash: options.sourceHash,
    astVersion: options.astVersion,
  }) as ModuleIR;
  // SAFETY: runDataflow() returns the converged value map consumed below.
  const flow = runDataflow(module) as DataflowResult;
  const valueByNode = indexValues(module);
  const counters = { queried: 0, proven: 0, unknown: 0 };
  const state = { version: 0, stale: false };

  return {
    module,
    flow,
    queryConstant(path: NodePath) {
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
 */
function indexValues(module: ModuleIR) {
  const index = new WeakMap<t.Node, OpIR>();

  for (const op of module.ops) {
    if (op.name === "jsir.identifier" && t.isNode(op.origin)) {
      index.set(op.origin, op);
    }
  }

  return index;
}

/**
 * 构造一条事实。
 *
 */
function buildFact(
  path: FactPath,
  state: { readonly stale: boolean },
  module: ModuleIR,
  flow: DataflowResult,
  valueByNode: WeakMap<t.Node, OpIR>
) {
  const node = path && "node" in path ? path.node : path;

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

  const opValue = flow.values.get(op.id);

  if (!opValue) {
    return unknown("not-proven");
  }

  const constant = constantOf(opValue);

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
 */
function unknown(reasonCode: string) {
  const fact: OpFact = {
    result: OP_FACT_RESULTS.UNKNOWN,
    value: null,
    reasonCode,
  };

  return fact;
}
