/**
 * 分析报告的稳定化与摘要。
 *
 * 报告可能包含 Map / Set / Babel Node / NodePath。审计与哈希只接受
 * 纯 JSON 结构，因此这里提供：
 * - `toSerializable()`：剥离 NodePath / AST / 循环引用；
 * - `sortFindings()`：按 (nodeId, layer, code) 稳定排序；
 * - `createAnalysisSummary()`：给 `rebuildBundle().audit.analysis` 用的压缩摘要。
 *
 * 摘要**不参与** pass 的删除决定，只作为可审计证据。
 */

/**
 * 把可能含 Map / Set / NodePath 的值转换为 JSON 安全结构。
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth]
 * @returns {unknown}
 */
export function toSerializable(value, seen = new WeakSet(), depth = 0) {
  if (value == null) {
    return value;
  }

  if (typeof value !== "object") {
    return typeof value === "bigint" ? String(value) : value;
  }

  if (depth > 12) {
    return "[depth-limit]";
  }

  if (seen.has(value)) {
    return "[circular]";
  }

  if (value instanceof Map) {
    seen.add(value);

    const entries = [...value.entries()].map(([key, entry]) => [
      toSerializable(key, seen, depth + 1),
      toSerializable(entry, seen, depth + 1),
    ]);

    seen.delete(value);

    return entries;
  }

  if (value instanceof Set) {
    seen.add(value);

    const entries = [...value].map((entry) =>
      toSerializable(entry, seen, depth + 1)
    );

    seen.delete(value);

    return entries;
  }

  if (Array.isArray(value)) {
    seen.add(value);

    const entries = value.map((entry) =>
      toSerializable(entry, seen, depth + 1)
    );

    seen.delete(value);

    return entries;
  }

  if (value.type && (value.loc !== undefined || value.start !== undefined)) {
    // Babel AST 节点：只保留类型与位置，避免把源码或作用域写进审计。
    return {
      type: value.type,
      line: value.loc?.start?.line ?? null,
    };
  }

  if (
    typeof value.isProgram === "function" ||
    typeof value.isFunction === "function"
  ) {
    return { type: value.node?.type ?? "NodePath" };
  }

  seen.add(value);
  const output = {};

  for (const key of Object.keys(value)) {
    if (
      key === "path" ||
      key === "node" ||
      key === "cfg" ||
      key === "references"
    ) {
      continue;
    }

    output[key] = toSerializable(value[key], seen, depth + 1);
  }

  seen.delete(value);

  return output;
}

/**
 * 稳定排序 findings：先按 nodeId（未知在后），再按 layer / code。
 *
 * @template {{ nodeId?: number | null, layer?: string, code?: string }} T
 * @param {T[]} findings
 * @returns {T[]}
 */
export function sortFindings(findings) {
  return [...findings].sort((left, right) => {
    const leftCfg = Number.isInteger(left.cfgId)
      ? left.cfgId
      : Number.MAX_SAFE_INTEGER;

    const rightCfg = Number.isInteger(right.cfgId)
      ? right.cfgId
      : Number.MAX_SAFE_INTEGER;

    if (leftCfg !== rightCfg) {
      return leftCfg - rightCfg;
    }

    const leftNode = Number.isInteger(left.nodeId)
      ? left.nodeId
      : Number.MAX_SAFE_INTEGER;

    const rightNode = Number.isInteger(right.nodeId)
      ? right.nodeId
      : Number.MAX_SAFE_INTEGER;

    if (leftNode !== rightNode) {
      return leftNode - rightNode;
    }

    const leftLayer = left.layer ?? "";
    const rightLayer = right.layer ?? "";

    if (leftLayer !== rightLayer) {
      return leftLayer.localeCompare(rightLayer);
    }

    return (left.code ?? "").localeCompare(right.code ?? "");
  });
}

/**
 * 去重并排序限制项，保证报告可重复。
 *
 * 各层历史上混用字符串与 `{code,message}` 结构；这里统一收敛为
 * 机器可读的 code，避免结构化限制被静默丢弃（complete=false 却无原因）。
 *
 * @param {Iterable<string | { code?: string }>} values
 * @returns {string[]}
 */
export function uniqueSorted(values) {
  const codes = new Set();

  for (const value of values) {
    if (typeof value === "string") {
      codes.add(value);
    } else if (value && typeof value.code === "string") {
      codes.add(value.code);
    }
  }

  return [...codes].sort();
}

/**
 * 生成给审计使用的压缩摘要。
 *
 * @param {{
 *   analyses: string[],
 *   functions: object[],
 *   effects: { program: object[], counts: Record<string, number> },
 *   findings: object[],
 *   limitations: string[],
 *   complete: boolean,
 *   callgraph: object | null,
 *   dataflow: { functions: object[], findings: object[] } | null,
 *   abstract: { functions: object[], findings: object[] } | null,
 *   symbolic: { functions: object[], truncated: boolean } | null,
 *   taint: { findings: object[] } | null,
 *   hybrid: { compared: number, corroborated: number, agreements?: number } | null,
 *   budgets: object,
 *   cpg?: object | null,
 * }} report
 */
export function createAnalysisSummary(report) {
  const byLayer = {};
  const byCode = {};

  for (const finding of report.findings) {
    const layer = finding.layer ?? "unknown";
    const code = finding.code ?? "unknown";
    byLayer[layer] = (byLayer[layer] ?? 0) + 1;
    byCode[code] = (byCode[code] ?? 0) + 1;
  }

  return {
    schemaVersion: 1,
    engine: "cj-analysis",
    complete: report.complete,
    analyses: [...report.analyses],
    functions: report.functions.length,
    effects: report.effects
      ? {
          total: report.effects.program.length,
          counts: { ...report.effects.counts },
        }
      : null,
    findings: {
      total: report.findings.length,
      byLayer,
      byCode,
    },
    callgraph: report.callgraph
      ? {
          functions: report.callgraph.stats.functions,
          calls: report.callgraph.stats.calls,
          unresolved: report.callgraph.stats.unresolved,
          complete: report.callgraph.complete,
          limitations: report.callgraph.limitations,
        }
      : null,
    dataflow: report.dataflow
      ? {
          functions: report.dataflow.functions.length,
          findings: report.dataflow.findings.length,
          complete: report.dataflow.complete,
        }
      : null,
    abstract: report.abstract
      ? {
          functions: report.abstract.functions.length,
          findings: report.abstract.findings.length,
          complete: report.abstract.complete,
        }
      : null,
    symbolic: report.symbolic
      ? {
          functions: report.symbolic.functions.length,
          paths: sum(report.symbolic.functions, (entry) => entry.paths),
          infeasiblePaths: sum(
            report.symbolic.functions,
            (entry) => entry.infeasiblePaths
          ),
          prunedBranches: sum(
            report.symbolic.functions,
            (entry) => entry.prunedBranches
          ),
          truncated: report.symbolic.truncated,
          complete: report.symbolic.complete,
        }
      : null,
    taint: report.taint
      ? {
          findings: report.taint.findings.length,
          complete: report.taint.complete,
        }
      : null,
    hybrid: report.hybrid
      ? {
          compared: report.hybrid.compared,
          corroborated: report.hybrid.corroborated,
          abstractOnly: report.hybrid.abstractOnly,
          symbolicOnly: report.hybrid.symbolicOnly,
          disagreements: report.hybrid.disagreements?.length ?? 0,
          complete: report.hybrid.complete,
        }
      : null,
    dynamic: report.dynamic
      ? {
          branches: report.dynamic.observations?.branches ?? 0,
          taint: report.dynamic.observations?.taint ?? 0,
          compared: report.dynamic.compared,
          confirmed: report.dynamic.confirmed,
          refined: report.dynamic.refined,
          contradicted: report.dynamic.contradicted,
          unmatched: report.dynamic.unmatched,
          ambiguous: report.dynamic.ambiguous,
          taintCorroborated: report.dynamic.taint?.corroborated ?? 0,
          taintDynamicOnly: report.dynamic.taint?.dynamicOnly ?? 0,
          concolicMatched: report.dynamic.concolic?.matched ?? 0,
          concolicDisagreements: report.dynamic.concolic?.disagreements ?? 0,
          concolicIncomplete: report.dynamic.concolic?.incomplete ?? 0,
          complete: report.dynamic.complete,
        }
      : null,
    ...(report.cpg
      ? {
          cpg: {
            functions: report.cpg.stats.functions,
            cfgNodes: report.cpg.stats.cfgNodes,
            definitions: report.cpg.stats.definitions,
            uses: report.cpg.stats.uses,
            calls: report.cpg.stats.calls,
            nodes: report.cpg.stats.nodes,
            edges: report.cpg.stats.edges,
            structureComplete: report.cpg.structureComplete,
            callComplete: report.cpg.callComplete,
            dugComplete: report.cpg.dugComplete,
            cdgComplete: report.cpg.cdgComplete,
            complete: report.cpg.complete,
            truncated: report.cpg.truncated,
            limitations: report.cpg.limitations,
          },
        }
      : {}),
    limitations: uniqueSorted(report.limitations),
    budgets: { ...report.budgets },
  };
}

function sum(entries, select) {
  return entries.reduce((total, entry) => total + (select(entry) ?? 0), 0);
}
