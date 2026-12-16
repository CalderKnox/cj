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
import type { ModuleIR } from "@cj/analysis/ir-core.js";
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
import { FACT_REASONS } from "./fact-constants.js";
import { collectUnmodeledWriteKeys } from "./unmodeled-writes.js";

type FactPath = NodePath | t.Node | null | undefined;
type BindingTable = ReturnType<typeof createBindingTable>;

/** 未声明时仍解析为只读内建值的全局名。 */
const UNBOUND_NON_WRITABLE_GLOBALS = ["undefined", "NaN", "Infinity"] as const;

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
  if (!programPath?.isProgram?.()) {
    throw new TypeError("createOpFacts() expects a Program NodePath");
  }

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
  const restoreBindings = isolateUnboundNonWritableGlobals(module, table);
  // SAFETY: runDataflow() returns the converged value map consumed below.
  const flow = runDataflow(module) as DataflowResult;
  restoreBindings();
  // 决策只依赖创建时的私有快照：外部改动返回的 module / flow 不会伪造结论。
  const dataflow = {
    dynamicScope: module.dynamicScope === true,
    converged: flow.converged === true,
    values: new Map(flow.values),
  };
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

      const fact = buildFact(path, state, dataflow, valueByNode, guards);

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
 * 把未声明而解析为内建只读全局的写 / 读 op 隔离到彼此独立的无效键，
 * 防止 `undefined = 1` 之类赋值污染后续读取（CFG 数据流只按绑定键传播）。
 */
function isolateUnboundNonWritableGlobals(
  module: ModuleIR,
  table: BindingTable
) {
  const targets = new Set(
    UNBOUND_NON_WRITABLE_GLOBALS.map((name) => table.keyOf(null, name))
  );
  const saved: { op: (typeof module.ops)[number]; binding: string }[] = [];
  let next = 0;

  for (const op of module.ops) {
    const binding = op.attributes.binding;

    if (typeof binding === "string" && targets.has(binding)) {
      op.attributes.binding = `${binding}#isolated:${next++}`;
      saved.push({ op, binding });
    }
  }

  return () => {
    for (const entry of saved) {
      entry.op.attributes.binding = entry.binding;
    }
  };
}

/**
 * 建立 AST 节点到 `jsir.identifier` op 的索引。
 *
 */
function indexValues(module: ModuleIR) {
  const index = new WeakMap<
    t.Node,
    { readonly id: number; readonly binding: string | null }
  >();
  const ambiguous = new WeakSet<t.Node>();

  for (const op of module.ops) {
    if (op.name === "jsir.identifier" && t.isNode(op.origin)) {
      if (index.has(op.origin)) {
        index.delete(op.origin);
        ambiguous.add(op.origin);
      } else if (!ambiguous.has(op.origin)) {
        const binding = op.attributes.binding;
        index.set(op.origin, {
          id: op.id,
          binding: typeof binding === "string" ? binding : null,
        });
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

  for (const name of UNBOUND_NON_WRITABLE_GLOBALS) {
    nonWritableGlobals.add(table.keyOf(null, name));
  }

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
    ForInStatement(path) {
      if (isWithinAccessor(path)) {
        record(path.node.left, path.scope);
      }
    },
    ForOfStatement(path) {
      if (isWithinAccessor(path)) {
        record(path.node.left, path.scope);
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

      if (kind === "get" || kind === "set") {
        return true;
      }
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
interface DataflowSnapshot {
  readonly dynamicScope: boolean;
  readonly converged: boolean;
  readonly values: ReadonlyMap<number, AbstractValue>;
}

interface ValueIndexEntry {
  readonly id: number;
  readonly binding: string | null;
}

function buildFact(
  path: FactPath,
  state: { readonly stale: boolean },
  dataflow: DataflowSnapshot,
  valueByNode: WeakMap<t.Node, ValueIndexEntry>,
  guards: FactGuards
) {
  const node = path && "node" in path ? path.node : path;

  if (state.stale) {
    return unknown(FACT_REASONS.STALE_SNAPSHOT);
  }

  if (!node || node.type !== "Identifier") {
    return unknown(FACT_REASONS.UNMAPPED_READ);
  }

  if (guards.ambiguousNodes.has(node)) {
    return unknown(FACT_REASONS.AMBIGUOUS_LOCATION);
  }

  const op = valueByNode.get(node);

  if (!op) {
    return unknown(FACT_REASONS.UNMAPPED_READ);
  }

  if (dataflow.dynamicScope) {
    return unknown(FACT_REASONS.DYNAMIC_SCOPE);
  }

  if (!dataflow.converged) {
    return unknown(FACT_REASONS.NOT_CONVERGED);
  }

  const binding = op.binding;

  if (binding) {
    if (guards.nonWritableGlobals.has(binding)) {
      return unknown(FACT_REASONS.NON_WRITABLE_GLOBAL);
    }

    if (guards.dynamicWritableGlobals.has(binding)) {
      return unknown(FACT_REASONS.DYNAMIC_CODE_GLOBAL_WRITE);
    }

    if (guards.globalAliasWrites.has(binding)) {
      return unknown(FACT_REASONS.GLOBAL_ALIAS_WRITE);
    }

    if (guards.unmodeledWrites.has(binding)) {
      return unknown(FACT_REASONS.UNSUPPORTED_CONTROL);
    }
  }

  if (guards.hasControl) {
    return unknown(FACT_REASONS.UNSUPPORTED_CONTROL);
  }

  if (
    guards.classStart != null &&
    (typeof node.start !== "number" || node.start >= guards.classStart)
  ) {
    return unknown(FACT_REASONS.CLASS_EFFECT);
  }

  if (binding && guards.accessorClosureWrites.has(binding)) {
    return unknown(FACT_REASONS.CLOSURE_WRITE);
  }

  const opValue = dataflow.values.get(op.id);

  if (!opValue) {
    return unknown(FACT_REASONS.NOT_PROVEN);
  }

  const constant = constantOf(opValue);

  if (!constant.ok) {
    return unknown(FACT_REASONS.NOT_PROVEN);
  }

  if (binding && guards.closureWrites.has(binding)) {
    return unknown(FACT_REASONS.CLOSURE_WRITE);
  }

  return {
    result: OP_FACT_RESULTS.PROVEN,
    value: constant.value,
    reasonCode: null,
  };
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
