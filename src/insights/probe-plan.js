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

import { compareText, orderedCfgs } from "./cpg-graph.js";
import { executeConcolically } from "./symbolic-concolic.js";
import { constantOf } from "./symbolic-shared.js";

const DEFAULT_MAX_PROBES = 500;
const DEFAULT_MAX_SEEDS = 32;

const BOUNDARY_CORPUS = Object.freeze([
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

/**
 * 根据静态分析结果生成探针、种子、concolic 预言与模糊测试计划。
 *
 * @param {{
 *   programCFG?: object,
 *   ir?: object | null,
 *   abstractResults?: Map<number, object>,
 *   symbolicResults?: Map<number, object>,
 *   callgraph?: object | null,
 *   findings?: object[],
 *   budgets?: object,
 *   maxProbes?: number,
 *   maxSeeds?: number,
 * }} [context]
 * @returns {object}
 */
export function createProbePlan(context = {}) {
  const maxProbes = positiveInteger(context.maxProbes, DEFAULT_MAX_PROBES);
  const maxSeeds = positiveInteger(context.maxSeeds, DEFAULT_MAX_SEEDS);
  const probes = [];
  const seeds = [];
  const limitations = new Set();
  let truncated = false;

  const addProbe = (probe) => {
    if (probes.length >= maxProbes) {
      truncated = true;
      limitations.add("probe-budget");
      return false;
    }

    probes.push(probe);

    return true;
  };

  const cfgs = orderedCfgs(context.programCFG);
  const symbolicResults = asMap(context.symbolicResults);

  if (cfgs.length > 0 && symbolicResults.size === 0) {
    limitations.add("probe-symbolic-missing");
  }

  for (const cfg of cfgs) {
    const symbolic = symbolicResults.get(cfg.id) ?? null;
    const abstract = context.abstractResults?.get?.(cfg.id) ?? null;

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

  probes.sort(compareProbes);
  seeds.sort(compareSeeds);

  const fuzz = createFuzzPlan(probes, seeds, truncated);

  return {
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
}

/**
 * @param {object} cfg
 * @param {object | null} abstract
 * @param {object | null} symbolic
 * @param {(probe: object) => boolean} addProbe
 * @returns {boolean}
 */
function addBranchProbes(cfg, abstract, symbolic, addProbe) {
  const feasibility = abstract?.branchFeasibility ?? null;
  const pruned = prunedDirections(symbolic);

  for (const node of cfg.nodes) {
    if (node.kind !== "test") {
      continue;
    }

    const expectation =
      oneWayExpectation(feasibility?.get?.(node.id) ?? null) ??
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

/**
 * @param {object | null} symbolic
 * @returns {Map<number, Set<"true" | "false">>}
 */
function prunedDirections(symbolic) {
  const result = new Map();

  for (const entry of symbolic?.prunedBranches ?? []) {
    if (entry?.taken !== "true" && entry?.taken !== "false") {
      continue;
    }

    // 与 dynamic 层一致：路径局部的 infeasible-constraint 剪枝不能当作
    // 全局预期方向。
    if (entry.reason !== "constant-test") {
      continue;
    }

    let directions = result.get(entry.nodeId);

    if (!directions) {
      directions = new Set();
      result.set(entry.nodeId, directions);
    }

    directions.add(entry.taken);
  }

  return result;
}

/**
 * 符号执行证明“不可行”的方向取反，才是运行时预期方向。
 *
 * @param {Set<"true" | "false"> | null} directions
 * @returns {"true" | "false" | null}
 */
function expectationFromPruned(directions) {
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

/**
 * @param {unknown} value
 * @returns {"true" | "false" | null}
 */
function oneWayExpectation(value) {
  if (value === true || value === "true") {
    return "true";
  }

  if (value === false || value === "false") {
    return "false";
  }

  return null;
}

/**
 * @param {object | null} callgraph
 * @param {(probe: object) => boolean} addProbe
 */
function addCallProbes(callgraph, addProbe) {
  for (const call of callgraph?.unresolvedCalls ?? []) {
    if (
      !addProbe({
        id: `probe/call/${call.caller ?? "unknown"}/${call.nodeId}`,
        kind: "call",
        cfgId: null,
        nodeId: call.nodeId,
        functionName: null,
        loc: call.loc ?? null,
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

/**
 * @param {object[]} findings
 * @param {(probe: object) => boolean} addProbe
 */
function addFindingProbes(findings, addProbe) {
  const seen = new Set();

  for (const finding of findings) {
    const kind = probeKindOf(finding);
    const cfgId = Number.isInteger(finding.cfgId) ? finding.cfgId : null;
    const nodeId = Number.isInteger(finding.nodeId)
      ? finding.nodeId
      : Number.isInteger(finding.sink?.nodeId)
        ? finding.sink.nodeId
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

/**
 * @param {object} finding
 * @returns {"sink" | "definition" | null}
 */
function probeKindOf(finding) {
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
 *
 * @param {object} cfg
 * @param {object | null} symbolic
 * @param {object | null} ir
 * @param {object[]} seeds
 * @param {number} maxSeeds
 * @returns {boolean}
 */
function collectSeeds(cfg, symbolic, ir, seeds, maxSeeds) {
  const parameters = parameterIndex(cfg, ir);
  const seen = new Set();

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

    seeds.push({
      ...candidate,
      prediction: predictPath(cfg, candidate),
    });
  }

  return true;
}

/**
 * @param {object} cfg
 * @param {object} path
 * @param {Map<string, number>} parameters
 * @returns {object | null}
 */
function seedCandidate(cfg, path, parameters) {
  const facts = [];
  const globals = {};
  let maxIndex = -1;
  let partial = false;

  for (const constraint of path.constraints ?? []) {
    if (constraint?.kind !== "eq" || constraint.left?.kind !== "symbol") {
      continue;
    }

    const constant = constantOf(constraint.right);

    if (!constant.ok) {
      continue;
    }

    const key = constraint.left.bindingKey;
    const name = constraint.left.name;

    if (key?.startsWith("global:")) {
      globals[key.slice("global:".length)] = constant.value;
      facts.push({ key, value: constant.value });
      continue;
    }

    // 符号执行使用自己的路径局部 binding key（`x#b0`），与 references 的
    // `bN` 不同；参数 / 顶层名字按 name 回退匹配，避免把种子绑到错误索引。
    const index = parameters.byKey.get(key) ?? parameters.byName.get(name);

    if (index == null) {
      if (cfg.kind === "program" && typeof name === "string") {
        globals[name] = constant.value;
        facts.push({ key: key ?? name, value: constant.value });
      }

      continue;
    }

    maxIndex = Math.max(maxIndex, index);
    facts.push({ key, index, value: constant.value });
  }

  if (facts.length === 0) {
    return null;
  }

  const args = Array.from({ length: maxIndex + 1 }, () => null);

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

  return {
    cfgId: cfg.id,
    functionName: cfg.name ?? null,
    pathId: path.id,
    args,
    globals,
    partial,
    facts: facts.sort((left, right) => compareText(left.key, right.key)),
  };
}

/**
 * @param {object} cfg
 * @param {{ args: unknown[], globals: Record<string, unknown> }} seed
 * @returns {object}
 */
function predictPath(cfg, seed) {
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

/**
 * @param {object} cfg
 * @param {object | null} ir
 * @returns {{ byKey: Map<string, number>, byName: Map<string, number> }}
 */
function parameterIndex(cfg, ir) {
  const references = ir?.referencesById?.get?.(cfg.id) ?? null;
  const byKey = new Map();
  const byName = new Map();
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

  return { byKey, byName };
}

/**
 * @param {object[]} probes
 * @param {object[]} seeds
 * @param {boolean} truncated
 * @returns {object}
 */
function createFuzzPlan(probes, seeds, truncated) {
  const corpus = BOUNDARY_CORPUS.map((value, index) => ({
    id: `value/${index}`,
    value,
  }));

  return {
    strategy: "deterministic-boundary-corpus",
    corpus,
    targets: probes.map((probe) => probe.id),
    oracle: ["branch-expectation", "sink-reachability", "concolic-prediction"],
    cases: seeds.length + corpus.length,
    truncated,
    complete: !truncated,
  };
}

/**
 * @param {unknown} value
 * @returns {Map<number, object>}
 */
function asMap(value) {
  return value instanceof Map ? value : new Map();
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareProbes(left, right) {
  return (
    compareText(left.kind, right.kind) ||
    compareText(String(left.cfgId), String(right.cfgId)) ||
    left.nodeId - right.nodeId ||
    compareText(left.id, right.id)
  );
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareSeeds(left, right) {
  return (
    left.cfgId - right.cfgId ||
    compareText(left.pathId, right.pathId) ||
    compareText(JSON.stringify(left.args), JSON.stringify(right.args))
  );
}
