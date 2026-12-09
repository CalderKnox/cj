import * as t from "@babel/types";

import { createStats } from "../../../model/stats.js";
import { recordVerdict } from "../../analysis/indirect-shared.js";
import { factoryRefusal } from "../factory-graph.js";
import { analyzeWebpackProgram } from "./analyze.js";
import {
  MARKER_NAMES,
  PLUGIN_NAME,
  WEBPACK_KIND,
  WEBPACK_PASS,
} from "./constants.js";
import { recordReject } from "./decisions.js";
import { buildUnpacked } from "./emit.js";

/**
 * 构造 webpack unpacking pass。
 *
 * @param {{
 *   stats?: ReturnType<typeof createStats>,
 *   sourceHash?: string,
 * }} [options]
 * @returns {{
 *   name: string,
 *   visitor: { Program: { exit(programPath: import("@babel/traverse").NodePath): void } },
 * }}
 */
export function webpackPass({ stats, sourceHash } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: PLUGIN_NAME,
    visitor: {
      Program: {
        exit(programPath) {
          runWebpackPass(programPath, decisionStats, { sourceHash });
        },
      },
    },
  };
}

/**
 * 在给定 Program 路径上运行一次。拆出便于直接测试与后续接线。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {ReturnType<typeof createStats>} stats
 * @param {{ sourceHash?: string }} [options]
 * @returns {void}
 */
export function runWebpackPass(programPath, stats, { sourceHash } = {}) {
  if (!programPath?.node) {
    return;
  }

  programPath.scope.crawl();

  const candidates = findCandidates(programPath);

  if (candidates.length === 0) {
    return;
  }

  const primary = candidates[0];
  const candidate = buildCandidate(primary);

  if (candidates.length > 1) {
    recordReject(
      stats,
      candidate,
      factoryRefusal(
        "unsupported-wrapper",
        "multiple-wrappers",
        "检测到多个 webpack wrapper 候选"
      )
    );
    return;
  }

  let analysis;

  try {
    analysis = analyzeWebpackProgram(programPath, primary.statementPath);
  } catch {
    recordReject(
      stats,
      candidate,
      factoryRefusal("resolver", "resolver-threw", "webpack 分析抛出异常")
    );
    return;
  }

  if (!analysis.ok) {
    recordReject(stats, candidate, analysis);
    return;
  }

  let built;

  try {
    built = buildUnpacked(programPath, analysis);
  } catch {
    recordReject(
      stats,
      candidate,
      factoryRefusal("resolver", "build-threw", "webpack 解包构建抛出异常")
    );
    return;
  }

  if (!built.ok) {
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
function findCandidates(programPath) {
  const candidates = [];

  programPath.get("body").forEach((statementPath, ordinal) => {
    if (containsMarker(statementPath.node)) {
      candidates.push({ statementPath, ordinal });
    }
  });

  return candidates;
}

function containsMarker(node) {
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

function buildCandidate(entry) {
  const node = entry.statementPath.node;
  const hasSpan = Number.isInteger(node.start) && Number.isInteger(node.end);

  return {
    nodeType: node.type,
    start: hasSpan ? node.start : null,
    end: hasSpan ? node.end : null,
    ordinal: entry.ordinal,
    callPath: entry.statementPath,
    statementPath: entry.statementPath,
  };
}
