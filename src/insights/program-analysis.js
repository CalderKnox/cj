/**
 * 面向 restore 的程序分析门面：把一个 Program 的 CFG、共享绑定表、引用、
 * 数据流、抽象解释与符号执行收敛到一个惰性缓存上下文。
 *
 * 设计目标：
 * - **高内聚**：restore 的混合分析只需要 `createProgramAnalysis()` 一个入口；
 * - **低耦合**：restore 不再直接 import cfg / references / dataflow /
 *   abstract / symbolic / cross-validate 六个模块；
 * - **单一权威**：同一个 Program 只创建一个 binding table，引用与各层结果
 *   按 CFG 缓存，避免每个消费者各自重建；
 * - **只读**：不执行输入、不改写 AST；单层失败返回 `null`，由调用方保守降级。
 *
 * 这是基础设施，不是新的 MECE 分析层。
 */

import {
  evaluateAbstract,
  runAbstractInterpretation,
} from "./abstract-interpretation.js";
import { buildProgramCFG } from "./cfg.js";
import { crossValidateBranches } from "./cross-validate.js";
import { buildDataFlow } from "./dataflow.js";
import { createBindingTable, extractReferences } from "./references.js";
import { executeSymbolically } from "./symbolic.js";

/**
 * 为 restore 的混合分析建立惰性、共享上下文的程序分析门面。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {{
 *   table?: object,
 *   symbolicBudgets?: object,
 * }} [options]
 * @returns {{
 *   program: object,
 *   table: object,
 *   referencesFor: (cfg: object) => object | null,
 *   dataflowFor: (cfg: object) => object | null,
 *   abstractFor: (cfg: object) => object | null,
 *   symbolicFor: (cfg: object, options?: object) => object | null,
 *   crossValidate: (cfgs: object[], abstract: Map<number, object>, symbolic: Map<number, object>) => object,
 *   evaluateAbstract: Function,
 * }}
 */
export function createProgramAnalysis(programPath, options = {}) {
  if (!programPath?.isProgram?.()) {
    throw new TypeError("createProgramAnalysis() expects a Program NodePath");
  }

  const program = buildProgramCFG(programPath);
  const table = options.table ?? createBindingTable();
  const references = new Map();
  const dataflow = new Map();
  const abstract = new Map();
  const symbolic = new Map();

  const referencesFor = (cfg) => {
    if (!cfg) {
      return null;
    }

    if (!references.has(cfg.id)) {
      try {
        references.set(cfg.id, extractReferences(cfg, table));
      } catch {
        references.set(cfg.id, null);
      }
    }

    return references.get(cfg.id);
  };

  const dataflowFor = (cfg) => {
    if (!dataflow.has(cfg.id)) {
      try {
        dataflow.set(
          cfg.id,
          buildDataFlow(cfg, { references: referencesFor(cfg) })
        );
      } catch {
        dataflow.set(cfg.id, null);
      }
    }

    return dataflow.get(cfg.id);
  };

  const abstractFor = (cfg) => {
    if (!abstract.has(cfg.id)) {
      try {
        abstract.set(
          cfg.id,
          runAbstractInterpretation(cfg, {
            table,
            references: referencesFor(cfg),
          })
        );
      } catch {
        abstract.set(cfg.id, null);
      }
    }

    return abstract.get(cfg.id);
  };

  const symbolicFor = (cfg, symbolicOptions = {}) => {
    if (!symbolic.has(cfg.id)) {
      try {
        symbolic.set(
          cfg.id,
          executeSymbolically(cfg, {
            budgets: options.symbolicBudgets,
            includeObservations: false,
            ...symbolicOptions,
          })
        );
      } catch {
        symbolic.set(cfg.id, null);
      }
    }

    return symbolic.get(cfg.id);
  };

  return {
    program,
    table,
    referencesFor,
    dataflowFor,
    abstractFor,
    symbolicFor,
    crossValidate: crossValidateBranches,
    evaluateAbstract,
  };
}

export { evaluateAbstract };
