import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";

import type {
  ReplayDependencies,
  ReplayPrelude,
  ReplayResolvedFunction,
} from "./decoder-prelude-types.js";
import type { ResolvedSandboxFunction } from "./decoder-source.js";
import { SANDBOX_HARDENING_SOURCE } from "./decoder-source.js";

/**
 * 确定性前导重放规划使用的纯辅助函数（`decoder-prelude.ts` 的伴生模块）。
 *
 * 这些函数只读取 AST / NodePath 并生成重放源码，既不改写输入，也不持有
 * 模块状态；拆出后主模块保持在仓库行数上限内，行为与导出面均不变。
 */

/** 循环重放连续调用次数：每次都必须与第一次结果 `Object.is` 一致。 */
const REPEAT_CHECKS = 4;

/** 取已解析沙箱函数的容器绑定。 */
export function containerBindingOf(resolved: ResolvedSandboxFunction) {
  // SAFETY: resolveInlineFunction() records the table / alias container binding
  // that the replay planner consumes; the shared interface omits that field.
  return (resolved as ReplayResolvedFunction).containerBinding ?? null;
}

/** 判断成员链根部是否命中受保护的绑定集合。 */
export function isProtectedMemberTarget(
  targetPath: NodePath,
  protectedBindings: Set<Binding>
) {
  if (
    !targetPath?.node ||
    (!targetPath.isMemberExpression() &&
      !targetPath.isOptionalMemberExpression())
  ) {
    return false;
  }

  let current: NodePath | null = targetPath;

  while (
    current &&
    (current.isMemberExpression() || current.isOptionalMemberExpression())
  ) {
    current = current.get("object");
  }

  if (!current || !current.isIdentifier()) {
    return false;
  }

  const binding = current.scope.getBinding(current.node.name);

  return Boolean(binding && protectedBindings.has(binding));
}

/** 判断节点的路径是否位于给定祖先路径之内。 */
export function isInsidePath(path: NodePath, ancestorPath: NodePath) {
  let current: NodePath | null = path;

  while (current) {
    if (current.node === ancestorPath.node) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

/** 按依赖与前导顺序生成确定性重放源码。 */
export function buildReplaySource(
  name: string,
  argumentNodes: t.Node[],
  dependencies: ReplayDependencies,
  prelude: ReplayPrelude,
  repeatCalls: boolean
) {
  const parts = ['"use strict";', SANDBOX_HARDENING_SOURCE];
  const seen = new Set<string>();

  for (const declaration of dependencies.declarations) {
    if (seen.has(declaration.name)) {
      continue;
    }

    seen.add(declaration.name);

    if (declaration.kind === "function") {
      parts.push(generate(declaration.path.node));
    } else if (declaration.kind === "alias") {
      parts.push(
        `${declaration.declarationKind} ${declaration.name} = ${generate(declaration.initPath.node)};`
      );
    } else {
      parts.push(
        `${declaration.declarationKind} ${declaration.name} = ${generate(declaration.initPath.node)};`
      );
    }
  }

  for (const entry of prelude.entries) {
    if (entry.kind === "function") {
      const callee = generate(entry.functionPath.node);
      const args = entry.callPath.node.arguments
        .map((argument) => generate(argument))
        .join(", ");

      parts.push(`(${callee})(${args});`);
      continue;
    }

    if (entry.kind === "assignment") {
      parts.push(
        `${generate(entry.targetPath.node)} = ${generate(entry.valuePath.node)};`
      );
      continue;
    }

    if (entry.kind === "if") {
      parts.push(
        `if (${generate(entry.testPath.node)}) ${generate(entry.targetPath.node)} = ${generate(entry.valuePath.node)};`
      );
    }
  }

  const args = argumentNodes.map((node) => generate(node)).join(", ");

  if (!repeatCalls) {
    parts.push(`${name}(${args});`);

    return parts.join("\n");
  }

  // 循环调用：连续多次调用必须返回同一个原始值；否则说明解码器会随
  // 迭代漂移，沙箱判为失败，候选整体放弃（fail-closed）。
  parts.push(`const __cj_repeat_value = ${name}(${args});`);

  for (let index = 0; index < REPEAT_CHECKS; index++) {
    parts.push(
      `if (!Object.is(__cj_repeat_value, ${name}(${args}))) throw new Error("cj-replay-unstable");`
    );
  }

  parts.push("__cj_repeat_value;");

  return parts.join("\n");
}

/** 判断是否为可选的调用表达式。 */
export function isOptionalCallNode(node: t.Node) {
  return t.isOptionalCallExpression(node) && node.optional;
}

/** ObjectProperty 在运行时可能带 `method` 标记（Babel 类型未声明）。 */
export function hasMethodFlag(property: t.Node) {
  return Boolean(Reflect.get(property, "method"));
}
