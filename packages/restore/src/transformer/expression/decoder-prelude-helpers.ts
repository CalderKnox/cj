import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import { functionBindingOf } from "@cj/core/utils/scope.js";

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

type IsProtectedMemberTarget = (
  targetPath: NodePath,
  protectedBindings: Set<Binding>
) => boolean;

/** 判断成员链根部是否命中受保护的绑定集合。 */
export const isProtectedMemberTarget: IsProtectedMemberTarget = (
  targetPath,
  protectedBindings
) => {
  if (!targetPath?.node) {
    return false;
  }

  if (targetPath.isObjectPattern()) {
    return targetPath
      .get("properties")
      .some((property) =>
        isProtectedMemberTarget(
          property.isRestElement()
            ? property.get("argument")
            : property.get("value"),
          protectedBindings
        )
      );
  }

  if (targetPath.isArrayPattern()) {
    return targetPath
      .get("elements")
      .some(
        (element) =>
          element?.node && isProtectedMemberTarget(element, protectedBindings)
      );
  }

  if (targetPath.isAssignmentPattern()) {
    return isProtectedMemberTarget(targetPath.get("left"), protectedBindings);
  }

  if (targetPath.isRestElement()) {
    return isProtectedMemberTarget(
      targetPath.get("argument"),
      protectedBindings
    );
  }

  if (
    !targetPath.isMemberExpression() &&
    !targetPath.isOptionalMemberExpression()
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
};

/** 依赖函数或受保护绑定存在跨调用持久化写入 / 成员状态。 */
export function hasPersistentBindingState(
  resolved: ResolvedSandboxFunction,
  dependencies: ReplayDependencies,
  prelude: ReplayPrelude
) {
  let protectedBindings = new Set(dependencies.bindings);

  if (resolved.binding) {
    protectedBindings.add(resolved.binding);
  }

  const containerBinding = containerBindingOf(resolved);

  if (containerBinding) {
    protectedBindings.add(containerBinding);
  }

  const programPath = resolved.functionPath.scope.getProgramParent().path;

  if (programPath.isProgram()) {
    protectedBindings = new Set(
      expandProtectedBindings(programPath, protectedBindings)
    );
  }

  const preludeNodes = new Set<t.Node>();

  for (const entry of prelude.entries) {
    if (entry.kind === "function") {
      preludeNodes.add(entry.functionPath.node);
    }
  }

  const seen = new Set<t.Node>();

  type PatternWritesProtected = (
    targetPath: NodePath | null | undefined,
    selfBinding: Binding | null,
    allowSelfMemoization: boolean
  ) => boolean;

  const patternWritesProtected: PatternWritesProtected = (
    targetPath,
    selfBinding,
    allowSelfMemoization
  ) => {
    if (!targetPath?.node) {
      return false;
    }

    if (targetPath.isIdentifier()) {
      const binding = targetPath.scope.getBinding(targetPath.node.name);

      if (!binding || !protectedBindings.has(binding)) {
        return false;
      }

      return !(allowSelfMemoization && binding === selfBinding);
    }

    if (targetPath.isObjectPattern()) {
      return targetPath
        .get("properties")
        .some((property) =>
          patternWritesProtected(
            property.isRestElement()
              ? property.get("argument")
              : property.get("value"),
            selfBinding,
            false
          )
        );
    }

    if (targetPath.isArrayPattern()) {
      return targetPath
        .get("elements")
        .some(
          (element) =>
            element?.node && patternWritesProtected(element, selfBinding, false)
        );
    }

    if (targetPath.isAssignmentPattern()) {
      return patternWritesProtected(targetPath.get("left"), selfBinding, false);
    }

    if (targetPath.isRestElement()) {
      return patternWritesProtected(
        targetPath.get("argument"),
        selfBinding,
        false
      );
    }

    return false;
  };

  const check = (functionPath: NodePath<t.Function>) => {
    if (preludeNodes.has(functionPath.node) || seen.has(functionPath.node)) {
      return false;
    }

    seen.add(functionPath.node);
    const selfBinding = functionBindingOf(functionPath);
    let found = false;

    functionPath.traverse({
      AssignmentExpression(path) {
        if (found) {
          return;
        }

        const left = path.get("left");
        const right = path.get("right");
        const selfMemoization =
          path.node.operator === "=" &&
          (right.isFunctionExpression() || right.isArrowFunctionExpression());

        if (patternWritesProtected(left, selfBinding, selfMemoization)) {
          found = true;
        }
      },
      UpdateExpression(path) {
        if (
          !found &&
          patternWritesProtected(path.get("argument"), selfBinding, false)
        ) {
          found = true;
        }
      },
      UnaryExpression(path) {
        if (
          !found &&
          path.node.operator === "delete" &&
          patternWritesProtected(path.get("argument"), selfBinding, false)
        ) {
          found = true;
        }
      },
      ForInStatement(path) {
        if (
          !found &&
          !t.isVariableDeclaration(path.node.left) &&
          patternWritesProtected(path.get("left"), selfBinding, false)
        ) {
          found = true;
        }
      },
      ForOfStatement(path) {
        if (
          !found &&
          !t.isVariableDeclaration(path.node.left) &&
          patternWritesProtected(path.get("left"), selfBinding, false)
        ) {
          found = true;
        }
      },
    });

    return found;
  };

  if (check(resolved.functionPath)) {
    return true;
  }

  return dependencies.functionPaths.some((functionPath) => check(functionPath));
}

/** 目标函数绑定是否在其自身函数体之外被读取 / 改写成员（外部可观察持久状态）。 */
export function hasObservableMemberReference(
  resolved: ResolvedSandboxFunction,
  programPath: NodePath<t.Program>
) {
  const binding = resolved.binding ?? functionBindingOf(resolved.functionPath);

  if (!binding) {
    return false;
  }

  const protectedBindings = expandProtectedBindings(
    programPath,
    new Set([binding])
  );
  let found = false;

  programPath.traverse({
    "MemberExpression|OptionalMemberExpression"(path) {
      if (
        !found &&
        !isInsidePath(path, resolved.functionPath) &&
        isProtectedMemberTarget(path, protectedBindings)
      ) {
        found = true;
      }
    },
  });

  return found;
}

/**
 * 扩展受保护绑定集合：把程序顶层简单别名（`var d = dec; d = dec;`）也纳入，
 * 避免通过别名读写解码器 / 依赖对象的持久成员状态被遗漏。
 */
export function expandProtectedBindings(
  programPath: NodePath<t.Program>,
  protectedBindings: ReadonlySet<Binding>
) {
  const expanded = new Set(protectedBindings);

  for (let round = 0; round < 8; round++) {
    if (expanded.size > protectedBindings.size + 64) {
      break;
    }

    const additions = new Set<Binding>();

    programPath.traverse({
      VariableDeclarator(path) {
        const id = path.get("id");
        const init = path.get("init");

        if (!id.isIdentifier() || !init.isIdentifier()) {
          return;
        }

        const source = init.scope.getBinding(init.node.name);

        if (!source || !expanded.has(source)) {
          return;
        }

        const alias = path.scope.getBinding(id.node.name);

        if (alias) {
          additions.add(alias);
        }
      },
      AssignmentExpression(path) {
        if (path.node.operator !== "=") {
          return;
        }

        const left = path.get("left");
        const right = path.get("right");

        if (!left.isIdentifier() || !right.isIdentifier()) {
          return;
        }

        const source = right.scope.getBinding(right.node.name);

        if (!source || !expanded.has(source)) {
          return;
        }

        const alias = left.scope.getBinding(left.node.name);

        if (alias) {
          additions.add(alias);
        }
      },
    });

    let changed = false;

    for (const alias of additions) {
      if (!expanded.has(alias)) {
        expanded.add(alias);
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }

  return expanded;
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
