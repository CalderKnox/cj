import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import type { createProgramAnalysis } from "@cj/analysis/program-analysis.js";
import type { ReferenceAccess } from "@cj/analysis/references.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";

import type { ObjectHazards } from "./hybrid-analysis-hazards.js";
import type { LiteralValue } from "./literal-node.js";

/**
 * 混合数据流驱动的解码解析器内部类型契约（`hybrid-analysis.ts` 的伴生模块）。
 *
 * 这些类型只描述分析 bundle 与解析上下文，不包含运行时逻辑；拆出后主模块
 * 保持在仓库行数上限内，且对外导出面保持不变。
 */

/** 程序级分析结果的类型。 */
export type ProgramAnalysis = ReturnType<typeof createProgramAnalysis>;

/** 程序 CFG 聚合视图。 */
export type ProgramCFG = ProgramAnalysis["program"];

/** 单个函数 CFG。 */
export type FunctionCFG = ProgramCFG["program"];

/** 数据流分析结果。 */
export type Dataflow = NonNullable<ReturnType<ProgramAnalysis["dataflowFor"]>>;

/** 抽象解释结果。 */
export type Abstract = NonNullable<ReturnType<ProgramAnalysis["abstractFor"]>>;

/** 符号执行结果。 */
export type Symbolic = NonNullable<ReturnType<ProgramAnalysis["symbolicFor"]>>;

/** 单个到达定义。 */
export type DefinitionSite = Dataflow["definitions"][number];

/** CFG 节点。 */
export type CFGNode = FunctionCFG["nodes"][number];

/** 符号执行路径。 */
export type SymbolicPath = Symbolic["paths"][number];

/** 符号执行不可用时的占位结果。 */
export interface UnavailableSymbolic {
  readonly unavailable: true;
  readonly paths: readonly SymbolicPath[];
  readonly truncated: true;
}

/** 符号执行结果的 bundle。 */
export type SymbolicBundle =
  | (Symbolic & { readonly unavailable?: false })
  | UnavailableSymbolic;

/** 交叉验证结论。 */
export interface CrossBundle {
  readonly disagreements: readonly { readonly code: string }[];
}

/** 单函数分析 bundle：CFG、数据流、抽象解释与符号执行证据。 */
export interface AnalysisBundle {
  cfg: FunctionCFG;
  analysis: ProgramAnalysis;
  taint: GlobalTaint;
  dataflow: Dataflow | null;
  abstract: Abstract | null;
  symbolic: SymbolicBundle | null;
  cross: CrossBundle | null;
  byId: Map<string, DefinitionSite> | null;
  byAst: Map<t.Node, CFGNode> | null;
  readByAst: Map<t.Node, ReferenceAccess> | null;
  definitionNodesByKey: Map<string, Set<number>> | null;
  classEffectStart: number;
  unavailable: boolean;
}

/** 已解析的常量值及其证据层。 */
export interface ResolvedConstant {
  value: LiteralValue;
  layers: string[];
}

/** 解析器的共享上下文。 */
export interface HybridContext {
  analysis: ProgramAnalysis;
  table: ProgramAnalysis["table"];
  captured: Set<Binding>;
  hazards: ObjectHazards;
  taint: GlobalTaint;
  memberWrites: ReadonlySet<string>;
  argumentsFunctions: Set<t.Function>;
  bundles: Map<number, AnalysisBundle>;
  cfgFor: (path: NodePath) => FunctionCFG;
  bundleFor: (cfg: FunctionCFG) => AnalysisBundle;
}

/** 创建混合分析器的可选项。 */
export interface HybridAnalysisOptions {
  readonly memberWrites?: Set<string>;
}
