import type { SourceLocation } from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import { callGraphFieldsOf } from "./call-op.js";
import type { buildProgramCFG } from "./cfg.js";
import { verifyOps } from "./ir-verify.js";
import { buildProgramIR } from "./ir.js";
import { isFunctionNode } from "./op-ast.js";

type ProgramCFGResult = ReturnType<typeof buildProgramCFG>;
type FunctionCFG = ProgramCFGResult["program"];
type ProgramIR = ReturnType<typeof buildProgramIR>;
type BindingTable = ProgramIR["table"];
type ReferencesById = ProgramIR["referencesById"];

/** 调用图中的函数 / Program 节点。 */
export interface CallGraphFunction {
  readonly id: string;
  readonly cfgId: number;
  readonly name: string | null;
  readonly kind: "program" | "function";
  readonly bindingKey: string | null;
  readonly nodeId: number | null;
  readonly loc: SourceLocation | null;
}

const CALL_RESOLUTION_KINDS = [
  "direct",
  "iife",
  "method",
  "unresolved",
  "dynamic",
] as const;

/** 调用点解析类别。 */
export type CallResolutionKind = (typeof CALL_RESOLUTION_KINDS)[number];

const CALL_RESOLUTIONS: ReadonlyMap<string, CallResolutionKind> = new Map(
  CALL_RESOLUTION_KINDS.map((kind) => [kind, kind])
);

function resolutionKindOf(value: string) {
  return CALL_RESOLUTIONS.get(value) ?? "unresolved";
}

/** 调用点及其保守解析结果。 */
export interface CallGraphCall {
  readonly id: string;
  readonly caller: string;
  readonly nodeId: number;
  readonly cfgId: number;
  readonly name: string | null;
  readonly accessPath: string | null;
  readonly resolved: readonly string[];
  readonly resolution: CallResolutionKind;
  readonly reason: string | null;
  readonly reasonCode: string | null;
  readonly argumentAccessPaths: readonly (string | null)[];
  readonly loc: SourceLocation | null;
}

/** 调用图中的 caller → callee 边。 */
export interface CallGraphEdge {
  readonly caller: string;
  readonly callee: string | null;
  readonly callId: string;
  readonly kind: Exclude<CallResolutionKind, "dynamic">;
}

/** 函数级语法摘要。 */
export interface CallGraphSummary {
  readonly id: string;
  readonly name: string | null;
  readonly parameterKeys: string[];
  readonly returnExpressions: number;
  readonly calls: string[];
  readonly writes: string[];
  readonly mayThrow: boolean;
}

/** call-op / IR 校验诊断投影。 */
export interface CallGraphDiagnostic {
  readonly code: string;
}

/** 稳定的过程间调用图输出。 */
export interface CallGraph {
  readonly functions: CallGraphFunction[];
  readonly calls: CallGraphCall[];
  readonly edges: CallGraphEdge[];
  readonly unresolvedCalls: CallGraphCall[];
  readonly summaries: Map<string, CallGraphSummary>;
  readonly limitations: string[];
  readonly diagnostics: readonly CallGraphDiagnostic[];
  readonly complete: boolean;
  readonly stats: {
    readonly functions: number;
    readonly calls: number;
    readonly edges: number;
    readonly resolved: number;
    readonly unresolved: number;
  };
}

/** 调用图预算与共享上下文输入。 */
export interface CallGraphOptions {
  readonly maxCalls?: number;
  readonly table?: BindingTable;
  readonly referencesById?: ReferencesById;
  readonly ir?: ProgramIR;
}

/**
 * 过程间调用图（MECE：过程间层）。
 *
 * 本模块只回答两个问题：
 * 1. 某个调用点**可能**调用哪些函数体（`calls` / `edges`）；
 * 2. 每个函数体在语法层面有什么摘要（参数、调用、写入、返回、是否显式抛出）。
 *
 * 明确**不**做：数据流传播、污点分析、值求解、路径可行性。调用解析保持保守：
 * 无法静态确定的目标一律进入 `unresolvedCalls`，并在调用记录上写明 `reason`，
 * 绝不会被静默丢弃。出现直接 `eval` / `with` 时动态派发可能改写解析结果，
 * 因此 `complete=false` 并记录 `limitations`。
 *
 * 所有函数 / 调用 id 由遍历顺序决定（函数按 CFG 顺序、调用按 `cfgId + nodeId`），
 * 相同输入得到完全相同的输出，可直接写入审计并哈希。
 *
 */

/**
 * 建立程序调用图。
 *
 */
export function buildCallGraph(
  programCFG: ProgramCFGResult,
  options: CallGraphOptions = {}
) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildCallGraph() expects a buildProgramCFG() result");
  }

  const { program } = programCFG;
  const maxOps = normalizeMaxCalls(options.maxCalls);
  const ir =
    options.ir ??
    buildProgramIR(programCFG, {
      table: options.table,
      referencesById: options.referencesById,
      maxOps,
    });
  const { cfgs, table, referencesById, context } = ir;
  const { functionByNode, functionIdByCfgId } = context;

  const functions: CallGraphFunction[] = cfgs.map((cfg, index) => ({
    id: `fn${index}`,
    cfgId: cfg.id,
    name: cfg.name ?? null,
    kind: cfg.kind === "program" ? "program" : "function",
    bindingKey: bindingKeyOfFunction(cfg, table),
    nodeId: parentNodeIdOf(cfg, program, functionByNode),
    loc: cfg.node?.loc ?? null,
  }));

  const selected =
    maxOps !== undefined && ir.ops.length > maxOps
      ? ir.ops.slice(0, maxOps)
      : ir.ops;
  const truncated = ir.opsTruncated || selected.length < ir.ops.length;
  const diagnostics = verifyOps(selected, {
    requireResolution: true,
    partial: truncated,
  });

  const calls: CallGraphCall[] = [];
  const edges: CallGraphEdge[] = [];
  const callsByCaller = new Map<string, CallGraphCall[]>();
  const knownFunctionIds = new Set(functions.map((entry) => entry.id));
  let danglingTarget = false;

  for (let index = 0; index < selected.length; index++) {
    const op = selected[index];

    if (!op) {
      continue;
    }

    const callId = `c${index}`;
    const caller = context.functionIdByCfgId.get(op.cfgId);

    if (!caller) {
      throw new TypeError(`missing function id for cfg ${op.cfgId}`);
    }

    const fields = callGraphFieldsOf(op);
    const targetResult = validateTargets(op.targets, knownFunctionIds);
    danglingTarget = danglingTarget || targetResult.dangling;
    const resolution: CallResolutionKind =
      targetResult.dangling &&
      targetResult.hadTargets &&
      targetResult.targets.length === 0
        ? "unresolved"
        : resolutionKindOf(op.resolution);

    const callRecord = {
      id: callId,
      caller,
      nodeId: fields.nodeId,
      cfgId: op.cfgId,
      name: fields.name,
      accessPath: fields.accessPath,
      resolved: targetResult.targets,
      resolution,
      reason: op.reason,
      reasonCode: op.reasonCode ?? null,
      argumentAccessPaths: [...fields.argumentAccessPaths],
      loc: fields.loc,
    };

    calls.push(callRecord);

    if (targetResult.targets.length === 0) {
      edges.push({ caller, callee: null, callId, kind: "unresolved" });
    } else {
      for (const target of targetResult.targets) {
        edges.push({
          caller,
          callee: target,
          callId,
          // SAFETY: resolved targets imply a direct, IIFE, or method resolution.
          kind: op.resolution as CallGraphEdge["kind"],
        });
      }
    }

    let list = callsByCaller.get(caller);

    if (!list) {
      list = [];
      callsByCaller.set(caller, list);
    }

    list.push(callRecord);
  }

  const unresolvedCalls = calls.filter(
    (call) => call.resolution === "unresolved" || call.resolution === "dynamic"
  );

  const summaries = buildSummaries(
    cfgs,
    referencesById,
    functionIdByCfgId,
    callsByCaller
  );

  const limitations = [];

  for (const code of new Set(diagnostics.map((entry) => entry.code))) {
    limitations.push(code);
  }

  if (danglingTarget) {
    limitations.push("dangling-target");
  }

  if (!program.path.isProgram()) {
    throw new TypeError("call graph requires a Program NodePath");
  }

  const taint = collectGlobalTaint(program.path);

  if (taint.hasDirectEval) limitations.push("direct-eval");
  else if (taint.hasDynamicCode) limitations.push("function-constructor");

  if (taint.hasWith) {
    limitations.push("with-statement");
  }

  if (truncated) {
    limitations.push("call-budget");
  }

  return {
    functions,
    calls,
    edges,
    unresolvedCalls,
    summaries,
    limitations,
    diagnostics,
    complete: limitations.length === 0,
    stats: {
      functions: functions.length,
      calls: calls.length,
      edges: edges.length,
      resolved: calls.filter((call) => call.resolved.length > 0).length,
      unresolved: unresolvedCalls.length,
    },
  };
}

/** 计算函数名在共享绑定表中的 key；无法确定时返回 null。 */
function normalizeMaxCalls(value: number | undefined) {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
  ) {
    throw new TypeError(
      "buildCallGraph() option maxCalls must be a positive integer"
    );
  }

  return value;
}

function validateTargets(
  targets: readonly string[] | null | undefined,
  knownFunctionIds: ReadonlySet<string>
) {
  const values = Array.isArray(targets) ? targets : [];
  const valid: string[] = [];
  let dangling = Array.isArray(targets) ? false : targets != null;

  for (const target of values) {
    if (typeof target === "string" && knownFunctionIds.has(target)) {
      valid.push(target);
    } else {
      dangling = true;
    }
  }

  return {
    targets: valid,
    dangling,
    hadTargets: values.length > 0,
  };
}

/** 计算函数名在共享绑定表中的 key；无法确定时返回 null。 */
function bindingKeyOfFunction(cfg: FunctionCFG, table: BindingTable) {
  if (cfg.kind !== "function" || !cfg.path) {
    return null;
  }

  const parent = cfg.path.parentPath;

  if (parent?.isVariableDeclarator?.() && parent.node.init === cfg.node) {
    const idPath = parent.get("id");

    if (idPath?.isIdentifier?.()) {
      const { name } = idPath.node;
      const binding = idPath.scope.getBinding(name);

      if (binding) {
        return table.keyOf(binding, name);
      }
    }

    return null;
  }

  const node = cfg.node;
  // SAFETY: Reflect.get is checked as an object before reading its name field.
  const name =
    node &&
    Reflect.get(node, "id") &&
    typeof Reflect.get(node, "id") === "object"
      ? Reflect.get(Reflect.get(node, "id") as object, "name")
      : null;

  if (typeof name !== "string") {
    return null;
  }

  const own = cfg.path.isFunctionExpression?.()
    ? cfg.path.scope?.getBinding?.(name)
    : null;
  const outer = cfg.path.parentPath?.scope?.getBinding?.(name);
  const binding =
    (own ?? outer ?? cfg.path.scope?.getBinding?.(name) ?? null) || null;

  return binding ? table.keyOf(binding, name) : null;
}

/** 取函数在父图（最近的函数 / Program CFG）中对应的节点 id；没有直接节点时为 null。 */
function parentNodeIdOf(
  cfg: FunctionCFG,
  program: FunctionCFG,
  functionByNode: WeakMap<object, FunctionCFG>
) {
  if (cfg.kind === "program") {
    return null;
  }

  const parentCfg = parentCFGOf(cfg, program, functionByNode);

  if (!parentCfg) {
    return null;
  }

  const node = parentCfg.nodes.find((candidate) => candidate.node === cfg.node);

  return node ? node.id : null;
}

function parentCFGOf(
  cfg: FunctionCFG,
  program: FunctionCFG,
  functionByNode: WeakMap<object, FunctionCFG>
) {
  let path = cfg.path?.parentPath ?? null;

  while (path) {
    if (path.isProgram?.()) {
      return program;
    }

    if (isFunctionNode(path.node)) {
      return functionByNode.get(path.node) ?? null;
    }

    path = path.parentPath;
  }

  return null;
}

function buildSummaries(
  cfgs: readonly FunctionCFG[],
  referencesById: ReferencesById,
  functionIdByCfgId: ReadonlyMap<number, string>,
  callsByCaller: ReadonlyMap<string, CallGraphCall[]>
) {
  const summaries = new Map<string, CallGraphSummary>();

  for (const cfg of cfgs) {
    const id = functionIdByCfgId.get(cfg.id);
    const references = referencesById.get(cfg.id);

    if (!id || !references) {
      throw new TypeError(`missing callgraph inputs for cfg ${cfg.id}`);
    }

    const ownCalls = callsByCaller.get(id) ?? [];

    summaries.set(id, {
      id,
      name: cfg.name ?? null,
      parameterKeys: uniqueStrings(
        references.entryDefs
          .filter((def) => def.defKind === "param")
          .map((def) => def.bindingKey)
      ),
      returnExpressions: cfg.nodes.filter((node) => node.kind === "return")
        .length,
      calls: ownCalls.map((call) => call.id),
      writes: uniqueStrings(references.writes.map((write) => write.accessPath)),
      mayThrow: cfg.nodes.some((node) => node.kind === "throw"),
    });
  }

  return summaries;
}

function uniqueStrings(values: readonly (string | null)[]) {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const value of values) {
    if (value != null && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }

  return result;
}
