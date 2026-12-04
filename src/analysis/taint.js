import {
  collectFindings,
  dedupFindings,
  sortFindings,
} from "./taint-findings.js";
import { runAnalysis } from "./taint-flow.js";
import {
  computeInterprocedural,
  detectDynamicScope,
  resolveCallGraph,
  resolveReferences,
} from "./taint-interprocedural.js";
import { createTaintSpec } from "./taint-spec.js";
import { compareText, normalizeEntryState } from "./taint-state.js";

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
 * 实现按职责拆分：`taint-spec.js`（配置/匹配）、`taint-state.js`（值代数）、
 * `taint-flow.js`（求值/不动点）、`taint-findings.js`（sink 报告）、
 * `taint-interprocedural.js`（调用图桥接）。
 *
 * @typedef {import("./taint-state.js").TaintInfo} TaintInfo
 * @typedef {import("./taint-spec.js").TaintSpec} TaintSpec
 */

/**
 * 在单张函数 CFG 上做前向污点分析。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg 目标函数（或 Program）CFG。
 * @param {{
 *   spec?: TaintSpec,
 *   sources?: string[] | Set<string>,
 *   sinks?: string[] | Set<string>,
 *   sanitizers?: string[] | Set<string>,
 *   patternsArePrefixes?: boolean,
 *   references?: object,
 *   entryState?: Map<string, TaintInfo> | Record<string, TaintInfo>,
 *   callGraph?: object,
 *   maxIterations?: number,
 *   maxInterproceduralRounds?: number,
 * }} [options]
 * @returns {{
 *   cfg: object,
 *   spec: TaintSpec,
 *   findings: Array<object>,
 *   stateAtExit: Map<string, TaintInfo>,
 *   iterations: number,
 *   converged: boolean,
 *   complete: boolean,
 *   limitations: string[],
 * }}
 */
export function analyzeTaint(cfg, options = {}) {
  if (!cfg || !Array.isArray(cfg.nodes) || typeof cfg.entry !== "number") {
    throw new TypeError(
      "analyzeTaint() expects a CFG produced by buildProgramCFG()"
    );
  }

  const spec = options.spec ?? createTaintSpec(options);

  const shared = {
    spec,
    sources: new Map(),
    callOverrides: new Map(),
    interprocedural: false,
  };

  const limits = { maxIterations: options.maxIterations };
  const entryState = normalizeEntryState(options.entryState);

  const mainRefs = resolveReferences(cfg, options.references);
  let records = new Map();
  let mainRecord = analyzeOne(cfg, mainRefs, shared, entryState, limits);
  records.set(cfg, mainRecord);

  const graph = resolveCallGraph(options.callGraph, cfg);
  const limitations = [];
  let complete = true;

  if (options.callGraph) {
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

    for (const extra of graph.cfgs) {
      if (records.has(extra)) {
        continue;
      }
      const refs = resolveReferences(extra, null);
      records.set(extra, analyzeOne(extra, refs, shared, new Map(), limits));
    }

    if (graph.cfgs.length === 0) {
      complete = false;
      limitations.push("interprocedural-incomplete");
    } else {
      // 迭代到过程间摘要稳定：调用链 / 递归可能让“实参 → 形参”或
      // “return 摘要 → 调用结果”多轮才传播到位。轮数有界，超限即失败关闭。
      const maxRounds = options.maxInterproceduralRounds ?? 3;
      let signature = null;
      let stable = false;

      for (let round = 0; round < maxRounds; round++) {
        const flow = computeInterprocedural(
          options.callGraph,
          graph,
          records,
          cfg
        );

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
        const next = new Map();

        for (const [target, record] of records) {
          const seed =
            target === cfg ? entryState : (flow.seeds.get(target) ?? new Map());

          next.set(
            target,
            analyzeOne(target, record.refs, shared, seed, limits)
          );
        }

        records = next;
        mainRecord = records.get(cfg);
      }

      if (!stable) {
        complete = false;
        limitations.push("interprocedural-budget-exceeded");
      }
    }
  } else {
    complete = false;
    limitations.push("interprocedural-disabled");
  }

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

  if (dynamic.withStatement) {
    complete = false;
    limitations.push("with-statement");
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

  const findings = sortFindings(dedupFindings(records));

  return {
    cfg,
    spec,
    findings,
    stateAtExit: mainRecord.outStates.get(cfg.exit) ?? new Map(),
    iterations,
    converged,
    complete,
    limitations: [...new Set(limitations)].sort(),
  };
}

/**
 * 把污点报告压缩成可写入 JSON 审计的纯对象（无 Map / Set）。
 *
 * @param {ReturnType<typeof analyzeTaint>} report
 * @returns {object}
 */
export function summarizeTaint(report) {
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

  const confidence = { high: 0, medium: 0, low: 0 };

  for (const finding of findings) {
    confidence[finding.confidence] += 1;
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
    confidence,
    limitations: [...report.limitations],
    findings,
    stateAtExit,
  };
}

function analyzeOne(cfg, refs, shared, entryState, limits) {
  const record = runAnalysis(cfg, refs, shared, entryState, limits);
  const findings = new Map();
  collectFindings(cfg, refs, record.ctx, record, findings);
  record.findings = [...findings.values()];

  return record;
}

/** 过程间摘要的稳定签名，用于判断不动点是否已收敛。 */
function interproceduralSignature(flow) {
  const seeds = [];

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

function infoSignature(info) {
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
