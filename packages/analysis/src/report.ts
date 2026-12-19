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

import type { AnalysisProvenance, AnalysisState } from "./provenance.js";

/**
 * 把可能含 Map / Set / NodePath 的值转换为 JSON 安全结构。
 */
export type SerializableValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | SerializableValue[]
  | { readonly [key: string]: SerializableValue };

type ToSerializable = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- serialization is the generic runtime boundary
  value: unknown,
  seen?: WeakSet<object>,
  depth?: number
) => SerializableValue;

/** 把任意分析产物递归投影为可进入 audit / hash 的 JSON 安全值。 */
export const toSerializable: ToSerializable = (
  value,
  seen = new WeakSet<object>(),
  depth = 0
) => {
  if (value === null || value === undefined) {
    return value;
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (
    typeof value === "bigint" ||
    typeof value === "symbol" ||
    typeof value === "function"
  ) {
    return String(value);
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (depth > 12) {
    return "[depth-limit]";
  }

  if (seen.has(value)) {
    return "[circular]";
  }

  if (value instanceof Map) {
    seen.add(value);

    const entries: SerializableValue[][] = [...value.entries()].map(
      ([key, entry]) => [
        toSerializable(key, seen, depth + 1),
        toSerializable(entry, seen, depth + 1),
      ]
    );

    seen.delete(value);

    return entries;
  }

  if (value instanceof Set) {
    seen.add(value);

    const entries: SerializableValue[] = [...value].map((entry) =>
      toSerializable(entry, seen, depth + 1)
    );

    seen.delete(value);

    return entries;
  }

  if (Array.isArray(value)) {
    seen.add(value);

    const entries: SerializableValue[] = value.map((entry) =>
      toSerializable(entry, seen, depth + 1)
    );

    seen.delete(value);

    return entries;
  }

  const type = Reflect.get(value, "type");
  const loc = Reflect.get(value, "loc");
  const start = Reflect.get(value, "start");

  if (
    typeof type === "string" &&
    (loc !== undefined || start !== undefined) &&
    !isNonAstNode(value, loc)
  ) {
    // Babel AST 节点：只保留类型与位置，避免把源码或作用域写进审计。
    const startLoc =
      loc && typeof loc === "object" ? Reflect.get(loc, "start") : null;
    const line =
      startLoc && typeof startLoc === "object"
        ? (Reflect.get(startLoc, "line") ?? null)
        : null;

    return {
      type,
      line,
    };
  }

  if (
    typeof Reflect.get(value, "isProgram") === "function" ||
    typeof Reflect.get(value, "isFunction") === "function"
  ) {
    const node = Reflect.get(value, "node");
    const nodeType =
      node && typeof node === "object" ? Reflect.get(node, "type") : null;

    return { type: nodeType ?? "NodePath" };
  }

  seen.add(value);
  const output: Record<string, SerializableValue> = {};

  for (const key of Object.keys(value)) {
    if (
      key === "path" ||
      key === "node" ||
      key === "cfg" ||
      key === "references"
    ) {
      continue;
    }

    Object.defineProperty(output, key, {
      value: toSerializable(Reflect.get(value, key), seen, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  seen.delete(value);

  return output;
};

/** CPG 节点 / 普通数据对象即使带 `type` + `loc` 也不是 Babel AST。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- generic runtime guard inspects arbitrary values
function isNonAstNode(value: unknown, loc: unknown) {
  if (!value || typeof value !== "object") {
    return false;
  }

  if (typeof Reflect.get(value, "id") === "string") {
    return true;
  }

  if (!loc || typeof loc !== "object") {
    return false;
  }

  return Object.hasOwn(loc, "filename") || Object.hasOwn(loc, "identifierName");
}

/**
 * 稳定排序 findings：先按 nodeId（未知在后），再按 layer / code。
 *
 */
export interface SortableFinding {
  readonly nodeId?: number | null;
  readonly cfgId?: number | null;
  readonly layer?: string;
  readonly code?: string;
}

/** analysis report 中参与摘要的 finding 投影。 */
export interface AnalysisSummaryFinding extends SortableFinding {
  readonly layer?: string;
  readonly code?: string;
}

interface SymbolicFunctionMetric {
  readonly paths?: number;
  readonly infeasiblePaths?: number;
  readonly prunedBranches?: number;
}

interface FeedSummary {
  readonly functions: readonly object[];
  readonly findings: readonly object[];
  readonly complete?: boolean;
}

interface TaintSummary {
  readonly findings: readonly object[];
  readonly complete?: boolean;
}

interface HybridSummary {
  readonly compared: number;
  readonly corroborated: number;
  readonly abstractOnly: number;
  readonly symbolicOnly: number;
  readonly disagreements?: readonly object[];
  readonly complete: boolean;
}

interface DynamicSummary {
  readonly observations?: {
    readonly branches?: number;
    readonly taint?: number;
  } | null;
  readonly compared: number;
  readonly confirmed: number;
  readonly refined: number;
  readonly contradicted: number;
  readonly unmatched: number;
  readonly ambiguous: number;
  readonly taint?: {
    readonly corroborated?: number;
    readonly dynamicOnly?: number;
  } | null;
  readonly concolic?: {
    readonly matched?: number;
    readonly disagreements?: number;
    readonly incomplete?: number;
  } | null;
  readonly complete: boolean;
}

interface CpgSummary {
  readonly stats: {
    readonly functions: number;
    readonly cfgNodes: number;
    readonly definitions: number;
    readonly uses: number;
    readonly calls: number;
    readonly nodes: number;
    readonly edges: number;
  };
  readonly structureComplete: boolean;
  readonly callComplete: boolean;
  readonly dugComplete: boolean;
  readonly cdgComplete: boolean | null;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: readonly string[];
}

interface AnalysisSummaryInput {
  readonly analyses: readonly string[];
  readonly functions: readonly object[];
  readonly effects: {
    readonly program: readonly object[];
    readonly counts: Readonly<Record<string, number>>;
  } | null;
  readonly findings: readonly AnalysisSummaryFinding[];
  readonly limitations: readonly (string | { readonly code?: string })[];
  readonly complete: boolean;
  readonly callgraph: {
    readonly stats: {
      readonly functions: number;
      readonly calls: number;
      readonly unresolved: number;
    };
    readonly complete: boolean;
    readonly limitations: readonly string[];
  } | null;
  readonly dataflow: FeedSummary | null;
  readonly abstract: FeedSummary | null;
  readonly symbolic: {
    readonly functions: readonly SymbolicFunctionMetric[];
    readonly truncated: boolean;
    readonly complete: boolean;
  } | null;
  readonly taint: TaintSummary | null;
  readonly hybrid: HybridSummary | null;
  readonly dynamic: DynamicSummary | null;
  readonly budgets: Readonly<Record<string, number | undefined>>;
  readonly cpg?: CpgSummary | null;
  readonly state?: AnalysisState;
  readonly provenance?: AnalysisProvenance;
}

/** 按 cfg / node / layer / code 稳定排序 findings。 */
export function sortFindings<T extends SortableFinding>(
  findings: readonly T[]
) {
  return [...findings].sort((left, right) => {
    const leftCfg =
      typeof left.cfgId === "number" && Number.isInteger(left.cfgId)
        ? left.cfgId
        : Number.MAX_SAFE_INTEGER;

    const rightCfg =
      typeof right.cfgId === "number" && Number.isInteger(right.cfgId)
        ? right.cfgId
        : Number.MAX_SAFE_INTEGER;

    if (leftCfg !== rightCfg) {
      return leftCfg - rightCfg;
    }

    const leftNode =
      typeof left.nodeId === "number" && Number.isInteger(left.nodeId)
        ? left.nodeId
        : Number.MAX_SAFE_INTEGER;

    const rightNode =
      typeof right.nodeId === "number" && Number.isInteger(right.nodeId)
        ? right.nodeId
        : Number.MAX_SAFE_INTEGER;

    if (leftNode !== rightNode) {
      return leftNode - rightNode;
    }

    const leftLayer = left.layer ?? "";
    const rightLayer = right.layer ?? "";

    if (leftLayer !== rightLayer) {
      return compareText(leftLayer, rightLayer);
    }

    return compareText(left.code ?? "", right.code ?? "");
  });
}

function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/**
 * 去重并排序限制项，保证报告可重复。
 *
 * 各层历史上混用字符串与 `{code,message}` 结构；这里统一收敛为
 * 机器可读的 code，避免结构化限制被静默丢弃（complete=false 却无原因）。
 *
 */
export function uniqueSorted(
  values: Iterable<string | { readonly code?: string }>
) {
  const codes = new Set<string>();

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
export function createAnalysisSummary(report: AnalysisSummaryInput) {
  const byLayer: Record<string, number> = {};
  const byCode: Record<string, number> = {};

  for (const finding of report.findings) {
    const layer = finding.layer ?? "unknown";
    const code = finding.code ?? "unknown";
    incrementCount(byLayer, layer);
    incrementCount(byCode, code);
  }

  return {
    schemaVersion: 1,
    engine: "cj-analysis",
    complete: report.complete,
    state: report.state ?? (report.complete ? "complete" : "degraded"),
    provenance: report.provenance ?? null,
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
      byLayer: sortCounts(byLayer),
      byCode: sortCounts(byCode),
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

/** 原型安全地累加统计计数（`__proto__` / `constructor` 等键按普通自有属性处理）。 */
function incrementCount(record: Record<string, number>, key: string) {
  const current = Object.hasOwn(record, key) ? (record[key] ?? 0) : 0;

  Object.defineProperty(record, key, {
    value: current + 1,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function sortCounts(counts: Readonly<Record<string, number>>) {
  const output: Record<string, number> = {};

  for (const key of Object.keys(counts).sort(compareText)) {
    Object.defineProperty(output, key, {
      value: counts[key] ?? 0,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return output;
}

function sum<T>(
  entries: readonly T[],
  select: (entry: T) => number | undefined
) {
  return entries.reduce((total, entry) => total + (select(entry) ?? 0), 0);
}
