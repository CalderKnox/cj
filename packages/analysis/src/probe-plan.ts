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

import * as t from "@babel/types";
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
  readonly complete?: boolean;
  readonly limitations?: readonly { readonly code?: string }[];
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
  const abstractResults = asMap(context.abstractResults);
  const abstractProvided =
    context.abstractResults !== undefined && context.abstractResults !== null;

  if (abstractProvided && !(context.abstractResults instanceof Map)) {
    limitations.add("probe-abstract-malformed");
  }

  if (cfgs.length === 0) {
    limitations.add("probe-program-missing");
  }

  for (const cfg of cfgs) {
    const symbolic = symbolicResults.get(cfg.id) ?? null;
    const abstract = abstractResults.get(cfg.id) ?? null;

    if (symbolic) {
      noteSymbolicLimitations(symbolic, limitations);
    } else {
      limitations.add("probe-symbolic-missing");
    }

    if (abstract) {
      noteAbstractLimitations(abstract, limitations);
    } else if (abstractProvided && context.abstractResults instanceof Map) {
      limitations.add("probe-abstract-missing");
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
  const feasibility =
    abstract?.branchFeasibility instanceof Map
      ? abstract.branchFeasibility
      : null;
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

  for (const entry of asList(symbolic?.prunedBranches)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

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
  for (const call of asList(callgraph?.unresolvedCalls)) {
    if (!call || typeof call !== "object") {
      continue;
    }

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

  for (const finding of asList(findings)) {
    if (!finding || typeof finding !== "object") {
      continue;
    }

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

    const key = JSON.stringify([kind, cfgId, nodeId, finding.code]);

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

  for (const path of asList(symbolic?.paths)) {
    if (!path || typeof path !== "object") {
      continue;
    }

    if (path.feasibility === "infeasible") {
      continue;
    }

    const candidate = seedCandidate(cfg, path, parameters);

    if (!candidate) {
      continue;
    }

    const key = JSON.stringify([
      candidate.cfgId,
      seedValueKey(candidate.args),
      seedValueKey(candidate.globals),
    ]);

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

  for (const constraint of asList(path.constraints)) {
    if (
      !constraint ||
      typeof constraint !== "object" ||
      constraint.kind !== "eq" ||
      !constraint.left ||
      typeof constraint.left !== "object" ||
      constraint.left.kind !== "symbol"
    ) {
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

    if (typeof key !== "string" || typeof name !== "string") {
      continue;
    }

    if (key.startsWith("global:")) {
      defineSeedValue(globals, key.slice("global:".length), parsed.value);
      facts.push({ key, value: parsed.value });
      continue;
    }

    // 符号执行使用自己的路径局部 binding key（`x#b0`），与 references 的
    // `bN` 不同；参数 / 顶层名字按 name 回退匹配，避免把种子绑到错误索引。
    const index = parameters.byKey.get(key) ?? parameters.byName.get(name);

    if (index == null) {
      if (cfg.kind === "program") {
        defineSeedValue(globals, name, parsed.value);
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
  let malformed =
    !symbolic ||
    typeof symbolic !== "object" ||
    Array.isArray(symbolic) ||
    typeof symbolic.complete !== "boolean" ||
    (symbolic.truncated !== undefined &&
      typeof symbolic.truncated !== "boolean") ||
    (symbolic.limitations !== undefined &&
      !Array.isArray(symbolic.limitations)) ||
    (symbolic.prunedBranches !== undefined &&
      (!Array.isArray(symbolic.prunedBranches) ||
        symbolic.prunedBranches.some((entry) => !validPrunedEntry(entry)))) ||
    (symbolic.paths !== undefined &&
      (!Array.isArray(symbolic.paths) ||
        symbolic.paths.some((entry) => !validSymbolicPath(entry))));

  if (Array.isArray(symbolic?.limitations)) {
    for (const limitation of symbolic.limitations) {
      if (typeof limitation === "string") {
        limitations.add(limitation);
      } else {
        malformed = true;
      }
    }
  }

  if (malformed) {
    limitations.add("probe-symbolic-malformed");
  }

  if (symbolic?.complete !== true) {
    limitations.add("probe-symbolic-incomplete");
  }

  if (symbolic?.truncated === true) {
    limitations.add("probe-symbolic-truncated");
  }
}

function validPrunedEntry(entry: SymbolicPrunedBranch) {
  return Boolean(
    entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    Number.isInteger(entry.nodeId) &&
    (entry.taken === "true" || entry.taken === "false") &&
    (entry.reason === undefined ||
      entry.reason === "constant-test" ||
      entry.reason === "infeasible-constraint")
  );
}

function validSymbolicConstraint(constraint: PathConstraint) {
  return Boolean(
    constraint &&
    typeof constraint === "object" &&
    !Array.isArray(constraint) &&
    typeof constraint.kind === "string" &&
    constraint.left &&
    typeof constraint.left === "object" &&
    !Array.isArray(constraint.left)
  );
}

function validSymbolicPath(entry: SymbolicPath) {
  return Boolean(
    entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    typeof entry.id === "string" &&
    (entry.feasibility === "feasible" ||
      entry.feasibility === "infeasible" ||
      entry.feasibility === "unknown") &&
    (entry.constraints === undefined ||
      (Array.isArray(entry.constraints) &&
        entry.constraints.every((constraint) =>
          validSymbolicConstraint(constraint)
        )))
  );
}

function noteAbstractLimitations(
  abstract: AbstractProbeResult,
  limitations: Set<string>
) {
  let malformed =
    !abstract ||
    typeof abstract !== "object" ||
    Array.isArray(abstract) ||
    typeof abstract.complete !== "boolean";

  if (abstract && abstract.branchFeasibility instanceof Map) {
    for (const [nodeId, verdict] of abstract.branchFeasibility) {
      if (
        !Number.isInteger(nodeId) ||
        !(
          verdict === true ||
          verdict === false ||
          verdict === "true" ||
          verdict === "false" ||
          verdict === "both" ||
          verdict === "infeasible"
        )
      ) {
        malformed = true;
      }
    }
  } else {
    malformed = true;
  }

  const rawAbstractLimitations = abstract.limitations;

  if (rawAbstractLimitations !== undefined) {
    if (Array.isArray(rawAbstractLimitations)) {
      for (const limitation of rawAbstractLimitations) {
        if (
          limitation &&
          typeof limitation === "object" &&
          typeof limitation.code === "string"
        ) {
          limitations.add(limitation.code);
        } else {
          malformed = true;
        }
      }
    } else {
      malformed = true;
    }
  }

  if (malformed) {
    limitations.add("probe-abstract-malformed");
  }

  if (abstract?.complete !== true) {
    limitations.add("probe-abstract-incomplete");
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

  for (const limitation of asList(prediction.limitations)) {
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
  const references =
    ir?.referencesById instanceof Map
      ? (ir.referencesById.get(cfg.id) ?? null)
      : null;
  const byKey = new Map<string, number>();
  const byName = new Map<string, number>();
  const slots = parameterSlots(cfg);

  for (const definition of asList(references?.entryDefs)) {
    if (!definition || typeof definition !== "object") {
      continue;
    }

    if (definition.defKind !== "param") {
      continue;
    }

    // 解构参数里的标识符共享同一个运行时实参，不能各自占一个位置槽位。
    const slot = slots.get(definition.node);

    if (slot == null) {
      continue;
    }

    if (
      typeof definition.bindingKey === "string" &&
      !byKey.has(definition.bindingKey)
    ) {
      byKey.set(definition.bindingKey, slot);
    }

    if (typeof definition.name === "string" && !byName.has(definition.name)) {
      byName.set(definition.name, slot);
    }
  }

  const result: ParameterIndex = { byKey, byName };

  return result;
}

function parameterSlots(cfg: FunctionCFG) {
  const slots = new Map<t.Node, number>();

  if (!t.isFunction(cfg.node)) {
    return slots;
  }

  cfg.node.params.forEach((param, index) => {
    const identifier = directParameterIdentifier(param);

    if (identifier) {
      slots.set(identifier, index);
    }
  });

  return slots;
}

function directParameterIdentifier(param: t.Node | null | undefined) {
  if (t.isIdentifier(param)) {
    return param;
  }

  if (t.isAssignmentPattern(param) && t.isIdentifier(param.left)) {
    return param.left;
  }

  return null;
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
    compareConfigId(left.cfgId, right.cfgId) ||
    left.nodeId - right.nodeId ||
    compareText(left.id, right.id)
  );
}

function compareConfigId(left: number | null, right: number | null) {
  if (left === right) {
    return 0;
  }

  if (left == null) {
    return 1;
  }

  if (right == null) {
    return -1;
  }

  return left - right;
}

function compareSeeds(left: ProbeSeed, right: ProbeSeed) {
  return (
    left.cfgId - right.cfgId ||
    compareText(left.pathId, right.pathId) ||
    compareText(seedValueKey(left.args), seedValueKey(right.args)) ||
    compareText(seedValueKey(left.globals), seedValueKey(right.globals)) ||
    compareText(left.functionName ?? "", right.functionName ?? "")
  );
}

function dynamicValueOf(value: SymbolicConstant["value"]) {
  return { ok: true as const, value };
}

function asList<Entry>(value: readonly Entry[] | null | undefined) {
  return Array.isArray(value) ? value : [];
}

function defineSeedValue(
  record: { [key: string]: DynamicValue },
  key: string,
  value: DynamicValue
) {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- seed values are arbitrary runtime values
type SeedValueKey = (value: unknown, seen?: Set<object>) => string;

const seedValueKey: SeedValueKey = (value, seen = new Set<object>()) => {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  switch (typeof value) {
    case "string": {
      return `string:${JSON.stringify(value)}`;
    }
    case "number": {
      return `number:${Number.isNaN(value) ? "NaN" : Object.is(value, -0) ? "-0" : String(value)}`;
    }
    case "bigint": {
      return `bigint:${String(value)}`;
    }
    case "boolean": {
      return `boolean:${String(value)}`;
    }
    case "symbol": {
      return `symbol:${String(value)}`;
    }
    case "function": {
      return `function:${String(value)}`;
    }
    default:
  }

  if (seen.has(value)) {
    return "cycle";
  }

  seen.add(value);
  let encoded: string;

  if (Array.isArray(value)) {
    encoded = `[${value.map((entry) => seedValueKey(entry, seen)).join(",")}]`;
  } else {
    const keys = Object.keys(value).sort(compareText);
    encoded = `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${seedValueKey(Reflect.get(value, key), seen)}`
      )
      .join(",")}}`;
  }

  seen.delete(value);

  return encoded;
};
