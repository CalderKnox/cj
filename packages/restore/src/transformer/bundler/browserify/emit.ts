import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { NAME_PREFIX } from "./constants.js";
import type {
  BrowserifyAnalysis,
  BrowserifyNames,
  InternalBindingNames,
} from "./types.js";

/** Browserify 解包输出：顶层 const 内部绑定与重建的 require shim。 */

/**
 * 应用解包变换。仅在 `analyzeBrowserifyBundle()` 返回 `ok: true` 时生效；
 * 否则完全不动 AST。
 *
 */
function applyBrowserifyUnpack(
  programPath: NodePath<t.Program>,
  analysis: BrowserifyAnalysis | null | undefined
) {
  if (!analysis?.ok || !analysis.names || !analysis.entryNode) {
    return false;
  }

  if (
    !Array.isArray(programPath.node.body) ||
    programPath.node.body.length !== 1
  ) {
    return false;
  }

  const names = analysis.names;
  const statements: t.Statement[] = [];

  for (let index = 0; index < analysis.modules.length; index++) {
    const module = analysis.modules[index];
    const moduleName = names.moduleNames[index];

    if (!module || !moduleName) {
      return false;
    }

    const factory = t.cloneNode(module.factoryNode, true);
    const value = t.sequenceExpression([t.numericLiteral(0), factory]);

    statements.push(
      t.variableDeclaration("const", [
        t.variableDeclarator(t.identifier(moduleName), value),
      ])
    );
  }

  const mapProperties: t.ObjectProperty[] = [];

  for (let index = 0; index < analysis.modules.length; index++) {
    const module = analysis.modules[index];
    const moduleName = names.moduleNames[index];

    if (!module || !moduleName) {
      return false;
    }

    mapProperties.push(
      t.objectProperty(t.stringLiteral(module.id), t.identifier(moduleName))
    );
  }

  statements.push(
    t.variableDeclaration("const", [
      t.variableDeclarator(
        t.identifier(names.modulesName),
        t.objectExpression(mapProperties)
      ),
    ]),
    t.variableDeclaration("const", [
      t.variableDeclarator(
        t.identifier(names.cacheName),
        t.objectExpression([])
      ),
    ]),
    t.variableDeclaration("const", [
      t.variableDeclarator(
        t.identifier(names.requireName),
        buildRequireFunction(names)
      ),
    ]),
    t.expressionStatement(
      t.callExpression(t.identifier(names.requireName), [
        t.cloneNode(analysis.entryNode, true),
      ])
    )
  );

  const [bundleStatement] = programPath.get("body");

  if (
    !bundleStatement?.isExpressionStatement() ||
    !matchesBundleCall(bundleStatement, analysis)
  ) {
    return false;
  }

  bundleStatement.replaceWithMultiple(statements);
  programPath.scope.crawl();

  return true;
}

function matchesBundleCall(statement: NodePath, analysis: BrowserifyAnalysis) {
  const expression = statement.get("expression");

  if (Array.isArray(expression) || !expression.isCallExpression()) {
    return false;
  }

  const { callee, arguments: args } = expression.node;

  return (
    callee === analysis.shimNode &&
    args[0] === analysis.modulesNode &&
    args[1] === analysis.entryNode
  );
}

function buildRequireFunction(names: BrowserifyNames) {
  const id = t.identifier("id");
  const moduleId = t.identifier("module");
  const cacheMember = t.memberExpression(
    t.identifier(names.cacheName),
    t.identifier("id"),
    true
  );
  const cacheExports = t.memberExpression(
    t.memberExpression(t.identifier(names.cacheName), t.identifier("id"), true),
    t.identifier("exports")
  );

  const cacheHit = t.ifStatement(
    cacheMember,
    t.blockStatement([t.returnStatement(cacheExports)])
  );

  const moduleInit = t.variableDeclaration("const", [
    t.variableDeclarator(
      moduleId,
      t.assignmentExpression(
        "=",
        t.memberExpression(
          t.identifier(names.cacheName),
          t.identifier("id"),
          true
        ),
        t.objectExpression([
          t.objectProperty(t.identifier("exports"), t.objectExpression([])),
        ])
      )
    ),
  ]);

  const invoke = t.expressionStatement(
    t.callExpression(
      t.memberExpression(
        t.identifier(names.modulesName),
        t.identifier("id"),
        true
      ),
      [
        t.identifier("require"),
        t.identifier("module"),
        t.memberExpression(t.identifier("module"), t.identifier("exports")),
      ]
    )
  );

  return t.functionExpression(
    t.identifier("require"),
    [id],
    t.blockStatement([
      cacheHit,
      moduleInit,
      invoke,
      t.returnStatement(
        t.memberExpression(t.identifier("module"), t.identifier("exports"))
      ),
    ])
  );
}

function makeInternalBindingNames(used: Iterable<string>, moduleCount: number) {
  const usedNames = new Set(used);

  const pick = (base: string) => {
    let candidate = base;
    let suffix = 1;

    while (usedNames.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }

    usedNames.add(candidate);

    return candidate;
  };

  const modulesName = pick(`${NAME_PREFIX}modules`);
  const cacheName = pick(`${NAME_PREFIX}cache`);
  const requireName = pick(`${NAME_PREFIX}require`);
  const moduleNames: string[] = [];

  for (let index = 0; index < moduleCount; index++) {
    moduleNames.push(pick(`${NAME_PREFIX}module_${index}`));
  }

  const names: InternalBindingNames = {
    modulesName,
    cacheName,
    requireName,
    moduleNames,
    all: [modulesName, cacheName, requireName, ...moduleNames],
  };

  return names;
}

export { applyBrowserifyUnpack, makeInternalBindingNames };
