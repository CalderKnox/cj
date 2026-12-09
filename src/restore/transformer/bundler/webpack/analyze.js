import * as t from "@babel/types";

import {
  analyzeFactory,
  analyzeFactoryMap,
  factoryRefusal,
  orderFactoryGraph,
} from "../factory-graph.js";
import {
  MAX_WEBPACK_EDGES,
  MAX_WEBPACK_MODULES,
  REQUIRE_NAME,
} from "./constants.js";
import { isFunctionNode } from "./guards.js";
import { resolveCache, resolveModuleMap } from "./module-map.js";
import {
  buildAllowedWrapperStatements,
  collectRoots,
  validateWrapperStatements,
} from "./roots.js";
import { validateRuntime } from "./runtime.js";

/** 识别并分析 wrapper；返回解包所需的纯数据 + NodePath（不外泄）。 */
export function analyzeWebpackProgram(programPath, statementPath) {
  const program = programPath.node;

  if (program.sourceType !== "script") {
    return factoryRefusal(
      "esm",
      "module-source",
      "webpack unpacking 只接受 script，不接受 ESM 输入"
    );
  }

  if (hasModuleLinkage(program.body)) {
    return factoryRefusal(
      "esm",
      "module-linkage",
      "输入包含 import / export，无法在 script 路径下证明"
    );
  }

  if (!statementPath.isExpressionStatement()) {
    return factoryRefusal(
      "unsupported-wrapper",
      "wrapper-not-iife",
      "webpack marker 不在自包含 IIFE 调用中"
    );
  }

  const callPath = statementPath.get("expression");

  if (!callPath.isCallExpression()) {
    return factoryRefusal(
      "unsupported-wrapper",
      "wrapper-not-iife",
      "webpack marker 不在自包含 IIFE 调用中"
    );
  }

  return analyzeWrapper(programPath, callPath);
}

function hasModuleLinkage(body) {
  return body.some(
    (node) =>
      t.isImportDeclaration(node) ||
      t.isExportNamedDeclaration(node) ||
      t.isExportDefaultDeclaration(node) ||
      t.isExportAllDeclaration(node)
  );
}

function analyzeWrapper(programPath, callPath) {
  const call = callPath.node;
  const calleePath = callPath.get("callee");

  if (
    !calleePath.isFunctionExpression() &&
    !calleePath.isArrowFunctionExpression()
  ) {
    return factoryRefusal(
      "unsupported-wrapper",
      "wrapper-not-iife",
      "wrapper 不是直接调用的函数表达式"
    );
  }

  const functionNode = calleePath.node;

  if (functionNode.async || functionNode.generator || functionNode.id) {
    return factoryRefusal(
      "unsupported-wrapper",
      "wrapper-function-shape",
      "wrapper 是 async / generator / 具名函数表达式"
    );
  }

  if (!t.isBlockStatement(functionNode.body)) {
    return factoryRefusal(
      "unsupported-wrapper",
      "wrapper-body",
      "wrapper 必须使用块体"
    );
  }

  if ((functionNode.body.directives ?? []).length > 0) {
    return factoryRefusal(
      "directive",
      "wrapper-directive",
      "wrapper 体内含 directive，无法提升到 Program"
    );
  }

  const params = functionNode.params;
  const args = call.arguments;

  if (findWrapperHostReference(calleePath)) {
    return factoryRefusal(
      "host-module",
      "umd-host-branch",
      "wrapper 引用宿主 exports / module / define / require（UMD 形态）"
    );
  }

  if (looksLikeUmd(params, args)) {
    return factoryRefusal(
      "host-module",
      "wrapper-host-argument",
      "wrapper 参数 / 实参形态指向宿主分支"
    );
  }

  if (params.length === 1 && !t.isIdentifier(params[0])) {
    return factoryRefusal(
      "unsupported-wrapper",
      "wrapper-params",
      "wrapper 模块表参数必须是普通 Identifier"
    );
  }

  const bodyPaths = calleePath.get("body.body");
  const requireDefinition = findRequireDefinition(bodyPaths);

  if (!requireDefinition.ok) {
    return requireDefinition;
  }

  const mapInfo = resolveModuleMap({
    wrapperPath: calleePath,
    callPath,
    requirePath: requireDefinition.functionPath,
  });

  if (!mapInfo.ok) {
    return mapInfo;
  }

  const mapAnalysis = analyzeFactoryMap(mapInfo.mapPath, {
    maxFactories: MAX_WEBPACK_MODULES,
  });

  if (!mapAnalysis.ok) {
    return mapAnalysis;
  }

  const cacheInfo = resolveCache({
    wrapperPath: calleePath,
    requirePath: requireDefinition.functionPath,
    mapPath: mapInfo.mapPath,
  });

  if (!cacheInfo.ok) {
    return cacheInfo;
  }

  const runtime = validateRuntime({
    requirePath: requireDefinition.functionPath,
    mapInfo,
    cacheInfo,
  });

  if (!runtime.ok) {
    return runtime;
  }

  const moduleKeys = new Set(mapAnalysis.factories.keys());
  const roots = collectRoots({
    requireBinding: requireDefinition.binding,
    requirePath: requireDefinition.functionPath,
    wrapperPath: calleePath,
    moduleKeys,
    invocationArgNodes: runtime.invocationArgNodes,
  });

  if (!roots.ok) {
    return roots;
  }

  const statementsOk = validateWrapperStatements(
    bodyPaths,
    buildAllowedWrapperStatements({
      requireDefinition,
      mapInfo,
      cacheInfo,
      roots: roots.roots,
    })
  );

  if (!statementsOk.ok) {
    return statementsOk;
  }

  const modules = new Map();
  let edgeCount = 0;

  for (const [key, entry] of mapAnalysis.factories) {
    const factory = analyzeFactory(entry.functionPath, { moduleKeys });

    if (!factory.ok) {
      return factory;
    }

    edgeCount += factory.edges.length;

    if (edgeCount > MAX_WEBPACK_EDGES) {
      return factoryRefusal(
        "budget",
        "edge-budget",
        `require 边数 ${edgeCount} 超过预算 ${MAX_WEBPACK_EDGES}`,
        { edges: edgeCount, maxEdges: MAX_WEBPACK_EDGES }
      );
    }

    modules.set(key, { edges: factory.edges, factory });
  }

  const graph = orderFactoryGraph({
    modules,
    roots: roots.roots.map((root) => root.key),
  });

  if (!graph.ok) {
    return graph;
  }

  return {
    ok: true,
    programPath,
    order: graph.order,
    modules,
    factories: mapAnalysis.factories,
    roots: roots.roots.map((root) => root.key),
    // wrapper 的完成值：`return __webpack_require__(0)` 会把 exports 返回给
    // 宿主；裸表达式语句 `__webpack_require__(0);` 丢弃返回值，IIFE 完成值
    // 是 undefined。解包后 Program 的最后一条语句会变成 exports 赋值，因此
    // 后者必须补一条 `void 0;` 才能保持可观测完成值一致（P3-J 集成发现）。
    completionFromReturn: roots.roots.some((root) =>
      Boolean(root.callPath?.parentPath?.isReturnStatement?.())
    ),
    edgeCount,
  };
}

/** UMD：多于一个参数，或实参不是唯一的对象字面量模块表。 */
function looksLikeUmd(params, args) {
  if (params.length > 1) {
    return true;
  }

  if (params.length === 1) {
    return args.length !== 1 || !t.isObjectExpression(args[0]);
  }

  return args.length !== 0;
}

/** wrapper 自身作用域内引用未绑定的宿主名字 → UMD / 宿主分支。 */
function findWrapperHostReference(wrapperPath) {
  let found = null;
  const hostNames = new Set(["define", "exports", "module", "require"]);

  wrapperPath.traverse({
    ReferencedIdentifier(path) {
      if (found) {
        return;
      }

      const { name } = path.node;

      if (!hostNames.has(name) || path.scope.getBinding(name)) {
        return;
      }

      if (path.getFunctionParent()?.node !== wrapperPath.node) {
        return;
      }

      found = name;
    },
  });

  return found;
}

/** 定位唯一的 `__webpack_require__` 定义。 */
function findRequireDefinition(bodyPaths) {
  const candidates = [];

  for (const statementPath of bodyPaths) {
    if (
      statementPath.isFunctionDeclaration() &&
      statementPath.node.id?.name === REQUIRE_NAME
    ) {
      candidates.push({
        functionPath: statementPath,
        statementNode: statementPath.node,
      });
      continue;
    }

    if (!statementPath.isVariableDeclaration()) {
      continue;
    }

    for (const declaratorPath of statementPath.get("declarations")) {
      if (
        t.isIdentifier(declaratorPath.node.id, { name: REQUIRE_NAME }) &&
        isFunctionNode(declaratorPath.node.init)
      ) {
        candidates.push({
          functionPath: declaratorPath.get("init"),
          statementNode: statementPath.node,
        });
      }
    }
  }

  if (candidates.length !== 1) {
    return factoryRefusal(
      "unsupported-runtime",
      "require-definition",
      "未找到唯一的 __webpack_require__ 定义"
    );
  }

  const binding = candidates[0].functionPath.scope.getBinding(REQUIRE_NAME);

  if (!binding?.constant) {
    return factoryRefusal(
      "unsupported-runtime",
      "require-reassigned",
      "__webpack_require__ 被重新赋值"
    );
  }

  return {
    ok: true,
    functionPath: candidates[0].functionPath,
    statementNode: candidates[0].statementNode,
    binding,
  };
}
