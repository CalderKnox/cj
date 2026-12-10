import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { markSubtree, memberName, unwrapNode } from "./ast.js";
import type { AsyncChain } from "./chain.js";
import { LINK_NAMES } from "./constants.js";

/**
 * 拒绝程序中的任何其它 Promise / microtask 使用。
 *
 * `await` 改写与 `.then` 的结算 tick 数在链内可以对齐，但一旦程序中还有
 * 其它 microtask（另一条链、`queueMicrotask`、`async` 函数、其它
 * `Promise` 调用），日志 / 拒绝顺序就可能交错。这里选择静态拒绝，而不是
 * 依赖运行时差分兜底。
 *
 */
export function validateMicrotask(
  chain: AsyncChain,
  functionPath: NodePath<t.Function>
) {
  if (!chain.rootPath) {
    return "tick-sensitive";
  }

  const allowed = new Set<t.Node>();

  for (const link of chain.links) {
    allowed.add(link.callPath.node);
    allowed.add(link.memberPath.node);
  }

  markSubtree(allowed, chain.rootPath.node);

  let foreign = null;

  functionPath
    .findParent((path) => path.isProgram())
    ?.traverse({
      AwaitExpression(_path) {
        foreign ??= "tick-sensitive";
      },
      Function(path) {
        if (path.node.async && path.node !== functionPath.node) {
          foreign ??= "tick-sensitive";
        }
      },
      NewExpression(path) {
        if (isUnshadowedPromiseReference(path.node.callee, path.scope)) {
          foreign ??= "tick-sensitive";
        }
      },
      Identifier(path) {
        if (!path.isReferencedIdentifier()) {
          return;
        }

        if (path.node.name === "Promise" && !allowed.has(path.node)) {
          foreign ??= "tick-sensitive";
        }
      },
      MemberExpression(path) {
        const name = memberName(path.node);

        if (name === null || !LINK_NAMES.has(name)) {
          return;
        }

        if (isAllowedLinkCallee(path, allowed)) {
          return;
        }

        foreign ??= "tick-sensitive";
      },
      CallExpression(path) {
        if (allowed.has(path.node)) {
          return;
        }

        const callee = unwrapNode(path.node.callee);

        if (t.isIdentifier(callee)) {
          if (
            callee.name === "queueMicrotask" &&
            !path.scope.getBinding(callee.name)
          ) {
            foreign ??= "tick-sensitive";
          }

          return;
        }

        if (!t.isMemberExpression(callee)) {
          return;
        }

        const name = memberName(callee);

        if (name === null) {
          return;
        }

        if (LINK_NAMES.has(name)) {
          foreign ??= "tick-sensitive";
          return;
        }

        if (isUnshadowedPromiseMember(callee, path.scope)) {
          foreign ??= "tick-sensitive";
        }
      },
    });

  return foreign;
}

function isAllowedLinkCallee(
  memberPath: NodePath,
  allowed: ReadonlySet<t.Node>
) {
  const parent = memberPath.parentPath;

  return Boolean(
    parent?.isCallExpression?.() &&
    allowed.has(parent.node) &&
    parent.node.callee === memberPath.node
  );
}

function isUnshadowedPromiseReference(
  node: t.Node | null | undefined,
  scope: Scope
) {
  return (
    t.isIdentifier(node) &&
    node.name === "Promise" &&
    !scope.getBinding("Promise")
  );
}

function isUnshadowedPromiseMember(
  node: t.Node | null | undefined,
  scope: Scope
) {
  return (
    t.isMemberExpression(node) &&
    isUnshadowedPromiseReference(unwrapNode(node.object), scope)
  );
}
