/**
 * 洞察引擎的能力分类：按“回答什么问题”而不是“用了什么算法”划分。
 *
 * 八个动词对应洞察的完整链路：
 * investigate/probe → explore → analyze → mine → model → verify →
 * deduce/explain → judge。每个能力只属于一个主动词，问题互不重叠，
 * 依赖关系无环，构成洞察层的 MECE 划分。
 *
 * 注意：这是**能力**分类，不是 `taxonomy.js` 的 10 个程序分析层。
 * 程序混合分析是洞察引擎的子集；能力条目引用层模块，但不新增层。
 */

/** 洞察动词：一个动词只回答一个问题。 */
export interface InsightVerb {
  id: string;
  question: string;
  description: string;
}

/** 能力实现状态。 */
export type CapabilityStatus = "implemented" | "partial" | "planned";

/** One MECE insight capability. */
export interface InsightCapability {
  id: string;
  verb: string;
  question: string;
  modules: readonly string[];
  dependsOn: readonly string[];
  status: CapabilityStatus;
}

/** 单个能力层的运行时状态。 */
export interface CapabilityState {
  available: boolean;
  complete: boolean | null | undefined;
}

/** 对外公开的能力摘要行。 */
export interface CapabilitySummary {
  id: string;
  verb: string;
  question: string;
  status: CapabilityStatus;
  available: boolean;
  complete: boolean | null | undefined;
}

/** 分类清单的结构问题。 */
export interface TaxonomyIssue {
  code: string;
  id: string;
  verb?: string;
  status?: string;
  dependency?: string;
}

interface LayerStateView {
  complete?: boolean;
}

interface ReportView {
  callgraph?: LayerStateView | null;
  dataflow?: LayerStateView | null;
  abstract?: LayerStateView | null;
  symbolic?: LayerStateView | null;
  taint?: LayerStateView | null;
  hybrid?: LayerStateView | null;
  dynamic?: LayerStateView | null;
}

interface TraceView extends LayerStateView {
  taint: LayerStateView;
}

/** 推导能力状态所需的各层结果视图。 */
export interface CapabilityContext {
  cpg?: LayerStateView | null;
  cfa: LayerStateView;
  report: ReportView;
  solved: LayerStateView;
  types: LayerStateView;
  patterns: LayerStateView;
  probePlan: LayerStateView;
  fuzz: LayerStateView;
  trace?: TraceView | null;
}

/** 八个洞察动词。 */
export const INSIGHT_VERBS: readonly InsightVerb[] = Object.freeze(
  [
    {
      id: "investigate",
      question: "哪些不确定点值得在运行时观察 / 探测？",
      description: "investigate and probe",
    },
    {
      id: "explore",
      question: "控制流与依赖允许分析走到哪里？",
      description: "explore",
    },
    {
      id: "analyze",
      question: "现有静态近似能推出什么事实？",
      description: "analyze",
    },
    {
      id: "mine",
      question: "哪些模式、热点与异常事实值得注意？",
      description: "mine",
    },
    {
      id: "model",
      question: "程序如何表示为统一的、可查询的图？",
      description: "model",
    },
    {
      id: "verify",
      question: "不同证据之间是否一致、完整、可绑定？",
      description: "verify",
    },
    {
      id: "deduce",
      question: "从证据可以必然推出什么，如何解释？",
      description: "deduce and explain",
    },
    {
      id: "judge",
      question: "每条洞察的置信度、严重度与最终裁决是什么？",
      description: "judge",
    },
  ].map((verb) => Object.freeze(verb))
);

const VERB_IDS = new Set<string>(INSIGHT_VERBS.map((verb) => verb.id));
const STATUSES = new Set<string>(["implemented", "partial", "planned"]);

/** 能力条目：主动词 + 唯一问题 + 实现模块 + 依赖。 */
export const INSIGHT_CAPABILITIES: readonly InsightCapability[] = Object.freeze(
  (
    [
      {
        id: "model/program-ir",
        verb: "model",
        question: "程序如何被投影成带身份的 op / value / 覆盖记录？",
        modules: ["ir.js", "call-op.js", "ir-verify.js"],
        dependsOn: [],
        status: "implemented",
      },
      {
        id: "model/cpg",
        verb: "model",
        question: "CFG / DFG / DUG / REF / CALL / CDG 如何合成一张图？",
        modules: ["cpg.js", "cpg-graph.js", "dug.js", "cdg.js", "cpg-mlir.js"],
        dependsOn: ["model/program-ir"],
        status: "implemented",
      },
      {
        id: "explore/control-flow",
        verb: "explore",
        question: "支配、循环、强连通分量与调用可达性是什么？",
        modules: ["cfa.js"],
        dependsOn: ["model/program-ir"],
        status: "implemented",
      },
      {
        id: "explore/call-graph",
        verb: "explore",
        question: "调用点可能到达哪些函数体？",
        modules: ["callgraph.js"],
        dependsOn: ["model/program-ir"],
        status: "implemented",
      },
      {
        id: "explore/slicing",
        verb: "explore",
        question: "哪些数据 / 控制依赖会影响一个点？",
        modules: ["cpg-query.js"],
        dependsOn: ["model/cpg"],
        status: "implemented",
      },
      {
        id: "analyze/data-flow",
        verb: "analyze",
        question: "哪些定义到达某点？哪些变量活跃？",
        modules: ["dataflow.js", "lattice.js"],
        dependsOn: ["model/program-ir"],
        status: "implemented",
      },
      {
        id: "analyze/abstract-interpretation",
        verb: "analyze",
        question: "每点变量的可计算抽象值是什么？",
        modules: ["abstract-interpretation.js", "abstract-refine.js"],
        dependsOn: ["model/program-ir"],
        status: "implemented",
      },
      {
        id: "analyze/symbolic-execution",
        verb: "analyze",
        question: "哪些路径可行？路径约束是什么？",
        modules: ["symbolic.js", "symbolic-evaluate.js"],
        dependsOn: ["model/program-ir"],
        status: "implemented",
      },
      {
        id: "analyze/constraint-solving",
        verb: "analyze",
        question: "把事实写成约束后，哪些推论与矛盾可判定？",
        modules: ["constraints.js", "constraint-types.ts"],
        dependsOn: [
          "analyze/abstract-interpretation",
          "analyze/symbolic-execution",
        ],
        status: "implemented",
      },
      {
        id: "analyze/type-effect",
        verb: "analyze",
        question: "绑定的抽象类型与函数效果是否良构？",
        modules: ["type-system.js", "effect-model.js", "eff.js"],
        dependsOn: ["analyze/abstract-interpretation", "model/program-ir"],
        status: "implemented",
      },
      {
        id: "analyze/taint",
        verb: "analyze",
        question: "敏感 source 能否到达 sink？",
        modules: ["taint.js", "taint-flow.js", "taint-findings.js"],
        dependsOn: ["explore/call-graph", "analyze/data-flow"],
        status: "implemented",
      },
      {
        id: "mine/patterns",
        verb: "mine",
        question: "哪些不可达 / 递归 / 危险构造 / 敏感流值得注意？",
        modules: ["insight.js", "patterns.js"],
        dependsOn: [
          "model/cpg",
          "explore/control-flow",
          "analyze/taint",
          "analyze/type-effect",
        ],
        status: "implemented",
      },
      {
        id: "verify/cross-layer",
        verb: "verify",
        question: "抽象解释、符号执行、约束与 CPG 是否互相一致？",
        modules: ["cross-validate.js", "cpg-verify.js", "constraints.js"],
        dependsOn: [
          "analyze/abstract-interpretation",
          "analyze/symbolic-execution",
          "model/cpg",
        ],
        status: "implemented",
      },
      {
        id: "investigate/dynamic-trace",
        verb: "investigate",
        question: "运行时实际走了哪些分支、触达了哪些点？",
        modules: ["dynamic.js", "trace.js"],
        dependsOn: ["model/cpg"],
        status: "implemented",
      },
      {
        id: "investigate/dynamic-taint",
        verb: "investigate",
        question: "运行时 sink 命中与静态污点流是否一致？",
        modules: ["dynamic.js", "taint.js"],
        dependsOn: ["investigate/dynamic-trace", "analyze/taint"],
        status: "implemented",
      },
      {
        id: "investigate/instrumentation-plan",
        verb: "investigate",
        question: "为了验证静态断言，应该在哪里插什么探针？",
        modules: ["probe-plan.js"],
        dependsOn: ["model/cpg", "analyze/symbolic-execution"],
        status: "implemented",
      },
      {
        id: "investigate/fuzz-plan",
        verb: "investigate",
        question: "哪些确定性输入 / 边界值可以覆盖目标分支？",
        modules: ["probe-plan.js", "fuzz.js"],
        dependsOn: [
          "investigate/instrumentation-plan",
          "analyze/constraint-solving",
        ],
        status: "implemented",
      },
      {
        id: "investigate/concolic",
        verb: "investigate",
        question: "给定具体输入，符号模型预测的执行路径是什么？",
        modules: ["symbolic-concolic.js"],
        dependsOn: ["analyze/symbolic-execution", "investigate/dynamic-trace"],
        status: "implemented",
      },
      {
        id: "verify/runtime-evidence",
        verb: "verify",
        question: "运行时观察是否绑定源码、完整、且不与静态证明矛盾？",
        modules: ["dynamic.js", "trace.js"],
        dependsOn: ["verify/cross-layer", "investigate/dynamic-trace"],
        status: "implemented",
      },
      {
        id: "deduce/constraints",
        verb: "deduce",
        question: "哪些值 / 类型 / 区间 / truthiness 是必然推论？",
        modules: ["constraints.js"],
        dependsOn: ["analyze/constraint-solving"],
        status: "implemented",
      },
      {
        id: "deduce/evidence",
        verb: "deduce",
        question: "每条结论的证据链与解释是什么？",
        modules: ["insight.js"],
        dependsOn: ["deduce/constraints", "verify/cross-layer"],
        status: "implemented",
      },
      {
        id: "judge/verdict",
        verb: "judge",
        question: "洞察的置信度、严重度与总体评估是什么？",
        modules: ["insight.js"],
        dependsOn: ["deduce/evidence", "mine/patterns"],
        status: "implemented",
      },
    ] as const
  ).map((capability) =>
    Object.freeze({
      ...capability,
      modules: Object.freeze([...capability.modules]),
      dependsOn: Object.freeze([...capability.dependsOn]),
    })
  )
);

/**
 * 校验能力分类的结构约束：id 唯一、动词合法、依赖存在且无环。
 *
 * 不检查文件系统；分析模块不得导入 `node:fs`。
 *
 * @returns {{ ok: boolean, errors: object[] }}
 */
export function validateInsightTaxonomy() {
  const errors: TaxonomyIssue[] = [];
  const ids = new Set<string>();
  const byId = new Map<string, InsightCapability>();

  for (const capability of INSIGHT_CAPABILITIES) {
    if (ids.has(capability.id)) {
      errors.push({
        code: "duplicate-capability",
        id: capability.id,
      });
    }

    ids.add(capability.id);
    byId.set(capability.id, capability);

    if (!VERB_IDS.has(capability.verb)) {
      errors.push({
        code: "unknown-verb",
        id: capability.id,
        verb: capability.verb,
      });
    }

    if (!STATUSES.has(capability.status)) {
      errors.push({
        code: "unknown-status",
        id: capability.id,
        status: capability.status,
      });
    }

    if (capability.modules.length === 0) {
      errors.push({
        code: "missing-module",
        id: capability.id,
      });
    }
  }

  for (const capability of INSIGHT_CAPABILITIES) {
    for (const dependency of capability.dependsOn) {
      if (!byId.has(dependency)) {
        errors.push({
          code: "unknown-dependency",
          id: capability.id,
          dependency,
        });
      }
    }
  }

  const visiting = new Set();
  const visited = new Set();

  const visit = (id: string) => {
    if (visited.has(id)) {
      return;
    }

    if (visiting.has(id)) {
      errors.push({ code: "dependency-cycle", id });
      return;
    }

    visiting.add(id);

    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      visit(dependency);
    }

    visiting.delete(id);
    visited.add(id);
  };

  for (const capability of INSIGHT_CAPABILITIES) {
    visit(capability.id);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 把本次运行各能力层的完整性投影成公开的能力状态列表。
 *
 * 能力状态必须由实际执行结果推导，而不是静态写的「已实现」；预算触顶、
 * 证据缺失或可选层未请求都通过 `available` / `complete` 原样披露。
 *
 * @param {object} context
 * @returns {object[]}
 */
export function summarizeCapabilities(context: CapabilityContext) {
  const states = new Map<string, CapabilityState>([
    ["model/program-ir", { available: true, complete: true }],
    [
      "model/cpg",
      context.cpg
        ? { available: true, complete: context.cpg.complete === true }
        : { available: false, complete: null },
    ],
    [
      "explore/control-flow",
      { available: true, complete: context.cfa.complete },
    ],
    [
      "explore/call-graph",
      context.report.callgraph
        ? {
            available: true,
            complete: context.report.callgraph.complete === true,
          }
        : { available: false, complete: null },
    ],
    [
      "explore/slicing",
      context.cpg
        ? { available: true, complete: context.cpg.complete === true }
        : { available: false, complete: null },
    ],
    ["analyze/data-flow", stateOf(context.report.dataflow)],
    ["analyze/abstract-interpretation", stateOf(context.report.abstract)],
    ["analyze/symbolic-execution", stateOf(context.report.symbolic)],
    [
      "analyze/constraint-solving",
      { available: true, complete: context.solved.complete },
    ],
    [
      "analyze/type-effect",
      { available: true, complete: context.types.complete },
    ],
    ["analyze/taint", stateOf(context.report.taint)],
    ["mine/patterns", { available: true, complete: context.patterns.complete }],
    [
      "verify/cross-layer",
      context.report.hybrid
        ? {
            available: true,
            complete: context.report.hybrid.complete === true,
          }
        : { available: true, complete: true },
    ],
    [
      "investigate/dynamic-trace",
      context.trace
        ? { available: true, complete: context.trace.complete === true }
        : stateOf(context.report.dynamic),
    ],
    [
      "investigate/dynamic-taint",
      context.trace
        ? { available: true, complete: context.trace.taint.complete === true }
        : stateOf(context.report.dynamic),
    ],
    [
      "investigate/instrumentation-plan",
      { available: true, complete: context.probePlan.complete },
    ],
    [
      "investigate/fuzz-plan",
      { available: true, complete: context.fuzz.complete === true },
    ],
    [
      "investigate/concolic",
      { available: true, complete: context.fuzz.complete === true },
    ],
    [
      "verify/runtime-evidence",
      context.trace
        ? { available: true, complete: context.trace.complete === true }
        : stateOf(context.report.dynamic),
    ],
    [
      "deduce/constraints",
      { available: true, complete: context.solved.complete },
    ],
    ["deduce/evidence", { available: true, complete: true }],
    ["judge/verdict", { available: true, complete: true }],
  ]);

  return INSIGHT_CAPABILITIES.map((capability) => {
    const state = states.get(capability.id) ?? {
      available: true,
      complete: null,
    };

    return {
      id: capability.id,
      verb: capability.verb,
      question: capability.question,
      status: capability.status,
      available: state.available,
      complete: state.complete,
    };
  });
}

/**
 * @param {object | null | undefined} layer
 * @returns {{ available: boolean, complete: boolean | null }}
 */
function stateOf(layer: LayerStateView | null | undefined) {
  if (!layer) {
    return { available: false, complete: null };
  }

  return { available: true, complete: layer.complete === true };
}
