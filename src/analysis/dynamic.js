/**
 * 动态证据层：把运行时观察到的分支 / sink 与静态证明交叉验证。
 * MECE 定位：本模块只回答“运行时实际走了哪些分支、触达了哪些 sink，这些
 * 观察与抽象解释 / 符号执行 / 污点分析的结论是否一致”。它**不执行输入**、
 * 不创建 VM：观察由调用方（引擎 / 测试 / 审计者）以纯数据注入。因此它仍然
 * 是只读、确定性、可哈希的分析层。
 *
 * 关键语义：
 * - **观察到一个方向 ≠ 另一个方向不可行**。动态证据只能证明“该方向可达”；
 *   只有静态层声称该方向不可行时，才构成矛盾（`dynamic-contradiction`）；
 * - **未观察到 ≠ 不存在**。静态 taint finding 没在本次运行中出现，只记为
 *   `unobservedStatic`，不是反证；
 * - 未匹配到 CFG 节点、位置歧义、观察被截断都会令 `complete=false`；
 * - 具体值输入（`inputs`）可以由 `symbolic-concolic.js` 变成一条具体路径，
 *   本模块把这条路径与运行时分支逐节点比对。
 *
 * @typedef {{
 *   nodeId?: number,
 *   line?: number,
 *   column?: number,
 *   taken: "true" | "false",
 * }} BranchObservation
 *
 * @typedef {{
 *   sink: { name?: string | null, nodeId?: number | null, line?: number | null, column?: number | null },
 *   source?: { id?: string | null, accessPath?: string | null },
 * }} TaintObservation
 */

import { toSerializable } from "./report.js";

const DEFAULT_MAX_DYNAMIC_EVENTS = 20_000;

/**
 * 源码指纹：FNV-1a 64 位，纯函数、跨平台稳定。
 *
 * 动态证据必须绑定到被分析的源码；否则来自另一版本 / 另一构建的 trace
 * 可能被静默映射到错误的 test 节点。CLI 与调用方用同一函数计算期望值。
 *
 * @param {string} source
 * @returns {string}
 */
export function sourceHash(source) {
  let hash = 0xcb_f2_9c_e4_84_22_23_25n;
  const prime = 0x1_00_00_00_01_b3n;
  const mask = 0xff_ff_ff_ff_ff_ff_ff_ffn;
  const text = String(source ?? "");

  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }

  return hash.toString(16).padStart(16, "0");
}

/**
 * 归一化、去重并稳定排序动态观察。
 *
 * @param {object | null | undefined} value 原始观察（可为 null）
 * @param {{ maxDynamicEvents?: number }} [budgets]
 * @param {{ sourceHash?: string | null }} [options] 被分析源码的期望指纹
 * @returns {{
 *   schemaVersion: number,
 *   runtime: string | null,
 *   seed: unknown,
 *   sourceHash: string | null,
 *   branches: BranchObservation[],
 *   taint: TaintObservation[],
 *   inputs: object | null,
 *   complete: boolean,
 *   truncated: boolean,
 *   unbound: boolean,
 *   errors: Array<{ code: string, message: string }>,
 *   limitations: string[],
 * }}
 */
export function normalizeDynamicObservations(
  value,
  budgets = {},
  options = {}
) {
  const input = value && typeof value === "object" ? value : {};
  const limit = budgets.maxDynamicEvents ?? DEFAULT_MAX_DYNAMIC_EVENTS;

  const expectedHash =
    typeof options.sourceHash === "string" ? options.sourceHash : null;

  const providedHash =
    typeof input.sourceHash === "string" ? input.sourceHash : null;

  const errors = [];
  const limitations = [];
  let truncated = input.truncated === true;

  if (providedHash && expectedHash && providedHash !== expectedHash) {
    errors.push({
      code: "dynamic-stale",
      message: "observation sourceHash does not match the analyzed source",
    });
  }

  if (!providedHash || !expectedHash) {
    limitations.push("dynamic-unbound");
  }

  // 先归一化 → 去重 → 排序 → 截断，保证截断结果与输入顺序无关。
  const rawBranches = Array.isArray(input.branches) ? input.branches : [];

  if (rawBranches.length > limit) {
    truncated = true;
  }

  const normalizedBranches = [];

  for (const raw of rawBranches.slice(0, limit * 4)) {
    const normalized = normalizeBranch(raw, errors);

    if (normalized) {
      normalizedBranches.push(normalized);
    }
  }

  const branchEntries = dedupe(normalizedBranches, branchKey);
  const branches = branchEntries.slice(0, limit);

  if (branchEntries.length > limit) {
    truncated = true;
  }

  const rawTaint = Array.isArray(input.taint) ? input.taint : [];

  if (rawTaint.length > limit) {
    truncated = true;
  }

  const normalizedTaint = [];

  for (const raw of rawTaint.slice(0, limit * 4)) {
    const normalized = normalizeTaint(raw, errors);

    if (normalized) {
      normalizedTaint.push(normalized);
    }
  }

  const taintEntries = dedupe(normalizedTaint, taintKey);
  const taint = taintEntries.slice(0, limit);

  if (taintEntries.length > limit) {
    truncated = true;
  }

  if (truncated) {
    limitations.push("max-dynamic-events");
  }

  const unbound = !providedHash || !expectedHash;

  // complete 必须由观察者显式声明为 true；缺省 / 伪值一律视为不完整。
  const complete =
    input.complete === true && !truncated && !unbound && errors.length === 0;

  return {
    schemaVersion: Number.isInteger(input.schemaVersion)
      ? input.schemaVersion
      : 1,
    runtime: typeof input.runtime === "string" ? input.runtime : null,
    seed: toSerializable(input.seed),
    sourceHash: providedHash,
    branches,
    taint,
    inputs: normalizeInputs(input.inputs),
    complete,
    truncated,
    unbound,
    errors,
    limitations: uniqueSorted(limitations),
  };
}

function branchKey(branch) {
  return `${branch.nodeId ?? ""}|${branch.line ?? ""}|${branch.column ?? ""}|${branch.taken}`;
}

function taintKey(entry) {
  const { sink } = entry;

  return [
    sink.nodeId ?? "",
    sink.line ?? "",
    sink.column ?? "",
    sink.name ?? "",
    entry.source.id ?? "",
    entry.source.accessPath ?? "",
  ].join("|");
}

function dedupe(entries, keyOf) {
  const byKey = new Map();

  for (const entry of entries) {
    byKey.set(keyOf(entry), entry);
  }

  return [...byKey.values()].sort((left, right) =>
    keyOf(left) < keyOf(right) ? -1 : keyOf(left) > keyOf(right) ? 1 : 0
  );
}

/**
 * 动态 × 静态交叉验证。
 *
 * @param {{
 *   functions: object[],                       // buildProgramCFG().functions
 *   abstractResults?: Map<number, object>,     // cfgId → runAbstractInterpretation()
 *   symbolicResults?: Map<number, object>,     // cfgId → executeSymbolically()
 *   taintFindings?: object[],
 *   concolicResults?: Map<number, object>,     // cfgId → executeConcolically()
 *   observations?: object,
 *   budgets?: { maxDynamicEvents?: number },
 * }} options
 * @returns {object} 纯 JSON 安全的动态证据报告
 */
export function crossValidateDynamic(options = {}) {
  const functions = Array.isArray(options.functions) ? options.functions : [];
  const abstractResults = options.abstractResults ?? new Map();
  const symbolicResults = options.symbolicResults ?? new Map();
  const staticTaintFindings = taintFindings(options.taintFindings);

  const observations = normalizeDynamicObservations(
    options.observations,
    options.budgets,
    {
      sourceHash: options.sourceHash,
    }
  );

  const indexes = buildIndexes(functions);

  const findings = [];
  const limitations = [...observations.limitations];
  let unmatched = 0;
  let ambiguous = 0;

  const observed = new Map();

  for (const branch of observations.branches) {
    const located = locateBranch(indexes, branch);

    if (!located) {
      unmatched += 1;
      continue;
    }

    if (located.ambiguous) {
      ambiguous += 1;
      continue;
    }

    const key = nodeKey(located.cfg, located.node);

    if (!observed.has(key)) {
      observed.set(key, {
        cfg: located.cfg,
        node: located.node,
        directions: new Set(),
      });
    }

    observed.get(key).directions.add(branch.taken);
  }

  if (unmatched > 0) {
    limitations.push("dynamic-unmatched-branch");
  }

  if (ambiguous > 0) {
    limitations.push("dynamic-branch-ambiguous");
  }

  let compared = 0;
  let confirmed = 0;
  let refined = 0;
  let contradicted = 0;
  const contradictions = [];

  for (const key of [...observed.keys()].sort(compareNodeKeys)) {
    const entry = observed.get(key);

    const abstractVerdict = abstractResults
      .get(entry.cfg.id)
      ?.branchFeasibility?.get(entry.node.id);

    const symbolicInfeasible = infeasibleDirections(
      symbolicResults.get(entry.cfg.id),
      entry.node.id
    );

    let outcome = "refined";

    for (const direction of [...entry.directions].sort()) {
      const opposite = direction === "true" ? "false" : "true";

      const abstractContradiction =
        abstractVerdict != null &&
        abstractVerdict !== "both" &&
        abstractVerdict !== direction;

      const symbolicContradiction = symbolicInfeasible.has(direction);

      if (abstractContradiction || symbolicContradiction) {
        outcome = "contradicted";
        contradicted += 1;
        contradictions.push({
          code: "dynamic-contradiction",
          layer: "dynamic",
          severity: "warning",
          cfgId: entry.cfg.id,
          functionName: entry.cfg.name ?? null,
          nodeId: entry.node.id,
          observed: direction,
          abstract: abstractVerdict ?? null,
          symbolicInfeasible: [...symbolicInfeasible].sort(),
          message: `运行时走了 ${direction} 分支，但静态模型声称该方向不可行`,
        });
        break;
      }

      if (
        abstractVerdict === direction ||
        (symbolicInfeasible.has(opposite) && !symbolicInfeasible.has(direction))
      ) {
        outcome = "confirmed";
      }
    }

    compared += 1;

    if (outcome === "confirmed") {
      confirmed += 1;
    } else if (outcome === "refined") {
      refined += 1;
    }
  }

  for (const contradiction of contradictions) {
    findings.push(contradiction);
  }

  if (contradicted > 0) {
    limitations.push("dynamic-contradiction");
  }

  const coverage = summarizeCoverage(functions, observed);
  const taint = crossValidateTaint(staticTaintFindings, observations.taint);
  findings.push(...taint.findings);

  if (taint.dynamicOnly > 0) {
    limitations.push("dynamic-taint-unexplained");
  }

  if (
    observations.branches.length === 0 &&
    observations.taint.length === 0 &&
    (coverage.totals.tests > 0 || staticTaintFindings.length > 0)
  ) {
    limitations.push("dynamic-no-events");
  }

  const concolic = crossValidateConcolic(
    options.concolicResults,
    observed,
    functions
  );

  findings.push(...concolic.findings);
  limitations.push(...concolic.limitations);

  const complete =
    observations.complete &&
    unmatched === 0 &&
    ambiguous === 0 &&
    contradicted === 0 &&
    concolic.disagreements === 0 &&
    concolic.incomplete === 0 &&
    observations.errors.length === 0 &&
    !limitations.includes("dynamic-no-events");

  return {
    schemaVersion: 1,
    observations: {
      runtime: observations.runtime,
      seed: observations.seed,
      sourceHash: observations.sourceHash,
      unbound: observations.unbound,
      branches: observations.branches.length,
      taint: observations.taint.length,
      complete: observations.complete,
      truncated: observations.truncated,
      errors: observations.errors.map((error) => ({ ...error })),
    },
    functions: coverage.functions,
    coverage: coverage.totals,
    compared,
    confirmed,
    refined,
    contradicted,
    unmatched,
    ambiguous,
    contradictions,
    taint: {
      corroborated: taint.corroborated,
      dynamicOnly: taint.dynamicOnly,
      unobservedStatic: taint.unobservedStatic,
      findings: taint.findings.map((finding) => ({ ...finding })),
    },
    concolic,
    findings,
    limitations: uniqueSorted(limitations),
    complete,
  };
}

/* ------------------------------------------------------------------ */
/* 归一化                                                              */
/* ------------------------------------------------------------------ */

function normalizeBranch(raw, errors) {
  if (!raw || typeof raw !== "object") {
    errors.push({
      code: "invalid-branch",
      message: "branch observation is not an object",
    });

    return null;
  }

  const taken = normalizeTaken(raw.taken);

  if (!taken) {
    errors.push({
      code: "invalid-branch",
      message: "branch observation has no boolean taken",
    });

    return null;
  }

  const nodeId = Number.isInteger(raw.nodeId) ? raw.nodeId : null;
  const line = Number.isInteger(raw.line) ? raw.line : null;
  const column = Number.isInteger(raw.column) ? raw.column : null;

  if (nodeId == null && line == null) {
    errors.push({
      code: "invalid-branch",
      message: "branch observation needs nodeId or line/column",
    });

    return null;
  }

  return { nodeId, line, column, taken };
}

function normalizeTaken(value) {
  if (value === true || value === "true") {
    return "true";
  }

  if (value === false || value === "false") {
    return "false";
  }

  return null;
}

function normalizeTaint(raw, errors) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !raw.sink ||
    typeof raw.sink !== "object"
  ) {
    errors.push({
      code: "invalid-taint",
      message: "taint observation has no sink object",
    });

    return null;
  }

  const { sink } = raw;
  const nodeId = Number.isInteger(sink.nodeId) ? sink.nodeId : null;
  const line = Number.isInteger(sink.line) ? sink.line : null;
  const column = Number.isInteger(sink.column) ? sink.column : null;
  const name = typeof sink.name === "string" ? sink.name : null;

  if (nodeId == null && line == null && name == null) {
    errors.push({
      code: "invalid-taint",
      message: "taint sink needs nodeId, line or name",
    });

    return null;
  }

  const source = raw.source && typeof raw.source === "object" ? raw.source : {};

  return {
    sink: { name, nodeId, line, column },
    source: {
      id: typeof source.id === "string" ? source.id : null,
      accessPath:
        typeof source.accessPath === "string" ? source.accessPath : null,
    },
  };
}

function normalizeInputs(value) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const globals =
    value.globals &&
    typeof value.globals === "object" &&
    !Array.isArray(value.globals)
      ? { ...value.globals }
      : {};

  const functions =
    value.functions &&
    typeof value.functions === "object" &&
    !Array.isArray(value.functions)
      ? value.functions
      : {};

  return { globals, functions };
}

/* ------------------------------------------------------------------ */
/* CFG 定位与覆盖                                                      */
/* ------------------------------------------------------------------ */

function buildIndexes(functions) {
  const byNodeId = new Map();
  const byLocation = new Map();
  const byLine = new Map();

  for (const cfg of functions) {
    for (const node of cfg.nodes) {
      if (node.kind !== "test") {
        continue;
      }

      byNodeId.set(node.id, { cfg, node });
      const loc = node.node?.loc?.start;

      if (!loc) {
        continue;
      }

      const exact = `${loc.line}:${loc.column}`;

      if (!byLocation.has(exact)) {
        byLocation.set(exact, []);
      }

      byLocation.get(exact).push({ cfg, node });

      if (!byLine.has(loc.line)) {
        byLine.set(loc.line, []);
      }

      byLine.get(loc.line).push({ cfg, node });
    }
  }

  return { byNodeId, byLocation, byLine };
}

function locateBranch(indexes, branch) {
  if (branch.nodeId != null && indexes.byNodeId.has(branch.nodeId)) {
    const entry = indexes.byNodeId.get(branch.nodeId);
    const loc = entry.node.node?.loc?.start;

    // nodeId 与位置同时给出时必须一致；否则视为来自另一构建的观察。
    if (branch.line != null && (!loc || loc.line !== branch.line)) {
      return null;
    }

    if (branch.column != null && (!loc || loc.column !== branch.column)) {
      return null;
    }

    return entry;
  }

  if (branch.line == null) {
    return null;
  }

  if (branch.column != null) {
    const matches =
      indexes.byLocation.get(`${branch.line}:${branch.column}`) ?? [];

    if (matches.length === 1) {
      return matches[0];
    }

    return matches.length > 1 ? { ambiguous: true } : null;
  }

  const matches = indexes.byLine.get(branch.line) ?? [];

  if (matches.length === 1) {
    return matches[0];
  }

  return matches.length > 1 ? { ambiguous: true } : null;
}

function nodeKey(cfg, node) {
  return `${String(cfg.id).padStart(8, "0")}:${String(node.id).padStart(8, "0")}`;
}

function compareNodeKeys(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function infeasibleDirections(symbolic, nodeId) {
  const directions = new Set();

  for (const entry of symbolic?.prunedBranches ?? []) {
    if (
      entry.nodeId === nodeId &&
      (entry.taken === "true" || entry.taken === "false")
    ) {
      directions.add(entry.taken);
    }
  }

  return directions;
}

function summarizeCoverage(functions, observed) {
  const entries = [];
  let totalTests = 0;
  let totalObserved = 0;
  const observedByCfg = new Map();

  for (const entry of observed.values()) {
    const current = observedByCfg.get(entry.cfg.id) ?? 0;
    observedByCfg.set(entry.cfg.id, current + 1);
  }

  for (const cfg of functions) {
    const tests = cfg.nodes.filter((node) => node.kind === "test").length;
    const seen = observedByCfg.get(cfg.id) ?? 0;
    totalTests += tests;
    totalObserved += seen;
    entries.push({
      cfgId: cfg.id,
      kind: cfg.kind,
      name: cfg.name ?? null,
      tests,
      observed: seen,
      ratio: tests === 0 ? 0 : Math.round((seen / tests) * 10_000) / 10_000,
    });
  }

  return {
    functions: entries,
    totals: {
      tests: totalTests,
      observed: totalObserved,
      ratio:
        totalTests === 0
          ? 0
          : Math.round((totalObserved / totalTests) * 10_000) / 10_000,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 污点与 concolic 交叉验证                                            */
/* ------------------------------------------------------------------ */

function taintFindings(value) {
  return Array.isArray(value) ? value : [];
}

function crossValidateTaint(staticFindings, observations) {
  const findings = [];
  const matchedStatic = new Set();
  let corroborated = 0;
  let dynamicOnly = 0;

  for (const [index, observation] of observations.entries()) {
    const match = staticFindings.findIndex((finding) =>
      sinkMatches(finding.sink, observation.sink)
    );

    if (match !== -1) {
      matchedStatic.add(match);
      corroborated += 1;
      continue;
    }

    dynamicOnly += 1;
    findings.push({
      code: "dynamic-taint-unexplained",
      layer: "dynamic",
      severity: "info",
      source: { ...observation.source },
      sink: { ...observation.sink },
      message: "运行时观察到污点到达 sink，但静态信息流分析没有对应 finding",
      observationIndex: index,
    });
  }

  return {
    corroborated,
    dynamicOnly,
    unobservedStatic: staticFindings.length - matchedStatic.size,
    findings,
  };
}

function sinkMatches(staticSink, observedSink) {
  if (!staticSink || !observedSink) {
    return false;
  }

  if (
    Number.isInteger(staticSink.nodeId) &&
    Number.isInteger(observedSink.nodeId) &&
    staticSink.nodeId === observedSink.nodeId
  ) {
    return true;
  }

  const staticLine = staticSink.loc?.start?.line ?? staticSink.line ?? null;

  const staticColumn =
    staticSink.loc?.start?.column ?? staticSink.column ?? null;

  if (Number.isInteger(staticLine) && Number.isInteger(observedSink.line)) {
    if (staticLine !== observedSink.line) {
      return false;
    }

    if (
      Number.isInteger(staticColumn) &&
      Number.isInteger(observedSink.column) &&
      staticColumn !== observedSink.column
    ) {
      return false;
    }

    return true;
  }

  return (
    typeof staticSink.name === "string" &&
    staticSink.name === observedSink.name &&
    !Number.isInteger(observedSink.line)
  );
}

function crossValidateConcolic(value, observed, functions) {
  const entries = toConcolicEntries(value);
  const byId = new Map(functions.map((cfg) => [cfg.id, cfg]));
  const limitations = [];
  const findings = [];
  const functionsReport = [];
  let matched = 0;
  let disagreements = 0;
  let incomplete = 0;

  for (const [cfgId, result] of entries) {
    const cfg = byId.get(cfgId) ?? null;

    if (!result?.available) {
      continue;
    }

    if (!Array.isArray(result.branches) || result.truncated) {
      incomplete += 1;
      limitations.push(
        result.truncated ? "concolic-truncated" : "concolic-not-concrete"
      );
      functionsReport.push({
        cfgId,
        name: cfg?.name ?? null,
        matched: 0,
        disagreements: 0,
      });
      continue;
    }

    const localObserved = new Map();

    for (const entry of observed.values()) {
      if (entry.cfg.id !== cfgId) {
        continue;
      }

      localObserved.set(entry.node.id, entry.directions);
    }

    let functionMatched = 0;
    let functionDisagreements = 0;

    for (const branch of result.branches) {
      const directions = localObserved.get(branch.nodeId);

      if (!directions) {
        continue;
      }

      functionMatched += 1;

      if (!directions.has(branch.taken)) {
        functionDisagreements += 1;
        findings.push({
          code: "concolic-disagreement",
          layer: "dynamic",
          severity: "warning",
          cfgId,
          functionName: cfg?.name ?? null,
          nodeId: branch.nodeId,
          concolic: branch.taken,
          observed: [...directions].sort(),
          message: `以观察输入为种子的具体符号执行走了 ${branch.taken} 分支，与运行时观察不一致`,
        });
      }
    }

    matched += functionMatched;
    disagreements += functionDisagreements;
    functionsReport.push({
      cfgId,
      name: cfg?.name ?? null,
      matched: functionMatched,
      disagreements: functionDisagreements,
    });
  }

  if (entries.size > 0 && matched === 0) {
    limitations.push("concolic-unobserved");
  }

  if (disagreements > 0) {
    limitations.push("concolic-disagreement");
  }

  return {
    functions: functionsReport,
    matched,
    disagreements,
    incomplete,
    findings,
    limitations: uniqueSorted(limitations),
  };
}

function toConcolicEntries(value) {
  if (value instanceof Map) {
    return [...value.entries()].sort((left, right) => left[0] - right[0]);
  }

  if (Array.isArray(value)) {
    return value
      .filter((entry) => entry && Number.isInteger(entry.cfgId))
      .map((entry) => [entry.cfgId, entry]);
  }

  if (value && typeof value === "object") {
    return Object.keys(value)
      .map((key) => [Number(key), value[key]])
      .filter(([key]) => Number.isInteger(key))
      .sort((left, right) => left[0] - right[0]);
  }

  return [];
}

/* ------------------------------------------------------------------ */
/* 稳定排序                                                            */
/* ------------------------------------------------------------------ */

function compareText(left, right) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

function uniqueSorted(values) {
  return [...new Set(values)].sort(compareText);
}
