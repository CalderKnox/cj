import type { AnalysisInternals } from "./analysis-types.js";
import type {
  BranchDirection,
  BranchInsight,
  Insight,
  ProbePlanResult,
} from "./insight-types.js";
import { uniqueSorted } from "./report.js";

interface Origin {
  cfgId: number;
  definitionId: string;
  from: number;
  to: number;
  accessPath: string;
  kind: string;
  line: number | null;
}

// Node-level may-dependence, not a claim that every read determines every write.
function traceOrigins(
  run: AnalysisInternals,
  roots: Map<number, Set<number>>,
  limit: number
) {
  const origins: Origin[] = [];
  const gaps = new Set<string>();
  for (const [cfgId, queue] of roots) {
    const flow = run.dataflowResults.get(cfgId);
    if (!flow?.complete) gaps.add("origin-dataflow-incomplete");
    if (!flow) continue;
    const incoming = new Map<number, Origin[]>();
    for (const def of flow.definitions) {
      const targets = new Set(
        (flow.defUse.get(def.id) ?? []).map((use) => use.nodeId)
      );
      for (const to of targets) {
        const entries = incoming.get(to) ?? [];
        entries.push({
          cfgId,
          definitionId: def.id,
          from: def.nodeId,
          to,
          accessPath: def.accessPath,
          kind: def.kind,
          line: def.loc?.start.line ?? null,
        });
        incoming.set(to, entries);
      }
    }
    // Set iteration visits appended ancestors once, including in cyclic CFGs.
    for (const node of queue) {
      for (const edge of incoming.get(node) ?? []) {
        if (origins.length >= limit) {
          gaps.add("origin-budget");
          return { origins, gaps };
        }
        origins.push(edge);
        queue.add(edge.from);
      }
    }
  }
  return { origins, gaps };
}

function predictions(plan: ProbePlanResult) {
  const index = new Map<string, number>();
  for (const [seedIndex, seed] of plan.seeds.entries()) {
    const p = seed.prediction;
    if (seed.partial || !p.available || !p.complete || p.truncated) continue;
    for (const branch of p.branches ?? []) {
      const key = `${seed.cfgId}:${branch.nodeId}:${branch.taken}`;
      if (!index.has(key)) index.set(key, seedIndex);
    }
  }
  return index;
}

function hypothesis(
  branch: BranchInsight,
  only: BranchDirection,
  seeds: Map<string, number>
) {
  const falsifier = only === "true" ? "false" : "true";
  const refuted = branch.dynamic.observed.includes(falsifier);
  const seedIndex =
    seeds.get(`${branch.cfgId}:${branch.nodeId}:${falsifier}`) ?? null;
  const supported =
    branch.status === "supported" && branch.static.abstract === only;
  return {
    only,
    falsifier,
    seedIndex,
    verdict: refuted
      ? "refuted"
      : seedIndex == null
        ? supported
          ? "supported"
          : "open"
        : "challenged",
  } as const;
}

// A shared reaching definition suggests correlated tests, not a causal relation.
function sharedOrigins(
  origins: readonly Origin[],
  branches: readonly BranchInsight[]
) {
  const probes = new Map(
    branches.map((b) => [`${b.cfgId}:${b.nodeId}`, b.probeId])
  );
  const groups = new Map<
    string,
    { cfgId: number; definitionId: string; probeIds: string[] }
  >();
  for (const { cfgId, definitionId, to } of origins) {
    const probe = probes.get(`${cfgId}:${to}`);
    if (!probe) continue;
    const key = `${cfgId}:${definitionId}`;
    const group = groups.get(key);
    if (group) group.probeIds.push(probe);
    else groups.set(key, { cfgId, definitionId, probeIds: [probe] });
  }
  return [...groups.values()].filter((group) => group.probeIds.length > 1);
}

/** Link findings and probes to shared upstream definitions and falsifiable predictions. */
export function buildUnderstanding(
  run: AnalysisInternals,
  insights: readonly Insight[],
  branches: readonly BranchInsight[],
  plan: ProbePlanResult,
  maxOrigins: number
) {
  const roots = new Map<number, Set<number>>();
  function addRoot(cfgId: number, nodeId: number) {
    const nodes = roots.get(cfgId) ?? new Set<number>();
    nodes.add(nodeId);
    roots.set(cfgId, nodes);
  }
  for (const {
    location: { cfgId, nodeId },
  } of insights) {
    if (cfgId != null && nodeId != null) addRoot(cfgId, nodeId);
  }
  const cfgs = new Map(run.programCFG.functions.map((cfg) => [cfg.id, cfg]));
  const seeds = predictions(plan);
  const questions = branches.map((branch) => {
    const { cfgId, nodeId, probeId } = branch;
    addRoot(cfgId, nodeId);
    const cfg = cfgs.get(cfgId);
    const outcomes = (cfg?.successors.get(nodeId) ?? []).map((edge) => ({
      direction: edge.kind,
      to: edge.to,
      kind: cfg?.nodeById.get(edge.to)?.kind ?? null,
    }));
    const hypotheses = [
      hypothesis(branch, "true", seeds),
      hypothesis(branch, "false", seeds),
    ];
    const revision =
      branch.status === "contradictory"
        ? "recheck-model"
        : hypotheses.every((h) => h.verdict === "refuted")
          ? "both-observed"
          : hypotheses.some((h) => h.verdict === "challenged")
            ? "test-seed"
            : "collect-evidence";
    return { probeId, cfgId, nodeId, outcomes, hypotheses, revision } as const;
  });
  const { origins, gaps } = traceOrigins(run, roots, maxOrigins);
  const limitations = uniqueSorted([
    ...gaps,
    ...plan.limitations,
    ...(run.dynamic?.limitations ?? []),
    ...(run.hybrid?.limitations ?? []),
    ...branches.flatMap((b) => b.limitations),
  ]);
  return {
    origins,
    sharedOrigins: sharedOrigins(origins, branches),
    questions,
    limitations,
    complete:
      limitations.length === 0 &&
      plan.complete &&
      run.dynamic?.complete !== false &&
      run.hybrid?.complete !== false,
  };
}
