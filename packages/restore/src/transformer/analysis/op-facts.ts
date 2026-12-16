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
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import type { IROp, ModuleIR } from "@cj/analysis/ir-core.js";
import { runDataflow } from "@cj/analysis/ir-dataflow.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { constantOf } from "@cj/analysis/lattice.js";
import {
  collectClosureWriteKeys,
  createBindingTable,
} from "@cj/analysis/references.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
} from "@cj/core/utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isNonWritableGlobalBinding,
} from "@cj/core/utils/scope.js";

import { collectCapturedBindings } from "../expression/captured-bindings.js";
import { collectUnmodeledWriteKeys } from "./unmodeled-writes.js";

type OpIR = IROp;
type FactPath = NodePath | t.Node | null | undefined;
type BindingTable = ReturnType<typeof createBindingTable>;

interface DataflowResult {
  readonly converged: boolean;
  readonly values: ReadonlyMap<number, AbstractValue>;
}

interface OpFactsOptions {
  readonly table?: BindingTable;
  readonly sourceHash?: string;
  readonly astVersion?: number;
}

interface OpFact {
  readonly result: string;
  readonly value: unknown;
  readonly reasonCode: string | null;
}

interface FactGuards {
  readonly closureWrites: ReadonlySet<string>;
  readonly accessorClosureWrites: ReadonlySet<string>;
  readonly globalAliasWrites: ReadonlySet<string>;
  readonly nonWritableGlobals: ReadonlySet<string>;
  readonly dynamicWritableGlobals: ReadonlySet<string>;
  readonly unmodeledWrites: ReadonlySet<string>;
  readonly classStart: number | null;
  readonly hasControl: boolean;
  readonly ambiguousNodes: WeakSet<t.Node>;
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
  const sourceHash = options.sourceHash ?? "unknown";
  const astVersion =
    typeof options.astVersion === "number" &&
    Number.isInteger(options.astVersion)
      ? options.astVersion
      : 0;
  programPath.scope.crawl();
  // SAFETY: buildModuleIR() returns the CJIR module shape indexed below.
  const module = buildModuleIR(programPath, {
    table,
    sourceHash: options.sourceHash,
    astVersion,
  }) as ModuleIR;
  // SAFETY: runDataflow() returns the converged value map consumed below.
  const flow = runDataflow(module) as DataflowResult;
  const { index: valueByNode, ambiguous: ambiguousNodes } = indexValues(module);
  const guards = collectGuards(programPath, table, ambiguousNodes);
  const counters = { queried: 0, proven: 0, unknown: 0 };
  const state = { version: 0, stale: false };
  const snapshotId = () => `${sourceHash}#${astVersion}#${state.version}`;

  return {
    module,
    flow,
    queryConstant(path: NodePath) {
      counters.queried += 1;

      const fact = buildFact(path, state, module, flow, valueByNode, guards);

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

      return snapshotId();
    },
    snapshotId,
    stats: () => ({ ...counters }),
  };
}

/**
 * 建立 AST 节点到 `jsir.identifier` op 的索引。
 *
 */
function indexValues(module: ModuleIR) {
  const index = new WeakMap<t.Node, OpIR>();
  const ambiguous = new WeakSet<t.Node>();

  for (const op of module.ops) {
    if (op.name === "jsir.identifier" && t.isNode(op.origin)) {
      if (index.has(op.origin)) {
        index.delete(op.origin);
        ambiguous.add(op.origin);
      } else if (!ambiguous.has(op.origin)) {
        index.set(op.origin, op);
      }
    }
  }

  return { index, ambiguous };
}

function collectGuards(
  programPath: NodePath<t.Program>,
  table: BindingTable,
  ambiguousNodes: WeakSet<t.Node>
) {
  const capturedKeys = new Set<string>();
  for (const binding of collectCapturedBindings(programPath)) {
    capturedKeys.add(table.keyOf(binding, binding.identifier.name));
  }
  const closureWrites = new Set<string>();
  for (const key of collectClosureWriteKeys(
    buildProgramCFG(programPath).program,
    (path, name) => table.keyOf(path.scope.getBinding(name) ?? null, name)
  )) {
    if (capturedKeys.has(key)) {
      closureWrites.add(key);
    }
  }
  // getter / setter 的闭包写入可能在成员读取时隐式触发；抽象层会把成员
  // 读取后的绑定值降级为 unknown，这里保留 accessor 证据以稳定拒绝码。
  const accessorClosureWrites = collectAccessorClosureWriteKeys(
    programPath,
    table,
    capturedKeys
  );
  const taint = collectGlobalTaint(programPath);
  const memberWrites = collectGlobalMemberWrites(programPath);
  const script = programPath.node.sourceType !== "module";
  const globalAliasWrites = new Set<string>();
  const nonWritableGlobals = new Set<string>();
  const dynamicWritableGlobals = new Set<string>();
  const unmodeledWrites = new Set<string>();
  let classStart: number | null = null;
  let hasControl = false;

  for (const binding of Object.values(programPath.scope.bindings)) {
    const name = binding.identifier.name;
    const key = table.keyOf(binding, name);

    if (isNonWritableGlobalBinding(binding)) {
      nonWritableGlobals.add(key);
    }

    if (isGlobalBindingWritableByDynamicCode(binding, taint)) {
      dynamicWritableGlobals.add(key);
    }

    if (
      script &&
      (binding.kind === "var" || binding.kind === "hoisted") &&
      (memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD))
    ) {
      globalAliasWrites.add(key);
    }
  }

  const unmodeled = collectUnmodeledWriteKeys(programPath, table);
  for (const key of unmodeled.patternWrites) {
    unmodeledWrites.add(key);
  }
  for (const key of unmodeled.patternDeclarations) {
    unmodeledWrites.add(key);
  }
  for (const key of unmodeled.optionalSkippedWrites) {
    unmodeledWrites.add(key);
  }

  programPath.traverse({
    Function(path) {
      path.skip();
    },
    Class(path) {
      const start = path.node.start;
      classStart = Math.min(
        classStart ?? Number.POSITIVE_INFINITY,
        typeof start === "number" ? start : 0
      );
      path.skip();
    },
    TryStatement() {
      hasControl = true;
    },
    SwitchStatement() {
      hasControl = true;
    },
    AssignmentExpression(path) {
      const left = path.node.left;

      if (
        !t.isIdentifier(left) &&
        !t.isMemberExpression(left) &&
        !t.isOptionalMemberExpression(left)
      ) {
        addBindingKeys(left, path.scope, table, unmodeledWrites);
      }
    },
    ForInStatement(path) {
      addBindingKeys(path.node.left, path.scope, table, unmodeledWrites);
    },
    ForOfStatement(path) {
      addBindingKeys(path.node.left, path.scope, table, unmodeledWrites);
    },
  });

  return {
    closureWrites,
    accessorClosureWrites,
    globalAliasWrites,
    nonWritableGlobals,
    dynamicWritableGlobals,
    unmodeledWrites,
    classStart,
    hasControl,
    ambiguousNodes,
  };
}

function collectAccessorClosureWriteKeys(
  programPath: NodePath<t.Program>,
  table: BindingTable,
  capturedKeys: ReadonlySet<string>
) {
  const keys = new Set<string>();
  const record = (
    target: t.Node | null | undefined,
    scope: NodePath["scope"]
  ) => {
    if (!target) {
      return;
    }

    for (const name of Object.keys(t.getBindingIdentifiers(target))) {
      const key = table.keyOf(scope.getBinding(name) ?? null, name);

      if (capturedKeys.has(key)) {
        keys.add(key);
      }
    }
  };

  programPath.traverse({
    AssignmentExpression(path) {
      if (isWithinAccessor(path)) {
        record(path.node.left, path.scope);
      }
    },
    UpdateExpression(path) {
      if (isWithinAccessor(path)) {
        record(path.node.argument, path.scope);
      }
    },
  });

  return keys;
}

function isWithinAccessor(path: NodePath) {
  let current = path.parentPath;

  while (current) {
    if (
      current.isObjectMethod() ||
      current.isClassMethod() ||
      current.isClassPrivateMethod()
    ) {
      const { kind } = current.node;

      return kind === "get" || kind === "set";
    }

    if (current.isFunction()) {
      return false;
    }

    current = current.parentPath;
  }

  return false;
}

function addBindingKeys(
  node: t.Node | null | undefined,
  scope: NodePath["scope"],
  table: BindingTable,
  keys: Set<string>
) {
  if (!node) {
    return;
  }

  for (const name of Object.keys(t.getBindingIdentifiers(node))) {
    keys.add(table.keyOf(scope.getBinding(name) ?? null, name));
  }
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
  valueByNode: WeakMap<t.Node, OpIR>,
  guards: FactGuards
) {
  const node = path && "node" in path ? path.node : path;

  if (state.stale) {
    return unknown("stale-snapshot");
  }

  if (!node || node.type !== "Identifier") {
    return unknown("unmapped-read");
  }

  if (guards.ambiguousNodes.has(node)) {
    return unknown("ambiguous-location");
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

  const binding = bindingAttributeOf(op);

  if (binding) {
    if (guards.nonWritableGlobals.has(binding)) {
      return unknown("non-writable-global");
    }

    if (guards.dynamicWritableGlobals.has(binding)) {
      return unknown("dynamic-code-global-write");
    }

    if (guards.globalAliasWrites.has(binding)) {
      return unknown("global-alias-write");
    }

    if (guards.unmodeledWrites.has(binding)) {
      return unknown("unsupported-control");
    }
  }

  if (guards.hasControl) {
    return unknown("unsupported-control");
  }

  if (
    guards.classStart != null &&
    (typeof node.start !== "number" || node.start >= guards.classStart)
  ) {
    return unknown("class-effect");
  }

  if (binding && guards.accessorClosureWrites.has(binding)) {
    return unknown("closure-write");
  }

  const opValue = flow.values.get(op.id);

  if (!opValue) {
    return unknown("not-proven");
  }

  const constant = constantOf(opValue);

  if (!constant.ok) {
    return unknown("not-proven");
  }

  if (binding && guards.closureWrites.has(binding)) {
    return unknown("closure-write");
  }

  return {
    result: OP_FACT_RESULTS.PROVEN,
    value: constant.value,
    reasonCode: null,
  };
}

function bindingAttributeOf(op: OpIR) {
  const binding = op.attributes.binding;

  return typeof binding === "string" ? binding : null;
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
