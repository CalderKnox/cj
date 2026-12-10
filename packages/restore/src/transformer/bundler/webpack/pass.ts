import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { createStats } from "../../../model/stats.js";
import type { TransformStats } from "../../../model/stats.js";
import { recordVerdict } from "../../analysis/indirect-shared.js";
import { factoryRefusal } from "../factory-graph.js";
import { analyzeWebpackProgram } from "./analyze.js";
import {
  MARKER_NAMES,
  PLUGIN_NAME,
  WEBPACK_KIND,
  WEBPACK_PASS,
} from "./constants.js";
import type { JsonObject } from "./constants.js";
import { recordReject } from "./decisions.js";
import type { WebpackRefusal } from "./decisions.js";
import { buildUnpacked } from "./emit.js";
import type { WebpackAnalysis } from "./emit.js";

interface WebpackCandidateEntry {
  readonly statementPath: NodePath<t.Statement>;
  readonly ordinal: number;
}

interface WebpackPassOptions {
  readonly stats?: TransformStats;
  readonly sourceHash?: string;
}

type WebpackAnalysisResult =
  | (WebpackRefusal & { readonly ok: false })
  | (WebpackAnalysis & { readonly ok: true });

interface WebpackBuiltResult {
  readonly ok: true;
  readonly statements: t.Statement[];
  readonly evidence: JsonObject;
}

/**
 * 构造 webpack unpacking pass。
 *
 */
export function webpackPass({ stats, sourceHash }: WebpackPassOptions = {}) {
  const decisionStats = stats ?? createStats();

  const plugin: PluginObject = {
    name: PLUGIN_NAME,
    visitor: {
      Program: {
        exit(programPath) {
          runWebpackPass(programPath, decisionStats, { sourceHash });
        },
      },
    },
  };

  return plugin;
}

/**
 * 在给定 Program 路径上运行一次。拆出便于直接测试与后续接线。
 *
 */
export function runWebpackPass(
  programPath: NodePath<t.Program>,
  stats: TransformStats,
  { sourceHash }: Pick<WebpackPassOptions, "sourceHash"> = {}
) {
  if (!programPath?.node) {
    return;
  }

  programPath.scope.crawl();

  const candidates = findCandidates(programPath);

  if (candidates.length === 0) {
    return;
  }

  const primary = candidates[0];

  if (!primary) {
    return;
  }

  const candidate = buildCandidate(primary);

  if (candidates.length > 1) {
    recordReject(
      stats,
      candidate,
      webpackRefusal(
        "unsupported-wrapper",
        "multiple-wrappers",
        "检测到多个 webpack wrapper 候选"
      )
    );
    return;
  }

  let analysis: WebpackAnalysisResult | undefined;

  try {
    // SAFETY: analyzer output is either a refusal or an accepted webpack analysis.
    analysis = analyzeWebpackProgram(
      programPath,
      primary.statementPath
    ) as WebpackAnalysisResult;
  } catch {
    recordReject(
      stats,
      candidate,
      webpackRefusal("resolver", "resolver-threw", "webpack 分析抛出异常")
    );
    return;
  }

  if (!analysis?.ok) {
    if (!analysis) {
      return;
    }

    recordReject(stats, candidate, analysis);
    return;
  }

  let built:
    | WebpackBuiltResult
    | (WebpackRefusal & { readonly ok: false })
    | undefined;

  try {
    // SAFETY: buildUnpacked() returns this discriminated build/refusal result.
    built = buildUnpacked(programPath, analysis) as
      | WebpackBuiltResult
      | (WebpackRefusal & { readonly ok: false });
  } catch {
    recordReject(
      stats,
      candidate,
      webpackRefusal("resolver", "build-threw", "webpack 解包构建抛出异常")
    );
    return;
  }

  if (!built?.ok) {
    if (!built) {
      return;
    }

    recordReject(stats, candidate, built);
    return;
  }

  recordVerdict(stats, candidate, {
    pass: WEBPACK_PASS,
    kind: WEBPACK_KIND,
    verdict: "accept",
    check: "static-factory-graph",
    code: "unpacked",
    evidence: {
      ...built.evidence,
      ...(typeof sourceHash === "string" && sourceHash.length > 0
        ? { snapshot: `source:${sourceHash}` }
        : {}),
    },
  });

  primary.statementPath.replaceWithMultiple(built.statements);
}

/**
 * 收集包含 webpack marker 的 Program 顶层语句候选。
 * 没有 marker 时返回空数组——非 webpack 输入完全不动。
 */
function findCandidates(programPath: NodePath<t.Program>) {
  const candidates: WebpackCandidateEntry[] = [];

  programPath.get("body").forEach((statementPath, ordinal) => {
    if (containsMarker(statementPath.node)) {
      candidates.push({ statementPath, ordinal });
    }
  });

  return candidates;
}

function containsMarker(node: t.Node) {
  let found = false;

  t.traverseFast(node, (child) => {
    if (found) {
      return;
    }

    if (t.isIdentifier(child) && MARKER_NAMES.has(child.name)) {
      found = true;
    }
  });

  return found;
}

function buildCandidate(entry: WebpackCandidateEntry) {
  const node = entry.statementPath.node;
  const start = node.start;
  const end = node.end;
  const hasSpan =
    typeof start === "number" &&
    typeof end === "number" &&
    Number.isInteger(start) &&
    Number.isInteger(end);

  return {
    nodeType: node.type,
    start: hasSpan ? start : null,
    end: hasSpan ? end : null,
    ordinal: entry.ordinal,
    callPath: entry.statementPath,
    statementPath: entry.statementPath,
  };
}

function webpackRefusal(...args: Parameters<typeof factoryRefusal>) {
  // SAFETY: factoryRefusal() only accepts JSON-compatible evidence objects.
  return factoryRefusal(...args);
}
