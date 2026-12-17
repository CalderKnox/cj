import type { AnalysisInternals } from "./analysis-types.js";
import { matchBranches } from "./dynamic.js";
import type {
  BranchDirection,
  BranchInsight,
  ProbePlanResult,
} from "./insight-types.js";

function key(cfgId: number, nodeId: number) {
  return `${cfgId}:${nodeId}`;
}

function observedDirections(run: AnalysisInternals) {
  const observed = new Map<string, BranchDirection[]>();
  const input = run.dynamicObservations;
  if (!input?.complete || input.unbound || !input.branches.length)
    return observed;
  const matches = matchBranches(run.programCFG.functions, input.branches);
  for (const { cfg, node, directions } of matches.observed.values()) {
    observed.set(key(cfg.id, node.id), [...directions].sort());
  }
  return observed;
}

function prunedDirections(run: AnalysisInternals) {
  const result = new Map<
    string,
    { constant: Set<BranchDirection>; path: Set<BranchDirection> }
  >();
  for (const [cfgId, symbolic] of run.symbolicResults) {
    for (const entry of symbolic.prunedBranches) {
      const id = key(cfgId, entry.nodeId);
      const group = result.get(id) ?? {
        constant: new Set<BranchDirection>(),
        path: new Set<BranchDirection>(),
      };
      const target =
        entry.reason === "constant-test" ? group.constant : group.path;
      target.add(entry.taken);
      result.set(id, group);
    }
  }
  return result;
}

function assess(
  branch: BranchInsight["static"],
  observed: readonly BranchDirection[],
  conflicts: string[],
  limitations: string[]
) {
  const evidence = [...conflicts];
  const direction = branch.abstract;
  const oneWay = direction === "true" || direction === "false";
  if (
    oneWay &&
    branch.constantPruned.length === 1 &&
    !branch.constantPruned.includes(direction)
  ) {
    evidence.push("static-agreement");
  }
  if (oneWay && observed.length === 1 && observed.includes(direction)) {
    evidence.push("observed-agreement");
  }
  if (conflicts.length) {
    return {
      status: "contradictory",
      confidence: "low",
      evidence,
      nextCheck:
        "Replay the conflicting directions with the same input and compare path constraints.",
    } as const;
  }
  if (!limitations.length && evidence.length) {
    return {
      status: "supported",
      confidence: evidence.length === 2 ? "high" : "medium",
      evidence,
      nextCheck: `Seek a counterexample taking the ${direction === "true" ? "false" : "true"} edge.`,
    } as const;
  }
  return {
    status: "unresolved",
    confidence: "low",
    evidence,
    nextCheck: limitations.length
      ? "Resolve the listed evidence gaps before comparing directions."
      : "Record both test outcomes with their inputs and path context.",
  } as const;
}

/** Project only scheduled probes; never turn path-local pruning into global proof. */
export function synthesizeBranches(
  run: AnalysisInternals,
  plan: ProbePlanResult
) {
  const observed = observedDirections(run);
  const pruned = prunedDirections(run);
  const conflicts = new Map<string, string[]>();
  for (const entry of run.hybrid?.disagreements ?? []) {
    conflicts.set(key(entry.cfgId, entry.nodeId), [entry.code]);
  }
  for (const entry of run.dynamic?.contradictions ?? []) {
    const id = key(entry.cfgId, entry.nodeId);
    if (observed.has(id))
      conflicts.set(id, [...(conflicts.get(id) ?? []), entry.code]);
  }
  const branches: BranchInsight[] = [];
  for (const probe of plan.probes) {
    const { cfgId, nodeId } = probe;
    if (probe.kind !== "branch" || cfgId == null) continue;
    const id = key(cfgId, nodeId);
    const abstract = run.abstractResults.get(cfgId);
    const group = pruned.get(id);
    const directions = observed.get(id) ?? [];
    const facts = {
      abstract: abstract?.branchFeasibility.get(nodeId) ?? null,
      constantPruned: [...(group?.constant ?? [])].sort(),
      pathPruned: [...(group?.path ?? [])].sort(),
    };
    const limitations: string[] = [];
    if (!abstract?.complete) limitations.push("abstract-incomplete");
    if (!run.symbolicResults.get(cfgId)?.complete)
      limitations.push("symbolic-incomplete");
    if (run.dynamicObservations && !run.dynamicObservations.complete)
      limitations.push("dynamic-untrusted");
    if (facts.constantPruned.length > 1)
      limitations.push("varying-test-outcomes");
    branches.push({
      cfgId,
      nodeId,
      functionName: probe.functionName,
      line: probe.loc?.start?.line ?? null,
      probeId: probe.id,
      static: facts,
      dynamic: { observed: directions, trusted: directions.length > 0 },
      limitations,
      ...assess(facts, directions, conflicts.get(id) ?? [], limitations),
    });
  }
  return branches;
}
