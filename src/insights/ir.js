import { buildCallOps } from "./call-op.js";
import { MODULE_IR_VERSION } from "./ir-core.js";
import { lowerProgram } from "./ir-lower.js";
import { createBindingTable, extractReferences } from "./references.js";

/** ProgramIR 的版本；缓存与诊断键的一部分。 */
export const IR_VERSION = 1;

export { MODULE_IR_VERSION };

/**
 * 一次构建共享上下文：binding table、references、function index 与 js.call ops。
 *
 * @param {object} programCFG `buildProgramCFG()` 的结果。
 * @param {{
 *   table?: object,
 *   referencesById?: Map<number, object>,
 *   maxOps?: number,
 * }} [options]
 */
export function buildProgramIR(programCFG, options = {}) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildProgramIR() expects a buildProgramCFG() result");
  }

  const cfgs = orderedCFGs(programCFG.program, programCFG.functions);
  const table = options.table ?? createBindingTable();
  const referencesById = options.referencesById ?? new Map();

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
  const opSet = buildCallOps(programCFG, {
    cfgs,
    table,
    referencesById,
    context,
    maxOps: options.maxOps,
  });

  return Object.freeze({
    version: IR_VERSION,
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
 * 构建 CJIR v2 的 `ModuleIR`（惰性入口）。
 *
 * 调用方必须传入已经建立的 binding table，保证绑定键与引用索引同源；
 * 本函数不创建新的 table，避免重复编号。
 *
 * @param {object} programPath Babel Program 的 NodePath
 * @param {{ table: object, sourceHash?: string, astVersion?: number }} options
 * @returns {object} ModuleIR
 */
export function buildModuleIR(programPath, options = {}) {
  return lowerProgram(programPath, options);
}

/**
 * 按 id 去除重复并保证 Program 在最前，其余保持传入顺序。
 *
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {import("./cfg.js").FunctionCFG[]} listed
 * @returns {import("./cfg.js").FunctionCFG[]}
 */
export function orderedCFGs(program, listed) {
  const result = [];
  const seen = new Set();

  const push = (cfg) => {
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
