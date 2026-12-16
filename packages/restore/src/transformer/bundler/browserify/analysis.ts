import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { decisionPath } from "../../analysis/indirect-shared.js";
import {
  collectUsedNames,
  countNodes,
  isLiteralModuleId,
  staticModuleKey,
  walk,
} from "./ast.js";
import { BROWSERIFY_LIMITS, HOST_MODULES } from "./constants.js";
import { makeInternalBindingNames } from "./emit.js";
import { analyzeFactory, hasBrowserifyParams } from "./guards.js";
import { matchShim } from "./shim.js";
import type {
  BrowserifyAnalysis,
  BrowserifyEdge,
  BrowserifyModule,
  BrowserifyRequireEdge,
} from "./types.js";

/** Browserify 候选识别、envelope 分类与静态模块表解析。 */

type BrowserifyEnvelope =
  | "bare-expression"
  | "nested"
  | "top-level-binding"
  | "top-level-write"
  | "wrapped-bundle";

interface AnalyzedBrowserifyModule extends BrowserifyModule {
  readonly edges: readonly BrowserifyRequireEdge[];
}

function emptyResult() {
  const result: BrowserifyAnalysis = {
    candidate: false,
    ok: false,
    reason: null,
    check: null,
    code: null,
    modules: [],
    edges: [],
    entry: null,
    internalBindings: [],
    callStart: null,
    callEnd: null,
    callPath: null,
    callNodeType: "Program",
    entryNode: null,
    shimNode: null,
    modulesNode: null,
    names: null,
  };

  return result;
}

function rejectResult(
  base: BrowserifyAnalysis,
  check: string,
  code: string,
  reason: string
) {
  const result: BrowserifyAnalysis = {
    ...base,
    ok: false,
    check,
    code,
    reason,
  };

  return result;
}

/**
 * 只读分析：判断输入是否为候选 Browserify 产物，并构建静态模块图。
 *
 * 纯函数：不修改 AST，也不写 decision log。调用方可用它做探针 / 证据；
 * `runBrowserifyUnpack` 在 `ok === true` 时才应用变换。
 *
 */
function analyzeBrowserifyBundle(
  programPath: NodePath<t.Program> | null | undefined
) {
  const base = emptyResult();

  if (!programPath?.isProgram()) {
    return base;
  }

  const candidates: NodePath<t.CallExpression>[] = [];

  programPath.traverse({
    CallExpression(path) {
      if (!isTopLevelCall(path)) {
        return;
      }

      if (looksLikeBrowserifyCall(path)) {
        candidates.push(path);
      }
    },
  });

  // 没有候选形态：静默 no-op，保持既有输出完全不变。
  if (candidates.length === 0) {
    return base;
  }

  const firstCandidate = candidates[0];

  if (!firstCandidate) {
    return base;
  }

  const candidate: BrowserifyAnalysis = {
    ...base,
    candidate: true,
    callNodeType: "CallExpression",
  };

  if (
    programPath.node.sourceType === "module" ||
    hasModuleSyntax(programPath)
  ) {
    return withCall(
      rejectResult(
        candidate,
        "script-only",
        "esm-source",
        "ESM 输入在封闭 quickjs script 路径上不可执行"
      ),
      firstCandidate
    );
  }

  if (candidates.length > 1) {
    return rejectResult(
      candidate,
      "browserify-envelope",
      "multiple-bundles",
      "顶层存在多个 Browserify 候选调用"
    );
  }

  const callPath = firstCandidate;
  const envelope = classifyEnvelope(callPath);

  if (envelope === "top-level-binding" || envelope === "top-level-write") {
    return withCall(
      rejectResult(
        candidate,
        "global-property",
        envelope === "top-level-binding" ? "top-level-var" : "top-level-write",
        "解包会删除顶层 var / 赋值并改变全局自有可枚举属性"
      ),
      callPath
    );
  }

  if (envelope !== "bare-expression") {
    return withCall(
      rejectResult(
        candidate,
        "browserify-envelope",
        "wrapped-bundle",
        "Bundle 调用不是 Program 顶层的裸表达式语句"
      ),
      callPath
    );
  }

  if (programPath.node.body.length !== 1) {
    return withCall(
      rejectResult(
        candidate,
        "program-shape",
        "multiple-top-level-statements",
        "受限子集只接受单个顶层 bundle 表达式"
      ),
      callPath
    );
  }

  const analyzed = analyzeBundleCall(callPath, programPath, candidate);

  return withCall(analyzed, callPath);
}

function withCall(
  result: BrowserifyAnalysis,
  callPath: NodePath<t.CallExpression>
) {
  const { node } = callPath;

  const resolved: BrowserifyAnalysis = {
    ...result,
    callStart: finitePosition(node.start),
    callEnd: finitePosition(node.end),
    callPath: decisionPath(callPath),
  };

  return resolved;
}

function finitePosition(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isTopLevelCall(path: NodePath<t.CallExpression>) {
  const statement = path.getStatementParent();

  return Boolean(statement?.parentPath?.isProgram());
}

/**
 * 只接受“IIFE + 模块表 + 字面量 entry”这一窄形态；用于避免把任意顶层
 * IIFE 误判为 Browserify 产物。真正的结构校验在 `analyzeBundleCall`。
 */
function looksLikeBrowserifyCall(path: NodePath<t.CallExpression>) {
  const { node } = path;

  if (!t.isFunctionExpression(node.callee)) {
    return false;
  }

  if (node.callee.params.length !== 2 || node.arguments.length !== 2) {
    return false;
  }

  const [map, entry] = node.arguments;

  if (!map || !t.isObjectExpression(map)) {
    return false;
  }

  if (!isLiteralModuleId(entry)) {
    return false;
  }

  const hasFactory = map.properties.some((property) => {
    if (!t.isObjectProperty(property)) {
      return false;
    }

    const value = property.value;

    return (
      t.isFunctionExpression(value) &&
      value.params.some(
        (param) => t.isIdentifier(param) && param.name === "require"
      )
    );
  });

  if (hasFactory) {
    return true;
  }

  return shimReferencesRequire(node.callee);
}

function shimReferencesRequire(fn: t.FunctionExpression) {
  let found = false;

  walk(fn.body, (node) => {
    if (found) {
      return;
    }

    if (t.isIdentifier(node, { name: "require" })) {
      found = true;
    }
  });

  return found;
}

const classifyEnvelope: (
  callPath: NodePath<t.CallExpression>
) => BrowserifyEnvelope = (callPath) => {
  const parent = callPath.parentPath;

  if (!parent) {
    return "nested";
  }

  if (parent.isExpressionStatement()) {
    return "bare-expression";
  }

  if (parent.isVariableDeclarator()) {
    return "top-level-binding";
  }

  if (parent.isAssignmentExpression()) {
    return "top-level-write";
  }

  return "wrapped-bundle";
};

function analyzeBundleCall(
  callPath: NodePath<t.CallExpression>,
  programPath: NodePath<t.Program>,
  candidate: BrowserifyAnalysis
) {
  const { callee, arguments: args } = callPath.node;

  if (!t.isFunctionExpression(callee)) {
    return rejectResult(
      candidate,
      "browserify-shim",
      "shape",
      "bundle callee 不是 function"
    );
  }

  const shim = matchShim(callee);

  if (!shim.ok) {
    return rejectResult(candidate, "browserify-shim", shim.code, shim.reason);
  }

  const [mapNode, entryNode] = args;

  if (!mapNode || !t.isObjectExpression(mapNode)) {
    return rejectResult(
      candidate,
      "static-module-map",
      "map-shape",
      "模块表必须是对象表达式"
    );
  }

  if (!isLiteralModuleId(entryNode)) {
    return rejectResult(
      candidate,
      "browserify-envelope",
      "unsupported-entry",
      "entry 必须是字符串或数字字面量"
    );
  }

  const modules: AnalyzedBrowserifyModule[] = [];
  const moduleIds = new Set<string>();
  const seenIds = new Set<string>();
  const mapPathCandidate = callPath.get("arguments.0");

  if (
    Array.isArray(mapPathCandidate) ||
    !mapPathCandidate.isObjectExpression()
  ) {
    return rejectResult(
      candidate,
      "static-module-map",
      "map-path",
      "无法解析模块表路径"
    );
  }

  const mapPath = mapPathCandidate;

  if (mapNode.properties.length > BROWSERIFY_LIMITS.maxModules) {
    return rejectResult(
      candidate,
      "within-budget",
      "module-budget",
      `模块数量超过预算 ${BROWSERIFY_LIMITS.maxModules}`
    );
  }

  programPath.scope.crawl();

  for (const property of mapNode.properties) {
    if (!t.isObjectProperty(property)) {
      continue;
    }

    const id = staticModuleKey(property);

    if (id !== null) {
      moduleIds.add(id);
    }
  }

  for (let index = 0; index < mapNode.properties.length; index++) {
    const property = mapNode.properties[index];

    if (!property) {
      return rejectResult(
        candidate,
        "static-module-map",
        "missing-property",
        "模块表属性索引不连续"
      );
    }

    if (!t.isObjectProperty(property)) {
      return rejectResult(
        candidate,
        "static-module-map",
        t.isSpreadElement(property) ? "map-spread" : "map-method",
        "模块表只能包含普通属性"
      );
    }

    const id = staticModuleKey(property);

    if (id === null) {
      return rejectResult(
        candidate,
        "static-module-map",
        "dynamic-map-key",
        "模块表的键必须是静态字符串 / 数字字面量"
      );
    }

    if (Object.hasOwn(Object.prototype, id)) {
      return rejectResult(
        candidate,
        "static-module-map",
        "proto-key",
        "模块表不允许原型链键"
      );
    }

    if (seenIds.has(id)) {
      return rejectResult(
        candidate,
        "static-module-map",
        "duplicate-module-id",
        `模块表存在重复 id: ${id}`
      );
    }

    seenIds.add(id);

    const factoryNode = property.value;

    if (!t.isFunctionExpression(factoryNode)) {
      return rejectResult(
        candidate,
        "static-module-map",
        "non-function-module",
        `模块 ${id} 的值不是 function 表达式`
      );
    }

    if (!hasBrowserifyParams(factoryNode)) {
      return rejectResult(
        candidate,
        "factory-signature",
        "params",
        `模块 ${id} 必须使用 (require, module, exports) 参数`
      );
    }

    const factoryPathCandidate = mapPath.get(`properties.${index}.value`);

    if (
      Array.isArray(factoryPathCandidate) ||
      !factoryPathCandidate.isFunctionExpression()
    ) {
      return rejectResult(
        candidate,
        "factory-signature",
        "path",
        `无法解析模块 ${id}`
      );
    }

    const factoryResult = analyzeFactory({
      id,
      factoryPath: factoryPathCandidate,
      moduleIds,
    });

    if (!factoryResult.ok) {
      return rejectResult(
        candidate,
        factoryResult.check,
        factoryResult.code,
        factoryResult.reason
      );
    }

    modules.push({
      id,
      factoryNode,
      start:
        finitePosition(property.start) ?? finitePosition(factoryNode.start),
      end: finitePosition(property.end) ?? finitePosition(factoryNode.end),
      edges: factoryResult.edges,
    });
  }

  const edges: BrowserifyEdge[] = modules.flatMap((module) =>
    module.edges.map((edge) => ({ ...edge, from: module.id }))
  );

  if (edges.length > BROWSERIFY_LIMITS.maxRequireEdges) {
    return rejectResult(
      candidate,
      "within-budget",
      "edge-budget",
      `require 边数量超过预算 ${BROWSERIFY_LIMITS.maxRequireEdges}`
    );
  }

  let nodeCount = 0;

  for (const module of modules) {
    nodeCount += countNodes(module.factoryNode);

    if (nodeCount > BROWSERIFY_LIMITS.maxFactoryNodes) {
      return rejectResult(
        candidate,
        "within-budget",
        "size-budget",
        `模块体节点数超过预算 ${BROWSERIFY_LIMITS.maxFactoryNodes}`
      );
    }
  }

  const entry = String(entryNode.value);

  if (!moduleIds.has(entry)) {
    return rejectResult(
      candidate,
      "module-graph",
      HOST_MODULES.has(entry) ? "host-module" : "external-module",
      `entry "${entry}" 不在静态模块表中`
    );
  }

  const usedNames = collectUsedNames(programPath.node);
  const names = makeInternalBindingNames(usedNames, modules.length);

  const analysis: BrowserifyAnalysis = {
    ...candidate,
    ok: true,
    reason: null,
    check: "static-module-graph",
    code: null,
    modules: modules.map((module) => ({
      id: module.id,
      factoryNode: module.factoryNode,
      start: module.start,
      end: module.end,
    })),
    edges,
    entry,
    entryNode,
    shimNode: callee,
    modulesNode: mapNode,
    internalBindings: names.all,
    names,
  };

  return analysis;
}

function hasModuleSyntax(programPath: NodePath<t.Program>) {
  let found = false;

  programPath.traverse({
    ImportDeclaration() {
      found = true;
    },
    ExportNamedDeclaration() {
      found = true;
    },
    ExportDefaultDeclaration() {
      found = true;
    },
    ExportAllDeclaration() {
      found = true;
    },
  });

  return found;
}

export { analyzeBrowserifyBundle };
