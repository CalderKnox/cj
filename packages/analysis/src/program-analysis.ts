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

import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import {
  evaluateAbstract,
  runAbstractInterpretation,
} from "./abstract-interpretation.js";
import { buildProgramCFG } from "./cfg.js";
import { crossValidateBranches } from "./cross-validate.js";
import { buildDataFlow } from "./dataflow.js";
import { createBindingTable, extractReferences } from "./references.js";
import { executeSymbolically } from "./symbolic.js";

type FunctionCFG = ReturnType<typeof buildProgramCFG>["program"];
type ProgramCFGResult = ReturnType<typeof buildProgramCFG>;
type ReferencesResult = ReturnType<typeof extractReferences>;
type DataflowResult = ReturnType<typeof buildDataFlow>;
type AbstractResult = ReturnType<typeof runAbstractInterpretation>;
type SymbolicResult = ReturnType<typeof executeSymbolically>;
type SymbolicOptions = NonNullable<Parameters<typeof executeSymbolically>[1]>;
type CrossValidateResult = ReturnType<typeof crossValidateBranches>;

interface ProgramAnalysisOptions {
  readonly table?: ReturnType<typeof createBindingTable>;
  readonly symbolicBudgets?: SymbolicOptions["budgets"];
}

interface ProgramAnalysisFacade {
  readonly program: ProgramCFGResult;
  readonly table: ReturnType<typeof createBindingTable>;
  referencesFor: (
    cfg: FunctionCFG | null | undefined
  ) => ReferencesResult | null;
  dataflowFor: (cfg: FunctionCFG) => DataflowResult | null;
  abstractFor: (cfg: FunctionCFG) => AbstractResult | null;
  symbolicFor: (
    cfg: FunctionCFG,
    symbolicOptions?: Omit<SymbolicOptions, "budgets" | "includeObservations">
  ) => SymbolicResult | null;
  readonly crossValidate: (
    ...args: Parameters<typeof crossValidateBranches>
  ) => CrossValidateResult;
  readonly evaluateAbstract: typeof evaluateAbstract;
}

/**
 * 为 restore 的混合分析建立惰性、共享上下文的程序分析门面。
 */
export function createProgramAnalysis(
  programPath: NodePath<t.Program>,
  options: ProgramAnalysisOptions = {}
) {
  if (!programPath?.isProgram()) {
    throw new TypeError("createProgramAnalysis() expects a Program NodePath");
  }

  const program = buildProgramCFG(programPath);
  const table = options.table ?? createBindingTable();
  const references = new Map<number, ReferencesResult | null>();
  const dataflow = new Map<number, DataflowResult | null>();
  const abstract = new Map<number, AbstractResult | null>();
  const symbolic = new Map<string, SymbolicResult | null>();

  const referencesFor = (cfg: FunctionCFG | null | undefined) => {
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

    return references.get(cfg.id) ?? null;
  };

  const dataflowFor = (cfg: FunctionCFG) => {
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

    return dataflow.get(cfg.id) ?? null;
  };

  const abstractFor = (cfg: FunctionCFG) => {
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

    return abstract.get(cfg.id) ?? null;
  };

  const symbolicFor = (
    cfg: FunctionCFG,
    symbolicOptions: Omit<
      SymbolicOptions,
      "budgets" | "includeObservations"
    > = {}
  ) => {
    const effectiveOptions = {
      budgets: options.symbolicBudgets,
      includeObservations: false,
      ...symbolicOptions,
    };
    // 缓存键必须包含生效选项：不同 seed / capturedKeys / budgets 会产生
    // 不同符号路径，只按 cfg.id 缓存会返回陈旧结果。
    const cacheKey = `${cfg.id}|${stableOptionKey(effectiveOptions)}`;

    if (!symbolic.has(cacheKey)) {
      try {
        symbolic.set(cacheKey, executeSymbolically(cfg, effectiveOptions));
      } catch {
        symbolic.set(cacheKey, null);
      }
    }

    return symbolic.get(cacheKey) ?? null;
  };

  const facade: ProgramAnalysisFacade = {
    program,
    table,
    referencesFor,
    dataflowFor,
    abstractFor,
    symbolicFor,
    crossValidate: crossValidateBranches,
    evaluateAbstract,
  };

  return facade;
}

/** 生成与对象键顺序、值和类别无关的缓存键片段。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- option payloads are arbitrary runtime values
function stableOptionKey(value: unknown, seen = new Set<object>()): string {
  if (value === undefined) {
    return "undefined";
  }

  if (value === null) {
    return "null";
  }

  const type = typeof value;

  if (type === "number") {
    return `number:${Object.is(value, -0) ? "-0" : String(value)}`;
  }

  if (type === "string") {
    return `string:${JSON.stringify(value)}`;
  }

  if (type === "boolean" || type === "bigint" || type === "symbol") {
    return `${type}:${String(value)}`;
  }

  if (type !== "object") {
    return type;
  }

  // SAFETY: typeof value === "object" and value !== null were checked above.
  const object = value as object;

  if (seen.has(object)) {
    return "cycle";
  }

  seen.add(object);

  let encoded: string;

  if (Array.isArray(value)) {
    encoded = `[${value.map((entry) => stableOptionKey(entry, seen)).join(",")}]`;
  } else {
    const keys = Object.keys(object).sort();

    encoded = `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableOptionKey(Reflect.get(object, key), seen)}`
      )
      .join(",")}}`;
  }

  seen.delete(object);

  return encoded;
}

export { evaluateAbstract };
