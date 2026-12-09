import { recordDecision, refuse } from "../../../model/stats.js";
import { analyzeBrowserifyBundle } from "./analysis.js";
import {
  BROWSERIFY_BUNDLE_KIND,
  BROWSERIFY_MODULE_KIND,
  BROWSERIFY_PASS,
} from "./constants.js";
import { applyBrowserifyUnpack } from "./emit.js";

/** Browserify pass 入口、裁决记录与 P3-J 注册包装。 */

/**
 * 运行 pass：命中候选即记录裁决；成功时应用变换并返回内部绑定计划。
 *
 * `stats` 为 `createStats()` 产物；未命中候选时不写任何 decision，也不改变 AST。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {ReturnType<import("../../../model/stats.js").createStats>} stats
 * @returns {object & { changed?: boolean }}
 */
function runBrowserifyUnpack(programPath, stats) {
  const analysis = analyzeBrowserifyBundle(programPath);

  if (!analysis.candidate) {
    return analysis;
  }

  if (!analysis.ok) {
    refuse(stats, analysis.code, "meta", analysis.reason);
    recordBundleDecision(
      stats,
      analysis,
      "reject",
      analysis.check,
      analysis.code
    );

    return analysis;
  }

  recordBundleDecision(stats, analysis, "accept", "static-module-graph", null);

  for (let index = 0; index < analysis.modules.length; index++) {
    const module = analysis.modules[index];

    recordDecision(stats, {
      pass: BROWSERIFY_PASS,
      kind: BROWSERIFY_MODULE_KIND,
      nodeType: "FunctionExpression",
      ...anchorFor(module.start, module.end, index + 1, `module[${module.id}]`),
      ordinal: index + 1,
      verdict: "accept",
      check: "static-factory",
      code: null,
    });
  }

  const changed = applyBrowserifyUnpack(programPath, analysis);

  return { ...analysis, changed };
}

function recordBundleDecision(stats, analysis, verdict, check, code) {
  const hasSpan =
    Number.isFinite(analysis.callStart) && Number.isFinite(analysis.callEnd);

  recordDecision(stats, {
    pass: BROWSERIFY_PASS,
    kind: BROWSERIFY_BUNDLE_KIND,
    nodeType: analysis.callNodeType,
    ...(hasSpan
      ? { start: analysis.callStart, end: analysis.callEnd }
      : { start: null, end: null, path: analysis.callPath ?? "Program" }),
    ordinal: 0,
    verdict,
    check,
    code,
  });
}

function anchorFor(start, end, ordinal, path) {
  if (Number.isFinite(start) && Number.isFinite(end)) {
    return { start, end };
  }

  return { start: null, end: null, path: `${path}[${ordinal}]` };
}

/**
 * 独立 Babel pass 包装，供 P3-J 统一注册使用；本任务不注册。
 *
 * @param {ReturnType<import("../../../model/stats.js").createStats>} stats
 */
function browserifyUnpackPass(stats) {
  return {
    name: "rebuild-browserify",
    visitor: {
      Program: {
        exit(programPath) {
          runBrowserifyUnpack(programPath, stats);
        },
      },
    },
  };
}

export { runBrowserifyUnpack, browserifyUnpackPass };
