import { evalExpr } from "./taint-flow.js";
import {
  SINK_ARGUMENTS,
  WRITE_ONLY_SINKS,
  calleeIdentity,
  firstMatch,
} from "./taint-spec.js";
import {
  MAX_PROVENANCE,
  compareProvenance,
  compareText,
} from "./taint-state.js";

/**
 * sink 检测与 finding 构造。
 *
 * MECE 定位：本模块只把已收敛的污点状态解释成“source → sink”发现项，并
 * 负责去重与稳定排序；不改变状态、不做传播。
 *
 * @typedef {import("./taint-state.js").TaintInfo} TaintInfo
 */

/** CFG 可达节点集合；CFG 未提供时退化为全部节点。 */
export function reachableIds(cfg) {
  if (cfg.reachable instanceof Set && cfg.reachable.size > 0) {
    return cfg.reachable;
  }

  return new Set(cfg.nodes.map((node) => node.id));
}

/**
 * 从一张 CFG 的收敛状态中收集 finding。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {object} refs 引用索引
 * @param {object} ctx 分析上下文
 * @param {{ inStates: Map<number, Map<string, TaintInfo>> }} solved
 * @param {Map<string, object>} out 以 `source|node|arg` 为键的去重表
 */
export function collectFindings(cfg, refs, ctx, solved, out) {
  const reachable = reachableIds(cfg);

  for (const call of refs.calls) {
    if (!reachable.has(call.nodeId) || !call.path?.node) {
      continue;
    }

    const callee = calleeIdentity(call.path.get("callee"), ctx.table);

    if (
      firstMatch(
        ctx.spec.sanitizers,
        callee.accessPath,
        callee.name,
        ctx.spec.patternsArePrefixes
      )
    ) {
      continue;
    }

    const sinkPattern = firstMatch(
      ctx.spec.sinks,
      callee.accessPath,
      callee.name,
      ctx.spec.patternsArePrefixes
    );

    if (!sinkPattern || WRITE_ONLY_SINKS.has(sinkPattern)) {
      continue;
    }

    ctx.currentNodeId = call.nodeId;
    ctx.currentLoc = call.loc;
    // 求值实参可能包含赋值副作用；报告阶段不得修改已收敛状态。
    const state = new Map(solved.inStates.get(call.nodeId) ?? []);
    const argumentPaths = call.path.get("arguments") ?? [];

    const indices =
      SINK_ARGUMENTS.get(sinkPattern) ?? argumentPaths.map((_, index) => index);

    for (const index of indices) {
      const argument = argumentPaths[index];

      if (!argument?.node) {
        continue;
      }

      const target =
        argument.node.type === "SpreadElement"
          ? argument.get("argument")
          : argument;

      const info = evalExpr(target, state, ctx);
      emitFindings(info, sinkPattern, call.nodeId, call.loc, index, ctx, out);
    }
  }

  for (const write of refs.writes) {
    if (!reachable.has(write.nodeId) || !write.accessPath?.includes(".")) {
      continue;
    }

    const pattern = firstMatch(
      ctx.spec.sinks,
      write.accessPath,
      write.name,
      ctx.spec.patternsArePrefixes
    );

    if (!pattern) {
      continue;
    }

    const leftPath = write.path;
    const parent = leftPath?.parentPath;

    if (!parent?.isAssignmentExpression?.() || leftPath.key !== "left") {
      continue;
    }

    ctx.currentNodeId = write.nodeId;
    ctx.currentLoc = write.loc;
    const state = new Map(solved.inStates.get(write.nodeId) ?? []);
    const info = evalExpr(parent.get("right"), state, ctx);
    emitFindings(info, pattern, write.nodeId, write.loc, 0, ctx, out);
  }
}

function emitFindings(
  info,
  sinkName,
  sinkNodeId,
  sinkLoc,
  argumentIndex,
  ctx,
  out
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

function buildTrace(info, source, sink) {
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
      kind: "propagate",
    }));

  return [
    { nodeId: source.nodeId, accessPath: source.accessPath, kind: "source" },
    ...propagation,
    { nodeId: sink.nodeId, accessPath: sink.name, kind: "sink" },
  ];
}

/**
 * 跨 CFG 汇总 finding，按 `(source id, sink nodeId, argumentIndex)` 去重。
 *
 * @param {Map<object, { findings: object[] }>} records
 * @returns {object[]}
 */
export function dedupFindings(records) {
  const all = [];

  for (const record of records.values()) {
    all.push(...record.findings);
  }

  const seen = new Set();
  const result = [];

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
 * @param {object[]} findings
 * @returns {object[]}
 */
export function sortFindings(findings) {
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
