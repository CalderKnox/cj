import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { buildCallOps } from "./call-op.js";
import type { buildProgramCFG } from "./cfg.js";
import { MODULE_IR_VERSION } from "./ir-core.js";
import { lowerProgram } from "./ir-lower.js";
import { createBindingTable, extractReferences } from "./references.js";

type ProgramCFGResult = ReturnType<typeof buildProgramCFG>;
type FunctionCFG = ProgramCFGResult["program"];
type BindingTable = ReturnType<typeof createBindingTable>;
type References = ReturnType<typeof extractReferences>;
type ModuleIR = ReturnType<typeof lowerProgram>;

interface BuildProgramIROptions {
  readonly table?: BindingTable;
  readonly referencesById?: Map<number, References>;
  readonly maxOps?: number;
  readonly sourceHash?: string;
  readonly astVersion?: number;
}

interface BuildModuleIROptions {
  readonly table: BindingTable;
  readonly sourceHash?: string;
  readonly astVersion?: number;
}

/** ProgramIR 的版本；缓存与诊断键的一部分。v2 起由结构化 ModuleIR 投影。 */
export const IR_VERSION = 2;

export { MODULE_IR_VERSION };

/**
 * 一次构建共享上下文：binding table、references、function index 与 js.call ops。
 *
 */
export function buildProgramIR(
  programCFG: ProgramCFGResult,
  options: BuildProgramIROptions = {}
) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildProgramIR() expects a buildProgramCFG() result");
  }

  const cfgs = orderedCFGs(programCFG.program, programCFG.functions);
  const table = options.table ?? createBindingTable();
  const referencesById =
    options.referencesById ?? new Map<number, References>();

  if (!options.referencesById) {
    for (const cfg of cfgs) {
      referencesById.set(cfg.id, extractReferences(cfg, table));
    }
  }

  const functionByNode = programCFG.functionByNode ?? new WeakMap();
  const functionIdByCfgId = new Map(
    cfgs.map((cfg, index) => [cfg.id, `fn${index}`])
  );
  const context = { functionByNode, functionIdByCfgId };
  const module = buildModuleFor(programCFG, table, options);
  const opSet = buildCallOps(programCFG, {
    cfgs,
    table,
    referencesById,
    context,
    module,
    maxOps: options.maxOps,
  });

  return Object.freeze({
    version: IR_VERSION,
    module,
    program: programCFG.program,
    functions: programCFG.functions,
    byId: programCFG.byId,
    cfgs,
    table,
    referencesById,
    context,
    ops: opSet.ops,
    opsTotal: opSet.total,
    opsTruncated: opSet.truncated,
    byOpId: opSet.byId,
    byNodeId: opSet.byNodeId,
    byNode: opSet.byNode,
  });
}

/**
 * 为一次 ProgramIR 构建共享的 v2 `ModuleIR`；缺少 Program NodePath 时返回 null。
 *
 */
function buildModuleFor(
  programCFG: ProgramCFGResult,
  table: BindingTable,
  options: BuildProgramIROptions
) {
  const programPath = programCFG.program?.path;

  if (programPath?.node?.type !== "Program") {
    return null;
  }

  return lowerProgram(programPath, {
    table,
    sourceHash: options.sourceHash,
    astVersion: options.astVersion,
  }) satisfies ModuleIR;
}

/**
 * 构建 CJIR v2 的 `ModuleIR`（惰性入口）。
 *
 * 调用方必须传入已经建立的 binding table，保证绑定键与引用索引同源；
 * 本函数不创建新的 table，避免重复编号。
 *
 */
export function buildModuleIR(
  programPath: NodePath<t.Program>,
  options: BuildModuleIROptions
) {
  return lowerProgram(programPath, options) satisfies ModuleIR;
}

/**
 * 按 id 去除重复并保证 Program 在最前，其余保持传入顺序。
 *
 */
export function orderedCFGs(
  program: FunctionCFG,
  listed: readonly FunctionCFG[]
) {
  const result: FunctionCFG[] = [];
  const seen = new Set<number>();

  const push = (cfg: FunctionCFG | null | undefined) => {
    if (!cfg || seen.has(cfg.id)) {
      return;
    }

    seen.add(cfg.id);
    result.push(cfg);
  };

  push(program);

  for (const cfg of listed) {
    push(cfg);
  }

  return result;
}
