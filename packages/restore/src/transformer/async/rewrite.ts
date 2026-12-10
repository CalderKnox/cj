import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import type { AsyncChain, AsyncFunctionNode } from "./chain.js";

/**
 * 生成 async 函数的新函数体。只构造 AST，不修改原节点；调用方在记录
 * accept 之后才替换 body。
 *
 */
export function buildRewrittenBody(
  functionPath: NodePath<AsyncFunctionNode>,
  chain: AsyncChain
) {
  if (chain.links.length === 0) {
    return null;
  }

  const rootPath = chain.rootPath;
  const rootNode = rootPath?.node;

  if (!t.isExpression(rootNode)) {
    return null;
  }

  const valueName = uniqueName(functionPath, "__cjAsyncValue");
  const errorName = uniqueName(functionPath, "__cjAsyncError");
  const valueId = () => t.identifier(valueName);
  const assignment = (right: t.Expression) =>
    t.expressionStatement(
      t.assignmentExpression("=", valueId(), t.awaitExpression(right))
    );

  let prefix: t.Statement[] = [];
  let initialized = false;

  for (const link of chain.links) {
    if (!initialized) {
      prefix.push(assignment(rootNode));
      initialized = true;
    }

    const callback = link.callbackPath?.node;

    if (
      !t.isFunctionExpression(callback) &&
      !t.isArrowFunctionExpression(callback)
    ) {
      return null;
    }

    if (link.type === "then") {
      prefix.push(
        assignment(t.callExpression(callback, [t.identifier(valueName)]))
      );
      continue;
    }

    if (link.type === "catch") {
      prefix = [
        t.tryStatement(
          t.blockStatement(prefix),
          t.catchClause(
            t.identifier(errorName),
            t.blockStatement([
              assignment(t.callExpression(callback, [t.identifier(errorName)])),
            ])
          )
        ),
      ];
      continue;
    }

    prefix = [
      t.tryStatement(
        t.blockStatement(prefix),
        null,
        t.blockStatement([
          t.expressionStatement(
            t.awaitExpression(t.callExpression(callback, []))
          ),
        ])
      ),
    ];
  }

  prefix.push(t.returnStatement(valueId()));

  if (!initialized) {
    return null;
  }

  const body = functionPath.node.body;

  if (!t.isBlockStatement(body)) {
    return null;
  }

  return t.blockStatement(
    [
      t.variableDeclaration("var", [
        t.variableDeclarator(t.identifier(valueName)),
      ]),
      ...prefix,
    ],
    body.directives
  );
}

/** 在候选函数子树内选择一个未被使用的标识符名。 */
function uniqueName(functionPath: NodePath<AsyncFunctionNode>, base: string) {
  const taken = new Set<string>();

  functionPath.traverse({
    Identifier(path) {
      taken.add(path.node.name);
    },
  });

  if (functionPath.node.id) {
    taken.add(functionPath.node.id.name);
  }

  let name = base;
  let index = 0;

  while (taken.has(name)) {
    index += 1;
    name = `${base}${index}`;
  }

  return name;
}
