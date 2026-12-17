import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { evalExpr, observeEvaluation } from "./taint-flow.js";
import {
  SINK_ARGUMENTS,
  WRITE_ONLY_SINKS,
  calleeIdentity,
  taintPolicyOf,
} from "./taint-spec.js";
import {
  MAX_PROVENANCE,
  compareProvenance,
  compareText,
  joinInfo,
} from "./taint-state.js";
import type {
  TaintCFG,
  TaintFinding,
  TaintFunctionCFG,
  TaintFindingContext,
  TaintInfo,
  TaintPolicy,
  TaintReferences,
  TaintSolvedStates,
  TaintSource,
  TaintTraceStep,
} from "./taint-types.js";

/**
 * sink 检测与 finding 构造。
 *
 * MECE 定位：本模块只把已收敛的污点状态解释成“source → sink”发现项，并
 * 负责去重与稳定排序；不改变状态、不做传播。
 *
 */

/** CFG 可达节点集合；属性缺省时退化为全部节点，畸形集合失败关闭为空集。 */
export function reachableIds(cfg: TaintCFG) {
  if (cfg.reachable instanceof Set) {
    return cfg.reachable;
  }

  if ("reachable" in cfg) {
    return new Set<number>();
  }

  return new Set(cfg.nodes.map((node) => node.id));
}

/**
 * 从一张 CFG 的收敛状态中收集 finding。
 *
 */
export function collectFindings(
  cfg: TaintFunctionCFG,
  refs: TaintReferences,
  ctx: TaintFindingContext,
  solved: TaintSolvedStates,
  out: Map<string, TaintFinding>
) {
  const reachable = reachableIds(cfg);
  const observedCalls = new WeakSet<object>();
  const observedWrites = new WeakSet<object>();

  // 按节点内真实求值顺序重放，避免同语句中先写后读 / 先读后写错序。
  observeEvaluation(cfg, ctx, solved.inStates, reachable, {
    onCall: (site) => {
      if (site.path.node) {
        observedCalls.add(site.path.node);
      }

      if (site.policy.sanitized) {
        return;
      }

      const sinkPattern = site.policy.sink;

      if (!sinkPattern || WRITE_ONLY_SINKS.has(sinkPattern)) {
        return;
      }

      const indices: readonly number[] =
        SINK_ARGUMENTS.get(sinkPattern) ??
        site.arguments.map((_, index) => index);

      for (const index of indices) {
        const info = site.arguments[index];

        if (info) {
          emitFindings(
            info,
            sinkPattern,
            site.nodeId,
            site.loc,
            index,
            ctx,
            out
          );
        }
      }
    },
    onWrite: (site) => {
      if (site.path) {
        observedWrites.add(site.path);
      }

      if (!site.accessPath?.includes(".")) {
        return;
      }

      const policy = taintPolicyOf(
        { accessPath: site.accessPath, name: site.name },
        ctx.spec
      );

      if (policy.sanitized || !policy.sink) {
        return;
      }

      emitFindings(site.info, policy.sink, site.nodeId, site.loc, 0, ctx, out);
    },
  });

  for (const call of refs.calls) {
    if (!reachable.has(call.nodeId) || !call.path?.node) {
      continue;
    }

    if (observedCalls.has(call.path.node)) {
      continue;
    }

    const callee = calleeIdentity(call.path, ctx.table);
    // SAFETY: taintPolicyOf() implements the normalized TaintPolicy contract.
    const policy = taintPolicyOf(callee, ctx.spec) as TaintPolicy;

    if (policy.sanitized) {
      continue;
    }

    const sinkPattern = policy.sink;

    if (!sinkPattern || WRITE_ONLY_SINKS.has(sinkPattern)) {
      continue;
    }

    ctx.currentNodeId = call.nodeId;
    ctx.currentLoc = call.loc;
    // 求值实参可能包含赋值副作用；报告阶段不得修改已收敛状态。
    const state = new Map(solved.inStates.get(call.nodeId) ?? []);
    const argumentPaths = call.path.get("arguments");

    const indices: readonly number[] =
      SINK_ARGUMENTS.get(sinkPattern) ?? argumentPaths.map((_, index) => index);

    for (const index of indices) {
      const argument = argumentPaths[index];

      if (!argument?.node) {
        continue;
      }

      // SAFETY: an argument path with a node always resolves to a taint-evaluable AST node.
      const target = (
        argument.node.type === "SpreadElement"
          ? argument.get("argument")
          : argument
      ) as NodePath<t.Node>;

      // SAFETY: evalExpr() returns the converged TaintInfo value algebra.
      const info = evalExpr(target, state, ctx) as TaintInfo;
      emitFindings(info, sinkPattern, call.nodeId, call.loc, index, ctx, out);
    }
  }

  for (const write of refs.writes) {
    if (!reachable.has(write.nodeId) || !write.accessPath?.includes(".")) {
      continue;
    }

    if (write.path?.node && observedWrites.has(write.path.node)) {
      continue;
    }

    const pattern = taintPolicyOf(
      { accessPath: write.accessPath, name: write.name },
      ctx.spec
    ).sink;

    if (!pattern) {
      continue;
    }

    const leftPath = write.path;
    const assignment = enclosingAssignment(leftPath);

    if (!leftPath || !assignment) {
      continue;
    }

    ctx.currentNodeId = write.nodeId;
    ctx.currentLoc = write.loc;
    const state = new Map(solved.inStates.get(write.nodeId) ?? []);
    // SAFETY: evalExpr() returns the converged TaintInfo value algebra.
    let info = evalExpr(assignment.get("right"), state, ctx) as TaintInfo;

    for (const fallback of targetDefaults(leftPath, assignment)) {
      // SAFETY: evalExpr() returns the converged TaintInfo value algebra.
      const fallbackInfo = evalExpr(fallback, state, ctx) as TaintInfo;
      info = joinInfo(info, fallbackInfo);
    }

    emitFindings(info, pattern, write.nodeId, write.loc, 0, ctx, out);
  }
}

/** 找到包含该写入目标的最近赋值表达式（含解构模式内的成员目标）。 */
function enclosingAssignment(path: NodePath<t.Node> | null | undefined) {
  let current: NodePath<t.Node> | null | undefined = path;

  while (current?.parentPath) {
    // SAFETY: parentPath traverses the same Babel NodePath tree.
    const parent = current.parentPath as NodePath<t.Node>;

    if (parent.isAssignmentExpression?.()) {
      if (current.key !== "left") {
        return null;
      }

      // SAFETY: the guarded isAssignmentExpression() check establishes the path type.
      return parent as NodePath<t.AssignmentExpression>;
    }

    if (parent.isFunction?.() || parent.isClass?.() || parent.isStatement?.()) {
      return null;
    }

    current = parent;
  }

  return null;
}

/** 解构目标自身的默认值表达式（`{ x = source }`）可能在值为 undefined 时执行。 */
function targetDefaults(
  target: NodePath<t.Node>,
  assignment: NodePath<t.AssignmentExpression>
) {
  const defaults: NodePath<t.Node>[] = [];
  let current: NodePath<t.Node> | null | undefined = target;

  while (current && current !== assignment) {
    // SAFETY: parentPath traverses the same Babel NodePath tree.
    const parent = current.parentPath as NodePath<t.Node> | null;

    if (parent?.isAssignmentPattern?.() && current.key === "left") {
      const right = parent.get("right");

      if (!Array.isArray(right) && right?.node) {
        // SAFETY: a non-array child path with a node is a single evaluable NodePath.
        defaults.push(right as NodePath<t.Node>);
      }
    }

    current = parent;
  }

  return defaults;
}

function emitFindings(
  info: TaintInfo,
  sinkName: string,
  sinkNodeId: number,
  sinkLoc: t.SourceLocation | null | undefined,
  argumentIndex: number,
  ctx: TaintFindingContext,
  out: Map<string, TaintFinding>
) {
  if (!info || info.sources.size === 0) {
    return;
  }

  const sink = {
    name: sinkName,
    nodeId: sinkNodeId,
    loc: sinkLoc ?? null,
    argumentIndex,
  };

  for (const sourceId of [...info.sources].sort()) {
    const source = ctx.sources.get(sourceId);

    if (!source) {
      continue;
    }

    const key = `${sourceId}|${sinkNodeId}|${argumentIndex}`;

    if (out.has(key)) {
      continue;
    }

    out.set(key, {
      code: "tainted-flow",
      source: {
        id: source.id,
        accessPath: source.accessPath,
        nodeId: source.nodeId,
        loc: source.loc ?? null,
      },
      sink,
      trace: buildTrace(info, source, sink),
      confidence: info.unknown ? "medium" : "high",
      message: `Tainted value from ${source.accessPath} reaches sink ${sinkName}.`,
    });
  }
}

function buildTrace(
  info: TaintInfo,
  source: TaintSource,
  sink: TaintFinding["sink"]
) {
  const seen = new Set([`${source.nodeId}|${source.accessPath}|source`]);

  const propagation = info.provenance
    .filter((entry) => entry.kind !== "source")
    .filter((entry) => {
      const key = `${entry.nodeId}|${entry.accessPath}|${entry.kind}`;

      if (seen.has(key)) {
        return false;
      }

      seen.add(key);

      return true;
    })
    .sort(compareProvenance)
    .slice(0, MAX_PROVENANCE)
    .map((entry) => ({
      nodeId: entry.nodeId,
      accessPath: entry.accessPath,
      kind: "propagate" as const,
    }));

  return [
    { nodeId: source.nodeId, accessPath: source.accessPath, kind: "source" },
    ...propagation,
    { nodeId: sink.nodeId, accessPath: sink.name, kind: "sink" },
  ] satisfies TaintTraceStep[];
}

/**
 * 跨 CFG 汇总 finding，按 `(source id, sink nodeId, argumentIndex)` 去重。
 *
 */
export function dedupFindings(
  records: ReadonlyMap<object, { readonly findings: readonly TaintFinding[] }>
) {
  const all: TaintFinding[] = [];

  for (const record of records.values()) {
    all.push(...record.findings);
  }

  const seen = new Set<string>();
  const result: TaintFinding[] = [];

  for (const finding of all) {
    const key = `${finding.source.id}|${finding.sink.nodeId}|${finding.sink.argumentIndex}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(finding);
  }

  return result;
}

/**
 * 稳定排序：sink nodeId → source id → argumentIndex。
 *
 */
export function sortFindings(findings: readonly TaintFinding[]) {
  return [...findings].sort((left, right) => {
    if (left.sink.nodeId !== right.sink.nodeId) {
      return left.sink.nodeId - right.sink.nodeId;
    }

    const source = compareText(left.source.id, right.source.id);

    if (source !== 0) {
      return source;
    }

    return left.sink.argumentIndex - right.sink.argumentIndex;
  });
}
