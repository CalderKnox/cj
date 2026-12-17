import { positiveInteger } from "@cj/core/shared/budgets.js";

import {
  collectFindings,
  dedupFindings,
  sortFindings,
} from "./taint-findings.js";
import { runAnalysis } from "./taint-flow.js";
import {
  computeInterprocedural,
  detectDynamicCode,
  detectDynamicScope,
  detectUnmodeledTaintCaptures,
  resolveCallGraph,
  resolveReferences,
} from "./taint-interprocedural.js";
import { createTaintSpec } from "./taint-spec.js";
import { compareText, joinState, normalizeEntryState } from "./taint-state.js";
import type {
  MutableTaintSharedContext,
  TaintAnalysisOptions,
  TaintAnalysisRecord,
  TaintAnalysisReport,
  TaintCallEdge,
  TaintCallGraphInput,
  TaintCallGraphResolution,
  TaintFunctionCFG,
  TaintInfo,
  TaintInterproceduralFlow,
  TaintReferenceIndex,
} from "./taint-types.js";

export { createTaintSpec } from "./taint-spec.js";

/**
 * 信息流（污点）分析。
 *
 * MECE 定位：本模块只回答“敏感 source 能否沿数据流到达敏感 sink，经过哪些
 * 程序点”。它不做数值区间、不做路径可行性求解，也不解析调用图——过程间
 * 信息由调用方通过 `options.callGraph` 以宽松结构传入。
 *
 * 抽象状态是 `Map<accessPath, TaintInfo>`；`TaintInfo` 记录：
 * - `sources`：到达该访问路径的 source id 集合；
 * - `provenance`：`{ nodeId, accessPath, kind }` 传播轨迹（确定性排序/去重）；
 * - `unknown`：经过未解析调用或动态成员，置信度必须降级；
 * - `sanitized`：该值曾被 sanitizer 清洗。
 *
 * 传播规则与已知边界：
 * - 赋值 / 声明 / 更新把 RHS 污点写入 LHS；复合赋值先读后合并；
 * - 读取 `a.b` 会继承 `a` 上的污点（字段前缀）；写入 `a.b` 会把污点保守地
 *   汇总到根 `a`，因此之后读取 `a` 也可能被标记（过近似，已记录为限制）；
 * - 未解析调用合并实参污点并置 `unknown`，不会被当作“安全”；
 * - sanitizer 调用的返回值被清洗（sources 清空、`sanitized: true`），但不会
 *   清除实参自身已被写入的污点；
 * - 直接 `eval` / `with` 无法建模作用域，`complete` 置 false 并记录限制。
 *
 * 实现按职责拆分：`taint-spec.ts`（配置/匹配）、`taint-state.ts`（值代数）、
 * `taint-flow.ts`（求值/不动点）、`taint-findings.ts`（sink 报告）、
 * `taint-interprocedural.ts`（调用图桥接）。
 *
 */

/**
 * 在单张函数 CFG 上做前向污点分析。
 */
export function analyzeTaint(
  cfg: TaintFunctionCFG,
  options: TaintAnalysisOptions = {}
) {
  if (!cfg || !Array.isArray(cfg.nodes) || typeof cfg.entry !== "number") {
    throw new TypeError(
      "analyzeTaint() expects a CFG produced by buildProgramCFG()"
    );
  }

  const spec = options.spec ?? createTaintSpec(options);
  const shared: MutableTaintSharedContext = {
    spec,
    sources: new Map(),
    callOverrides: new Map(),
    interprocedural: false,
  };
  const limits = { maxIterations: options.maxIterations };
  const entryState = normalizeEntryState(options.entryState);

  // SAFETY: resolveReferences() returns the extractReferences() index contract.
  const mainRefs = resolveReferences(
    cfg,
    options.references ?? null
  ) as TaintReferenceIndex;
  let records = new Map<TaintFunctionCFG, TaintAnalysisRecord>();
  let mainRecord = analyzeOne(cfg, mainRefs, shared, entryState, limits);
  records.set(cfg, mainRecord);

  // SAFETY: resolveCallGraph() returns the documented cfg/byKey resolution shape.
  const graph = resolveCallGraph(
    options.callGraph,
    cfg
  ) as TaintCallGraphResolution;
  const interprocedural = analyzeInterprocedural(
    cfg,
    options,
    graph,
    shared,
    entryState,
    limits,
    records,
    mainRecord
  );
  records = interprocedural.records;
  mainRecord = interprocedural.mainRecord;

  const final = finalizeTaintCompleteness(
    records,
    interprocedural.complete,
    interprocedural.limitations
  );
  const findings = sortFindings(dedupFindings(records));

  return {
    cfg,
    spec,
    findings,
    stateAtExit: mainRecord.outStates.get(cfg.exit) ?? new Map(),
    iterations: final.iterations,
    converged: final.converged && interprocedural.converged,
    complete: final.complete,
    limitations: [...new Set(interprocedural.limitations)].sort(),
  };
}

function analyzeInterprocedural(
  cfg: TaintFunctionCFG,
  options: TaintAnalysisOptions,
  graph: TaintCallGraphResolution,
  shared: MutableTaintSharedContext,
  entryState: ReadonlyMap<string, TaintInfo>,
  limits: { readonly maxIterations?: number },
  initialRecords: Map<TaintFunctionCFG, TaintAnalysisRecord>,
  initialMain: TaintAnalysisRecord
) {
  const records = initialRecords;
  let mainRecord = initialMain;
  const limitations: string[] = [];
  let complete = true;

  if (!options.callGraph) {
    return {
      records,
      mainRecord,
      complete: false,
      converged: true,
      limitations: ["interprocedural-disabled"],
    };
  }

  shared.interprocedural = true;

  // 调用图不完整时污点结论不能声称完整；未解析调用可能携带敏感值。
  if (options.callGraph.complete === false) {
    complete = false;
    limitations.push("callgraph-incomplete");
  }

  for (const limitation of options.callGraph.limitations ?? []) {
    if (typeof limitation === "string") {
      limitations.push(limitation);
    }
  }

  if ((options.callGraph.unresolvedCalls ?? []).length > 0) {
    complete = false;
    limitations.push("unresolved-calls");
  }

  const validated = validateCallGraphEdges(options.callGraph, graph);

  if (validated.invalid) {
    complete = false;
    limitations.push("callgraph-incomplete");
  }

  for (const extra of graph.cfgs) {
    if (records.has(extra)) {
      continue;
    }
    // SAFETY: resolveReferences() returns the extractReferences() index contract.
    const refs = resolveReferences(extra, null) as TaintReferenceIndex;
    records.set(extra, analyzeOne(extra, refs, shared, new Map(), limits));
  }

  if (graph.cfgs.length === 0) {
    complete = false;
    limitations.push("interprocedural-incomplete");

    return { records, mainRecord, complete, converged: true, limitations };
  }

  // 迭代到过程间摘要稳定：调用链 / 递归可能让“实参 → 形参”或
  // “return 摘要 → 调用结果”多轮才传播到位。轮数有界，超限即失败关闭。
  const maxRounds = positiveInteger(options.maxInterproceduralRounds, 3);
  let signature: string | null = null;
  let stable = false;

  for (let round = 0; round < maxRounds; round++) {
    // SAFETY: computeInterprocedural() returns the documented seeds/overrides contract.
    const flow = computeInterprocedural(
      validated.callGraph,
      graph,
      records,
      cfg
    ) as TaintInterproceduralFlow;

    if (flow.seeds.size === 0 && flow.overrides.size === 0) {
      stable = true;
      break;
    }

    const nextSignature = interproceduralSignature(flow);

    if (nextSignature === signature) {
      stable = true;
      break;
    }

    signature = nextSignature;
    shared.callOverrides = flow.overrides;
    const next = advanceInterproceduralRecords(
      records,
      flow,
      cfg,
      entryState,
      shared,
      limits
    );
    records.clear();

    for (const [target, record] of next) {
      records.set(target, record);
    }

    const nextMain = records.get(cfg);

    if (nextMain) {
      mainRecord = nextMain;
    }
  }

  if (!stable) {
    complete = false;
    limitations.push("interprocedural-budget-exceeded");
  }

  return { records, mainRecord, complete, converged: stable, limitations };
}

function validateCallGraphEdges(
  callGraph: TaintCallGraphInput,
  graph: TaintCallGraphResolution
) {
  const rawEdges: unknown = callGraph.edges;

  if (rawEdges == null) {
    return { callGraph, invalid: false };
  }

  let values: unknown[];

  if (Array.isArray(rawEdges)) {
    values = rawEdges;
  } else if (rawEdges instanceof Map) {
    values = [...rawEdges.values()];
  } else {
    return {
      callGraph: { ...callGraph, edges: [] },
      invalid: true,
    };
  }

  const unresolvedDeclared = (callGraph.unresolvedCalls ?? []).length > 0;
  const valid: TaintCallEdge[] = [];
  let invalid = false;

  for (const raw of values) {
    if (!raw || typeof raw !== "object") {
      invalid = true;
      continue;
    }

    // SAFETY: the object guard above establishes a structural edge descriptor.
    const edge = raw as TaintCallEdge;
    const callerKey = edge.caller ?? edge.callerId ?? edge.from;
    const calleeKey = edge.callee ?? edge.calleeId ?? edge.to;
    const callerValid = callerKey != null && graph.byKey.has(callerKey);
    const calleeValid =
      calleeKey == null
        ? Reflect.get(edge, "kind") === "unresolved" && unresolvedDeclared
        : graph.byKey.has(calleeKey);

    if (callerValid && calleeValid) {
      valid.push(edge);
    } else {
      invalid = true;
    }
  }

  return {
    callGraph: invalid ? { ...callGraph, edges: valid } : callGraph,
    invalid,
  };
}

function advanceInterproceduralRecords(
  records: Map<TaintFunctionCFG, TaintAnalysisRecord>,
  flow: TaintInterproceduralFlow,
  cfg: TaintFunctionCFG,
  entryState: ReadonlyMap<string, TaintInfo>,
  shared: MutableTaintSharedContext,
  limits: { readonly maxIterations?: number }
) {
  const next = new Map<TaintFunctionCFG, TaintAnalysisRecord>();

  for (const [target, record] of records) {
    const seeds = flow.seeds.get(target);
    const seed: ReadonlyMap<string, TaintInfo> =
      target === cfg
        ? seeds
          ? joinState(entryState, seeds)
          : entryState
        : (seeds ?? new Map());

    next.set(target, analyzeOne(target, record.refs, shared, seed, limits));
  }

  return next;
}

function finalizeTaintCompleteness(
  records: Map<TaintFunctionCFG, TaintAnalysisRecord>,
  initialComplete: boolean,
  limitations: string[]
) {
  let complete = initialComplete;

  if (
    [...records.values()].some((record) => record.refs?.taggedTemplates?.length)
  ) {
    complete = false;
    limitations.push("tagged-template-not-modeled");
  }

  const dynamic = detectDynamicScope(records);

  if (dynamic.directEval) {
    complete = false;
    limitations.push("direct-eval");
  }

  const dynamicCode = detectDynamicCode(records);

  if (dynamicCode.indirectEval) {
    complete = false;
    limitations.push("indirect-eval");
  }

  if (dynamicCode.functionConstructor) {
    complete = false;
    limitations.push("function-constructor");
  }

  if (dynamic.withStatement) {
    complete = false;
    limitations.push("with-statement");
  }

  // 闭包捕获与 arguments 的跨过程读写不在当前传播模型内；无法证明时失败关闭。
  const captures = detectUnmodeledTaintCaptures(records);

  if (captures.closureCapture) {
    complete = false;
    limitations.push("closure-capture-not-modeled");
  }

  if (captures.argumentsReference) {
    complete = false;
    limitations.push("arguments-not-modeled");
  }

  let converged = true;
  let iterations = 0;

  for (const record of records.values()) {
    converged = converged && record.converged;
    iterations += record.iterations;
  }

  if (!converged) {
    complete = false;
    limitations.push("iteration-budget-exceeded");
  }

  return { complete, converged, iterations };
}
/**
 * 把污点报告压缩成可写入 JSON 审计的纯对象（无 Map / Set）。
 *
 */
export function summarizeTaint(report: TaintAnalysisReport) {
  const findings = report.findings.map((finding) => ({
    code: finding.code,
    source: {
      id: finding.source.id,
      accessPath: finding.source.accessPath,
      nodeId: finding.source.nodeId,
      loc: finding.source.loc ?? null,
    },
    sink: {
      name: finding.sink.name,
      nodeId: finding.sink.nodeId,
      loc: finding.sink.loc ?? null,
      argumentIndex: finding.sink.argumentIndex,
    },
    trace: finding.trace.map((step) => ({
      nodeId: step.nodeId,
      accessPath: step.accessPath,
      kind: step.kind,
    })),
    confidence: finding.confidence,
    message: finding.message,
  }));

  const confidence = new Map<string, number>([
    ["high", 0],
    ["medium", 0],
    ["low", 0],
  ]);

  for (const finding of findings) {
    const key: unknown = finding.confidence;

    if (typeof key !== "string" || !confidence.has(key)) {
      throw new TypeError(
        "summarizeTaint() received a finding with unknown confidence"
      );
    }

    confidence.set(key, (confidence.get(key) ?? 0) + 1);
  }

  const stateAtExit = [...(report.stateAtExit ?? new Map()).entries()]
    .map(([accessPath, info]) => ({
      accessPath,
      sources: [...info.sources].sort(),
      unknown: Boolean(info.unknown),
      sanitized: Boolean(info.sanitized),
    }))
    .sort((left, right) => compareText(left.accessPath, right.accessPath));

  return {
    complete: report.complete,
    converged: report.converged,
    iterations: report.iterations,
    findingCount: findings.length,
    confidence: {
      high: confidence.get("high") ?? 0,
      medium: confidence.get("medium") ?? 0,
      low: confidence.get("low") ?? 0,
    },
    limitations: [...report.limitations],
    findings,
    stateAtExit,
  };
}

function analyzeOne(
  cfg: TaintFunctionCFG,
  refs: TaintReferenceIndex,
  shared: MutableTaintSharedContext,
  entryState: ReadonlyMap<string, TaintInfo>,
  limits: { readonly maxIterations?: number }
) {
  const solved = runAnalysis(cfg, refs, shared, new Map(entryState), limits);
  const record: TaintAnalysisRecord = { ...solved, findings: [] };
  const findings = new Map<string, TaintAnalysisRecord["findings"][number]>();
  collectFindings(cfg, refs, record.ctx, record, findings);
  record.findings = [...findings.values()];

  return record;
}

/** 过程间摘要的稳定签名，用于判断不动点是否已收敛。 */
function interproceduralSignature(flow: TaintInterproceduralFlow) {
  const seeds: string[] = [];

  for (const [target, state] of flow.seeds) {
    const cfgId = target?.id ?? -1;

    const entries = [...state.entries()].sort((left, right) =>
      compareText(left[0], right[0])
    );

    for (const [accessPath, info] of entries) {
      seeds.push(`${cfgId}|${accessPath}|${infoSignature(info)}`);
    }
  }

  const overrides = [...flow.overrides.entries()]
    .map(([nodeId, info]) => `${nodeId}|${infoSignature(info)}`)
    .sort(compareText);

  return `${seeds.sort(compareText).join(";")}#${overrides.join(";")}`;
}

function infoSignature(info: TaintInfo) {
  const provenance = info.provenance
    .map((entry) => `${entry.nodeId}:${entry.accessPath}:${entry.kind}`)
    .join(">");

  return [
    [...info.sources].sort(compareText).join(","),
    info.unknown ? 1 : 0,
    info.sanitized ? 1 : 0,
    provenance,
  ].join("|");
}
