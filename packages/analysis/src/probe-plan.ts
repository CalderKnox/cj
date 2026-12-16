/**
 * 探针 / 模糊测试 / concolic 计划：把“静态分析还不确定的部分”转成可交给
 * 动态执行器消费的**纯数据计划**。
 *
 * 本模块不执行输入、不创建 VM、不插桩任何代码。它只回答：
 * - 哪些分支 / 调用 / sink / 定义值得在运行时观察（probes）；
 * - 由符号路径中的 `eq(symbol, constant)` 能构造哪些具体输入（seeds）；
 * - 这些输入在符号模型下预测会走哪条路径（concolic 预言）；
 * - 确定性边界语料如何覆盖目标（fuzz plan）。
 *
 * 动态执行器（引擎 / 测试 / 审计管线）负责真正运行并回传观察，再由
 * `dynamic.js` 与静态证明交叉验证。计划与执行分离，保证报告仍然只读、
 * 确定、可哈希。
 */

import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { CallGraph } from "./callgraph.js";
import type { buildProgramCFG, FunctionCFG } from "./cfg.js";
import { compareText, orderedCfgs } from "./cpg-graph.js";
import type { buildProgramIR } from "./ir.js";
import { executeConcolically } from "./symbolic-concolic.js";
import type { PathConstraint } from "./symbolic-feasibility.js";
import { constantOf } from "./symbolic-shared.js";
import type { SymbolicConstant } from "./symbolic-shared.js";

const DEFAULT_MAX_PROBES = 500;
const DEFAULT_MAX_SEEDS = 32;

const BOUNDARY_CORPUS: readonly DynamicValue[] = Object.freeze([
  null,
  false,
  true,
  0,
  1,
  -1,
  "",
  "a",
  0.5,
]);

type ProbeKind = "branch" | "call" | "sink" | "definition";
type ProbePriority = "high" | "medium";
type ProbeExpectation = "true" | "false" | "reachable" | "read" | null;
type BranchDirection = "true" | "false";
type AbstractFeasibility = BranchDirection | "both" | "infeasible" | boolean;
type ProgramCFGResult = ReturnType<typeof buildProgramCFG>;
type ProgramIR = ReturnType<typeof buildProgramIR>;
type SeedGlobals = Readonly<{ [key: string]: DynamicValue }>;

interface ProbeLocation {
  readonly start?: {
    readonly line?: number | null;
    readonly column?: number | null;
  } | null;
  readonly end?: {
    readonly line?: number | null;
    readonly column?: number | null;
  } | null;
  readonly filename?: string | null;
  readonly identifierName?: string | null;
}

/** 单条纯数据探针。 */
export interface Probe {
  readonly id: string;
  readonly kind: ProbeKind;
  readonly cfgId: number | null;
  readonly nodeId: number;
  readonly functionName: string | null;
  readonly loc: ProbeLocation | null;
  readonly question: string;
  readonly expectation: ProbeExpectation;
  readonly observation: string;
  readonly priority: ProbePriority;
  readonly evidence: string[];
}

interface SymbolicPrunedBranch {
  readonly nodeId: number;
  readonly taken: string;
  readonly reason?: string;
}

interface SymbolicPath {
  readonly id: string;
  readonly feasibility: string;
  readonly constraints?: readonly PathConstraint[];
}

/** probe plan 消费的符号执行投影。 */
export interface SymbolicProbeResult {
  readonly prunedBranches?: readonly SymbolicPrunedBranch[];
  readonly paths?: readonly SymbolicPath[];
  readonly complete?: boolean;
  readonly truncated?: boolean;
  readonly limitations?: readonly string[];
}

/** probe plan 消费的抽象解释投影。 */
export interface AbstractProbeResult {
  readonly branchFeasibility?: ReadonlyMap<number, AbstractFeasibility>;
}

/** reporting finding 中可转成运行时探针的字段。 */
export interface ProbeFinding {
  readonly code: string;
  readonly cfgId?: number | null;
  readonly nodeId?: number | null;
  readonly functionName?: string | null;
  readonly loc?: ProbeLocation | null;
  readonly sink?: {
    readonly name?: string | null;
    readonly nodeId?: number | null;
    readonly loc?: ProbeLocation | null;
  } | null;
}

/** 计划生成预算。 */
export interface ProbeBudgets {
  readonly maxPaths?: number;
  readonly maxSteps?: number;
  readonly maxLoopIterations?: number;
}

/** 探针计划输入。 */
export interface ProbePlanContext {
  readonly programCFG?: ProgramCFGResult | null;
  readonly ir?: ProgramIR | null;
  readonly abstractResults?: ReadonlyMap<number, AbstractProbeResult> | null;
  readonly symbolicResults?: ReadonlyMap<number, SymbolicProbeResult> | null;
  readonly callgraph?: CallGraph | null;
  readonly findings?: readonly ProbeFinding[];
  readonly budgets?: ProbeBudgets;
  readonly maxProbes?: number;
  readonly maxSeeds?: number;
}

interface SeedFact {
  readonly key: string;
  readonly index?: number;
  readonly value: DynamicValue;
}

interface SeedCandidate {
  readonly cfgId: number;
  readonly functionName: string | null;
  readonly pathId: string;
  readonly args: DynamicValue[];
  readonly globals: SeedGlobals;
  readonly partial: boolean;
  readonly facts: SeedFact[];
}

interface ConcolicPrediction {
  readonly available: boolean;
  readonly feasiblePaths: number;
  readonly branches:
    | readonly {
        readonly nodeId: number;
        readonly taken: BranchDirection;
      }[]
    | null;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: string[];
}

/** 具体输入种子及其 concolic 预言。 */
export interface ProbeSeed extends SeedCandidate {
  readonly prediction: ConcolicPrediction;
}

/** 确定性 fuzz 语料计划。 */
export interface ProbeFuzzPlan {
  readonly strategy: "deterministic-boundary-corpus";
  readonly corpus: readonly {
    readonly id: string;
    readonly value: DynamicValue;
  }[];
  readonly targets: string[];
  readonly oracle: string[];
  readonly cases: number;
  readonly truncated: boolean;
  readonly complete: boolean;
}

/** 探针计划的稳定统计。 */
export interface ProbePlanStats {
  readonly probes: number;
  readonly branches: number;
  readonly calls: number;
  readonly sinks: number;
  readonly definitions: number;
  readonly seeds: number;
  readonly cases: number;
}

/** 探针 / 种子 / fuzz 的完整确定性计划。 */
export interface ProbePlan {
  readonly schemaVersion: 1;
  readonly engine: "cj-probe-plan";
  readonly probes: Probe[];
  readonly seeds: ProbeSeed[];
  readonly fuzz: ProbeFuzzPlan;
  readonly stats: ProbePlanStats;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: string[];
}

type AddProbe = (probe: Probe) => boolean;
type ParameterIndex = Readonly<{
  byKey: Map<string, number>;
  byName: Map<string, number>;
}>;

/**
 * 根据静态分析结果生成探针、种子、concolic 预言与模糊测试计划。
 *
 * 所有集合按稳定键排序；风险预算耗尽时保留已生成证据并令 `complete=false`。
 */
export function createProbePlan(context: ProbePlanContext = {}) {
  const maxProbes = positiveInteger(context.maxProbes, DEFAULT_MAX_PROBES);
  const maxSeeds = positiveInteger(context.maxSeeds, DEFAULT_MAX_SEEDS);
  const probes: Probe[] = [];
  const seeds: ProbeSeed[] = [];
  const limitations = new Set<string>();
  let truncated = false;

  const addProbe: AddProbe = (probe) => {
    if (probes.length >= maxProbes) {
      truncated = true;
      limitations.add("probe-budget");
      return false;
    }

    probes.push(probe);

    return true;
  };

  // SAFETY: orderedCfgs() only returns the program/functions supplied by
  // buildProgramCFG(), whose elements implement FunctionCFG.
  const cfgs = orderedCfgs(context.programCFG) as FunctionCFG[];
  const symbolicResults = asMap(context.symbolicResults);

  for (const cfg of cfgs) {
    const symbolic = symbolicResults.get(cfg.id) ?? null;
    const abstract = context.abstractResults?.get(cfg.id) ?? null;

    if (symbolic) {
      noteSymbolicLimitations(symbolic, limitations);
    } else {
      limitations.add("probe-symbolic-missing");
    }

    if (!addBranchProbes(cfg, abstract, symbolic, addProbe)) {
      break;
    }
  }

  addCallProbes(context.callgraph ?? null, addProbe);
  addFindingProbes(context.findings ?? [], addProbe);

  for (const cfg of cfgs) {
    const symbolic = symbolicResults.get(cfg.id) ?? null;

    if (!collectSeeds(cfg, symbolic, context.ir ?? null, seeds, maxSeeds)) {
      truncated = true;
      limitations.add("probe-seed-budget");
      break;
    }
  }

  for (const seed of seeds) {
    notePredictionLimitations(seed.prediction, limitations);
  }

  probes.sort(compareProbes);
  seeds.sort(compareSeeds);

  const fuzz = createFuzzPlan(probes, seeds, truncated);
  const result: ProbePlan = {
    schemaVersion: 1,
    engine: "cj-probe-plan",
    probes,
    seeds,
    fuzz,
    stats: {
      probes: probes.length,
      branches: probes.filter((entry) => entry.kind === "branch").length,
      calls: probes.filter((entry) => entry.kind === "call").length,
      sinks: probes.filter((entry) => entry.kind === "sink").length,
      definitions: probes.filter((entry) => entry.kind === "definition").length,
      seeds: seeds.length,
      cases: fuzz.cases,
    },
    complete: !truncated && limitations.size === 0,
    truncated,
    limitations: [...limitations].sort(compareText),
  };

  return result;
}

function addBranchProbes(
  cfg: FunctionCFG,
  abstract: AbstractProbeResult | null,
  symbolic: SymbolicProbeResult | null,
  addProbe: AddProbe
) {
  const feasibility = abstract?.branchFeasibility ?? null;
  const pruned = prunedDirections(symbolic);

  for (const node of cfg.nodes) {
    if (node.kind !== "test") {
      continue;
    }

    const expectation =
      oneWayExpectation(feasibility?.get(node.id) ?? null) ??
      expectationFromPruned(pruned.get(node.id) ?? null);

    if (
      !addProbe({
        id: `probe/branch/${cfg.id}/${node.id}`,
        kind: "branch",
        cfgId: cfg.id,
        nodeId: node.id,
        functionName: cfg.name ?? null,
        loc: node.loc ?? null,
        question: "which direction does this test take at runtime?",
        expectation,
        observation: "taken",
        priority: expectation == null ? "high" : "medium",
        evidence: expectation == null ? [] : ["static-feasibility"],
      })
    ) {
      return false;
    }
  }

  return true;
}

function prunedDirections(symbolic: SymbolicProbeResult | null) {
  const result = new Map<number, Set<BranchDirection>>();

  for (const entry of symbolic?.prunedBranches ?? []) {
    if (entry.taken !== "true" && entry.taken !== "false") {
      continue;
    }

    // 与 dynamic 层一致：路径局部的 infeasible-constraint 剪枝不能当作
    // 全局预期方向。
    if (entry.reason !== "constant-test") {
      continue;
    }

    let directions = result.get(entry.nodeId);

    if (!directions) {
      directions = new Set<BranchDirection>();
      result.set(entry.nodeId, directions);
    }

    directions.add(entry.taken);
  }

  return result;
}

/**
 * 符号执行证明“不可行”的方向取反，才是运行时预期方向。
 */
function expectationFromPruned(
  directions: ReadonlySet<BranchDirection> | null
) {
  if (!directions) {
    return null;
  }

  if (directions.has("true") && !directions.has("false")) {
    return "false";
  }

  if (directions.has("false") && !directions.has("true")) {
    return "true";
  }

  return null;
}

function oneWayExpectation(value: AbstractFeasibility | null | undefined) {
  if (value === true || value === "true") {
    return "true";
  }

  if (value === false || value === "false") {
    return "false";
  }

  return null;
}

function addCallProbes(callgraph: CallGraph | null, addProbe: AddProbe) {
  for (const call of callgraph?.unresolvedCalls ?? []) {
    if (
      !addProbe({
        id: `probe/call/${call.caller ?? "unknown"}/${call.nodeId}`,
        kind: "call",
        cfgId: null,
        nodeId: call.nodeId,
        functionName: null,
        // SAFETY: CallGraph.loc is projected from Babel SourceLocation.
        loc: call.loc as ProbeLocation | null,
        question: `which function does ${call.name ?? "this call"} reach?`,
        expectation: null,
        observation: "callee",
        priority: call.resolution === "dynamic" ? "high" : "medium",
        evidence: [call.reason ?? call.resolution],
      })
    ) {
      return;
    }
  }
}

function addFindingProbes(
  findings: readonly ProbeFinding[],
  addProbe: AddProbe
) {
  const seen = new Set<string>();

  for (const finding of findings) {
    const kind = probeKindOf(finding);
    const cfgId = Number.isInteger(finding.cfgId)
      ? (finding.cfgId ?? null)
      : null;
    const nodeId = Number.isInteger(finding.nodeId)
      ? (finding.nodeId ?? null)
      : Number.isInteger(finding.sink?.nodeId)
        ? (finding.sink?.nodeId ?? null)
        : null;

    if (!kind || nodeId == null) {
      continue;
    }

    const key = `${kind}|${cfgId}|${nodeId}|${finding.code}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);

    if (
      !addProbe({
        id: `probe/${kind}/${cfgId ?? "program"}/${nodeId}/${finding.code}`,
        kind,
        cfgId,
        nodeId,
        functionName: finding.functionName ?? null,
        loc: finding.loc ?? finding.sink?.loc ?? null,
        question:
          kind === "sink"
            ? `does tainted data reach sink ${finding.sink?.name ?? "?"}?`
            : "is this definition read at runtime?",
        expectation: kind === "sink" ? "reachable" : "read",
        observation: kind === "sink" ? "sink-hit" : "definition-use",
        priority: "high",
        evidence: [finding.code],
      })
    ) {
      return;
    }
  }
}

function probeKindOf(finding: ProbeFinding) {
  if (finding.code === "tainted-flow") {
    return "sink";
  }

  if (finding.code === "possibly-dead-definition") {
    return "definition";
  }

  return null;
}

/**
 * 从可行 / 未知路径的等式约束中提取具体输入种子。
 */
function collectSeeds(
  cfg: FunctionCFG,
  symbolic: SymbolicProbeResult | null,
  ir: ProgramIR | null,
  seeds: ProbeSeed[],
  maxSeeds: number
) {
  const parameters = parameterIndex(cfg, ir);
  const seen = new Set<string>();

  for (const path of symbolic?.paths ?? []) {
    if (path.feasibility === "infeasible") {
      continue;
    }

    const candidate = seedCandidate(cfg, path, parameters);

    if (!candidate) {
      continue;
    }

    const key = `${candidate.cfgId}|${JSON.stringify(candidate.args)}|${JSON.stringify(candidate.globals)}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);

    if (seeds.length >= maxSeeds) {
      return false;
    }

    const prediction = predictPath(cfg, candidate);
    const partial =
      candidate.partial ||
      prediction.available === false ||
      prediction.complete === false ||
      prediction.truncated === true;

    seeds.push({
      ...candidate,
      partial,
      prediction,
    });
  }

  return true;
}

function seedCandidate(
  cfg: FunctionCFG,
  path: SymbolicPath,
  parameters: ParameterIndex
) {
  const facts: SeedFact[] = [];
  const globals: { [key: string]: DynamicValue } = {};
  let maxIndex = -1;
  let partial = false;

  for (const constraint of path.constraints ?? []) {
    if (constraint.kind !== "eq" || constraint.left.kind !== "symbol") {
      continue;
    }

    const constant = constantOf(constraint.right);

    if (!constant.ok) {
      continue;
    }

    const parsed = dynamicValueOf(constant.value);

    if (!parsed.ok) {
      continue;
    }

    const key = constraint.left.bindingKey;
    const name = constraint.left.name;

    if (key.startsWith("global:")) {
      globals[key.slice("global:".length)] = parsed.value;
      facts.push({ key, value: parsed.value });
      continue;
    }

    // 符号执行使用自己的路径局部 binding key（`x#b0`），与 references 的
    // `bN` 不同；参数 / 顶层名字按 name 回退匹配，避免把种子绑到错误索引。
    const index = parameters.byKey.get(key) ?? parameters.byName.get(name);

    if (index == null) {
      if (cfg.kind === "program") {
        globals[name] = parsed.value;
        facts.push({ key, value: parsed.value });
      }

      continue;
    }

    maxIndex = Math.max(maxIndex, index);
    facts.push({ key, index, value: parsed.value });
  }

  if (facts.length === 0) {
    return null;
  }

  const args: DynamicValue[] = Array.from({ length: maxIndex + 1 }, () => null);

  for (const fact of facts) {
    if (fact.index == null) {
      continue;
    }

    args[fact.index] = fact.value;
  }

  for (const value of args) {
    if (value === null) {
      partial = true;
    }
  }

  const result: SeedCandidate = {
    cfgId: cfg.id,
    functionName: cfg.name ?? null,
    pathId: path.id,
    args,
    globals,
    partial,
    facts: facts.sort((left, right) => compareText(left.key, right.key)),
  };

  return result;
}

function noteSymbolicLimitations(
  symbolic: SymbolicProbeResult,
  limitations: Set<string>
) {
  if (symbolic.complete === false) {
    limitations.add("probe-symbolic-incomplete");
  }

  if (symbolic.truncated === true) {
    limitations.add("probe-symbolic-truncated");
  }

  for (const limitation of symbolic.limitations ?? []) {
    if (typeof limitation === "string") {
      limitations.add(limitation);
    }
  }
}

function notePredictionLimitations(
  prediction: ProbeSeed["prediction"],
  limitations: Set<string>
) {
  if (prediction.available === false) {
    limitations.add("probe-prediction-unavailable");
  }

  if (prediction.complete === false) {
    limitations.add("probe-prediction-incomplete");
  }

  if (prediction.truncated === true) {
    limitations.add("probe-prediction-truncated");
  }

  for (const limitation of prediction.limitations) {
    if (typeof limitation === "string") {
      limitations.add(limitation);
    }
  }
}

function predictPath(cfg: FunctionCFG, seed: SeedCandidate) {
  const result = executeConcolically(cfg, {
    inputs: { args: seed.args, globals: seed.globals },
    budgets: { maxPaths: 8, maxSteps: 2_000, maxLoopIterations: 2 },
  });

  return {
    available: result.available,
    feasiblePaths: result.feasiblePaths,
    branches: result.branches,
    complete: result.complete,
    truncated: result.truncated,
    limitations: [...result.limitations],
  };
}

function parameterIndex(cfg: FunctionCFG, ir: ProgramIR | null) {
  const references = ir?.referencesById.get(cfg.id) ?? null;
  const byKey = new Map<string, number>();
  const byName = new Map<string, number>();
  let index = 0;

  for (const definition of references?.entryDefs ?? []) {
    if (definition.defKind !== "param") {
      continue;
    }

    if (
      typeof definition.bindingKey === "string" &&
      !byKey.has(definition.bindingKey)
    ) {
      byKey.set(definition.bindingKey, index);
    }

    if (typeof definition.name === "string" && !byName.has(definition.name)) {
      byName.set(definition.name, index);
    }

    index++;
  }

  const result: ParameterIndex = { byKey, byName };

  return result;
}

function createFuzzPlan(
  probes: readonly Probe[],
  seeds: readonly ProbeSeed[],
  truncated: boolean
) {
  const corpus = BOUNDARY_CORPUS.map((value, index) => ({
    id: `value/${index}`,
    value,
  }));
  const result: ProbeFuzzPlan = {
    strategy: "deterministic-boundary-corpus",
    corpus,
    targets: probes.map((probe) => probe.id),
    oracle: ["branch-expectation", "sink-reachability", "concolic-prediction"],
    cases: seeds.length + corpus.length,
    truncated,
    complete: !truncated,
  };

  return result;
}

function asMap<Entry>(value: ReadonlyMap<number, Entry> | null | undefined) {
  return value instanceof Map ? value : new Map<number, Entry>();
}

function compareProbes(left: Probe, right: Probe) {
  return (
    compareText(left.kind, right.kind) ||
    compareText(String(left.cfgId), String(right.cfgId)) ||
    left.nodeId - right.nodeId ||
    compareText(left.id, right.id)
  );
}

function compareSeeds(left: ProbeSeed, right: ProbeSeed) {
  return (
    left.cfgId - right.cfgId ||
    compareText(left.pathId, right.pathId) ||
    compareText(JSON.stringify(left.args), JSON.stringify(right.args))
  );
}

function dynamicValueOf(value: SymbolicConstant["value"]) {
  return { ok: true as const, value };
}
