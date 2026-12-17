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
  const table =
    options.table === undefined ? createBindingTable() : options.table;

  validateBindingTable(table);

  const referencesById = resolveReferencesById(
    cfgs,
    table,
    options.referencesById
  );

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

function validateBindingTable(table: BindingTable) {
  if (
    table === null ||
    typeof table !== "object" ||
    typeof Reflect.get(table, "keyOf") !== "function"
  ) {
    throw new TypeError(
      "buildProgramIR() table must provide a keyOf() binding resolver"
    );
  }
}

/** 校验外部 references 索引与本次 table / CFG 同源且完整覆盖。 */
function resolveReferencesById(
  cfgs: readonly FunctionCFG[],
  table: BindingTable,
  provided: Map<number, References> | undefined
) {
  if (provided === undefined) {
    const referencesById = new Map<number, References>();

    for (const cfg of cfgs) {
      referencesById.set(cfg.id, extractReferences(cfg, table));
    }

    return referencesById;
  }

  if (!(provided instanceof Map)) {
    throw new TypeError("buildProgramIR() referencesById must be a Map");
  }

  const cfgIds = new Set(cfgs.map((cfg) => cfg.id));

  for (const key of provided.keys()) {
    if (typeof key !== "number" || !cfgIds.has(key)) {
      throw new RangeError(
        `buildProgramIR() referencesById has unexpected cfg ${String(key)}`
      );
    }
  }

  for (const cfg of cfgs) {
    const references = provided.get(cfg.id);

    if (!references || typeof references !== "object") {
      throw new TypeError(
        `buildProgramIR() missing references for cfg ${cfg.id}`
      );
    }

    const referenceTable = Reflect.get(references, "table");

    if (referenceTable !== table) {
      throw new TypeError(
        `buildProgramIR() references table mismatch for cfg ${cfg.id}`
      );
    }

    const referenceCfg = Reflect.get(references, "cfg");

    if (referenceCfg !== undefined && referenceCfg !== cfg) {
      throw new TypeError(
        `buildProgramIR() references cfg mismatch for cfg ${cfg.id}`
      );
    }

    for (const field of [
      "defs",
      "reads",
      "writes",
      "calls",
      "taggedTemplates",
      "entryDefs",
    ] as const) {
      if (!Array.isArray(Reflect.get(references, field))) {
        throw new TypeError(
          `buildProgramIR() references.${field} must be an array for cfg ${cfg.id}`
        );
      }
    }

    if (!(Reflect.get(references, "byNode") instanceof Map)) {
      throw new TypeError(
        `buildProgramIR() references.byNode must be a Map for cfg ${cfg.id}`
      );
    }
  }

  return provided;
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
