import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import type { CallNode } from "./call-shape.js";
import type { BindingTable } from "./op-symbol.js";

/** 污点传播轨迹中的一个稳定程序点。 */
export interface TaintProvenance {
  readonly nodeId: number;
  readonly accessPath: string;
  readonly kind: "source" | "propagate";
}

/** 抽象污点值；sources 使用稳定 source id 去重。 */
export interface TaintInfo {
  readonly sources: Set<string>;
  readonly provenance: TaintProvenance[];
  readonly unknown: boolean;
  readonly sanitized: boolean;
}

/** 被观测到的 source 事实。 */
export interface TaintSource {
  readonly id: string;
  readonly accessPath: string;
  readonly nodeId: number;
  readonly loc: t.SourceLocation | null;
}

/** 单条 source → sink finding 的轨迹点。 */
export interface TaintTraceStep {
  readonly nodeId: number;
  readonly accessPath: string;
  readonly kind: "source" | "propagate" | "sink";
}

/** source → sink finding 的纯数据输出。 */
export interface TaintFinding {
  readonly code: "tainted-flow";
  readonly source: TaintSource;
  readonly sink: {
    readonly name: string;
    readonly nodeId: number;
    readonly loc: t.SourceLocation | null;
    readonly argumentIndex: number;
  };
  readonly trace: TaintTraceStep[];
  readonly confidence: "medium" | "high";
  readonly message: string;
}

/** 归一化后的污点策略。 */
export interface TaintSpec {
  readonly sources: string[];
  readonly sinks: string[];
  readonly sanitizers: string[];
  readonly patternsArePrefixes: boolean;
}

/** 单个调用点匹配出的 source / sink / sanitizer 策略。 */
export interface TaintPolicy {
  readonly sanitized: boolean;
  readonly source: string | null;
  readonly sink: string | null;
  readonly label: string;
  readonly sourceLabel: string | null;
}

/** sink 检测所需的 CFG 投影。 */
export interface TaintCFG {
  readonly reachable?: ReadonlySet<number>;
  readonly nodes: readonly { readonly id: number }[];
}

/** 引用索引中的调用点投影。 */
export interface TaintCallReference {
  readonly nodeId: number;
  readonly name?: string | null;
  readonly path?: NodePath<CallNode> | null;
  readonly loc?: t.SourceLocation | null;
}

/** 引用索引中的写入点投影。 */
export interface TaintWriteReference {
  readonly nodeId: number;
  readonly accessPath?: string | null;
  readonly name: string;
  readonly path?: NodePath<t.Node> | null;
  readonly loc?: t.SourceLocation | null;
}

/** sink 检测读取的引用索引。 */
export interface TaintReferences {
  readonly calls: readonly TaintCallReference[];
  readonly writes: readonly TaintWriteReference[];
}

/** 单张 CFG 的节点投影。 */
export interface TaintCFGNode {
  readonly id: number;
  readonly functionId: number;
  readonly kind: string;
  readonly node: t.Node | null;
  readonly path: NodePath<t.Node> | null;
  readonly loc: t.SourceLocation | null;
}

/** CFG 边的方向投影。 */
export interface TaintCFGEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: string;
}

/** 观测到的调用站点（用于按求值顺序生成 finding）。 */
export interface TaintObservedCall {
  readonly path: NodePath<CallNode>;
  readonly policy: TaintPolicy;
  readonly arguments: readonly TaintInfo[];
  readonly nodeId: number;
  readonly loc: t.SourceLocation | null;
}

/** 观测到的写入站点（用于按求值顺序生成 finding）。 */
export interface TaintObservedWrite {
  readonly path: t.Node | null;
  readonly accessPath: string | null;
  readonly name: string | null;
  readonly info: TaintInfo;
  readonly nodeId: number;
  readonly loc: t.SourceLocation | null;
}

/** 按实际求值顺序接收调用 / 写入站点的观察者。 */
export interface TaintObserver {
  readonly onCall?: (site: TaintObservedCall) => void;
  readonly onWrite?: (site: TaintObservedWrite) => void;
}

/** 污点传播所需的可变上下文投影。 */
export interface TaintEvaluationContext extends TaintFindingContext {
  readonly cfg?: TaintFunctionCFG;
  readonly callOverrides?: ReadonlyMap<string, TaintInfo>;
  readonly observer?: TaintObserver;
}

/** 污点传播所需的可变上下文投影。 */
export interface TaintAnalysisContext extends TaintEvaluationContext {
  refs: TaintReferenceIndex;
  cfg: TaintFunctionCFG;
}

/** 单张 CFG 求解前由调用方准备的共享污点上下文。 */
export interface TaintSharedContext {
  readonly spec: TaintSpec;
  readonly sources: Map<string, TaintSource>;
  readonly callOverrides?: ReadonlyMap<string, TaintInfo>;
}

/** 过程间分析期间可替换的共享上下文。 */
export interface MutableTaintSharedContext extends TaintSharedContext {
  callOverrides: ReadonlyMap<string, TaintInfo>;
  interprocedural: boolean;
}

/** 单张 CFG 的收敛入口状态。 */
export interface TaintSolvedStates {
  readonly inStates: ReadonlyMap<number, ReadonlyMap<string, TaintInfo>>;
}

/** 引用索引中供传播器读取的绑定表。 */
export interface TaintReferenceIndex extends TaintReferences {
  readonly cfg?: TaintFunctionCFG;
  readonly table: BindingTable;
  readonly taggedTemplates?: readonly unknown[];
  readonly byNode?: ReadonlyMap<
    number,
    { readonly calls?: readonly TaintCallReference[] }
  >;
  readonly entryDefs?: readonly TaintEntryDefinition[];
}

/** 函数入口定义投影，用于把实参污点写入形参路径。 */
export interface TaintEntryDefinition {
  readonly defKind: string;
  readonly accessPath: string;
}

/** 单张函数 CFG 的传播投影。 */
export interface TaintFunctionCFG extends TaintCFG {
  readonly id: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly node: t.Node;
  readonly path: NodePath<t.Node>;
  readonly entry: number;
  readonly exit: number;
  readonly nodes: TaintCFGNode[];
  readonly edges: TaintCFGEdge[];
  readonly nodeById: Map<number, TaintCFGNode>;
  readonly successors: Map<number, TaintCFGEdge[]>;
  readonly predecessors: Map<number, TaintCFGEdge[]>;
  readonly reachable: Set<number>;
  readonly unreachable: number[];
}

/** 单张 CFG 的一次传播记录。 */
export interface TaintAnalysisRecord {
  readonly cfg: TaintFunctionCFG;
  readonly refs: TaintReferenceIndex;
  readonly ctx: TaintAnalysisContext;
  readonly inStates: ReadonlyMap<number, ReadonlyMap<string, TaintInfo>>;
  readonly outStates: ReadonlyMap<number, ReadonlyMap<string, TaintInfo>>;
  findings: TaintFinding[];
  readonly iterations: number;
  readonly converged: boolean;
  returnTaint?: TaintInfo;
}

/** 宽松调用图的调用方投影。 */
export interface TaintCallGraphInput {
  readonly complete?: boolean;
  readonly limitations?: readonly string[];
  readonly unresolvedCalls?: readonly string[] | readonly TaintCallDescriptor[];
  readonly functions?: TaintCallGraphCollection<TaintCallGraphEntry>;
  readonly cfgs?: TaintCallGraphCollection<TaintCallGraphEntry>;
  readonly calls?: TaintCallGraphCollection<TaintCallDescriptor>;
  readonly edges?: TaintCallGraphCollection<TaintCallEdge>;
}

/** 调用图集合可接受数组或按 key 索引的 Map。 */
export type TaintCallGraphCollection<T> =
  | readonly T[]
  | ReadonlyMap<unknown, T>;

/** 宽松调用图函数 / CFG 条目。 */
export interface TaintCallGraphEntry {
  readonly id?: unknown;
  readonly cfgId?: unknown;
  readonly nodes?: readonly TaintCFGNode[];
  readonly cfg?: TaintFunctionCFG | null;
  readonly cfgObject?: TaintFunctionCFG | null;
}

/** 宽松调用图调用描述符。 */
export interface TaintCallDescriptor {
  readonly id?: unknown;
  readonly nodeId?: number;
  readonly name?: string | null;
}

/** 宽松调用图边描述符。 */
export interface TaintCallEdge {
  readonly caller?: unknown;
  readonly callerId?: unknown;
  readonly from?: unknown;
  readonly callee?: unknown;
  readonly calleeId?: unknown;
  readonly to?: unknown;
  readonly callId?: unknown;
  readonly call?: unknown;
  readonly id?: unknown;
  readonly nodeId?: number;
  readonly name?: string | null;
}

/** 调用图解析后的 CFG 索引。 */
export interface TaintCallGraphResolution {
  readonly cfgs: TaintFunctionCFG[];
  readonly byKey: Map<unknown, TaintFunctionCFG>;
}

/** 过程间 seeds / return overrides 的稳定结果。 */
export interface TaintInterproceduralFlow {
  readonly seeds: ReadonlyMap<TaintFunctionCFG, ReadonlyMap<string, TaintInfo>>;
  readonly overrides: ReadonlyMap<string, TaintInfo>;
}

/** analyzeTaint() 的输入选项。 */
export interface TaintAnalysisOptions {
  readonly spec?: TaintSpec;
  readonly sources?: readonly string[] | ReadonlySet<string>;
  readonly sinks?: readonly string[] | ReadonlySet<string>;
  readonly sanitizers?: readonly string[] | ReadonlySet<string>;
  readonly patternsArePrefixes?: boolean;
  readonly references?: TaintReferenceIndex | null;
  readonly entryState?:
    | ReadonlyMap<string, TaintInfo>
    | Readonly<Record<string, TaintInfo>>;
  readonly callGraph?: TaintCallGraphInput;
  readonly maxIterations?: number;
  readonly maxInterproceduralRounds?: number;
}

/** analyzeTaint() 的稳定报告形状。 */
export interface TaintAnalysisReport {
  readonly cfg: TaintFunctionCFG;
  readonly spec: TaintSpec;
  readonly findings: TaintFinding[];
  readonly stateAtExit: ReadonlyMap<string, TaintInfo>;
  readonly iterations: number;
  readonly converged: boolean;
  readonly complete: boolean;
  readonly limitations: string[];
}

/** sink 解释器需要的分析上下文投影。 */
export interface TaintFindingContext {
  readonly table: BindingTable;
  readonly spec: TaintSpec;
  readonly sources: Map<string, TaintSource>;
  currentNodeId: number;
  currentLoc?: t.SourceLocation | null;
}
