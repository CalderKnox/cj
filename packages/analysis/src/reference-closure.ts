import * as t from "@babel/types";

import type { FunctionCFG } from "./cfg.js";
import { isFunctionNode } from "./op-ast.js";
import {
  bindingOf,
  childPath,
  childPaths,
  presentPath,
} from "./reference-path.js";
import type { ReferencePathInput } from "./reference-path.js";
import type { ClosureAccessKeys, ReferencePath } from "./reference-types.js";

type ClosureKeyFor = (path: ReferencePath, name: string) => string;
type PathInput = ReferencePathInput;

/** 最近的真实函数 / Program 边界；class static block 与字段初始化器内联在外层函数中。 */
function enclosingFunctionNode(path: PathInput | null | undefined = null) {
  let current: PathInput | null = path;
  let childNode: t.Node | null = null;

  while (current?.node) {
    const node = current.node;

    if (node.type === "Program") {
      return node;
    }

    if (isFunctionNode(node) && !isOuterEvaluatedPart(node, childNode)) {
      return node;
    }

    childNode = node;
    current = current.parentPath ?? null;
  }

  return null;
}

/** 方法的计算键 / 装饰器在外层作用域求值，不属于方法自身的函数边界。 */
function isOuterEvaluatedPart(node: t.Node, child: t.Node | null) {
  if (!child) {
    return false;
  }

  if (
    Reflect.get(node, "computed") === true &&
    Reflect.get(node, "key") === child
  ) {
    return true;
  }

  const decorators = Reflect.get(node, "decorators");

  return Array.isArray(decorators) && decorators.includes(child);
}

/**
 * 收集嵌套函数对**外层绑定**的读取与写入 key，以及未绑定全局名。
 *
 * 用途：
 * - 写入：调用是不透明边界，抽象解释 / 符号执行在调用后必须让这些绑定失效；
 * - 读取：数据流 / 活跃性看不到嵌套函数中的使用，必须降级 `complete`。
 *
 * 本函数只回答“谁被跨函数访问”这一引用层问题，不改变任何状态。
 */
export function collectClosureAccessKeys(
  cfg: FunctionCFG,
  keyFor: ClosureKeyFor
) {
  const reads = new Set<string>();
  const writes = new Set<string>();
  const root = cfg.path;

  if (!root.traverse || typeof keyFor !== "function") {
    return { reads, writes } satisfies ClosureAccessKeys;
  }

  const rootIsFunction = isFunctionNode(cfg.path.node);

  const resolve = (
    targetPath: PathInput | null | undefined,
    kind: "read" | "write"
  ) => {
    const node = targetPath?.node;
    const target = presentPath(targetPath);

    if (!node || !target || node.type !== "Identifier") {
      return null;
    }

    const binding = bindingOf(target, node.name);

    if (!binding) {
      // 未声明的自由全局：写入必须保留，因为调用边界要用它们做失效；
      // 读取只有在“嵌套函数内”才真正对数据流不可见（references.walk
      // 不进入嵌套函数）。根层全局读取已经记录在 references.reads 中，
      // 不能再算作闭包访问，否则几乎每个真实程序都 complete=false。
      if (kind === "write") {
        return `global:${node.name}`;
      }

      if (!rootIsFunction) {
        const enclosing = enclosingFunctionNode(targetPath);
        return enclosing && enclosing.type !== "Program"
          ? `global:${node.name}`
          : null;
      }

      return enclosingFunctionNode(targetPath) === cfg.path.node
        ? null
        : `global:${node.name}`;
    }

    const useFunction = enclosingFunctionNode(targetPath);
    const defFunction = enclosingFunctionNode(binding.scope?.path ?? null);

    return useFunction === defFunction ? null : keyFor(target, node.name);
  };

  const markWrite = (targetPath: PathInput | null | undefined) => {
    if (!targetPath?.node) {
      return;
    }

    const { node } = targetPath;

    switch (node.type) {
      case "Identifier": {
        const key = resolve(targetPath, "write");

        if (key != null) {
          writes.add(key);
        }

        return;
      }

      case "AssignmentPattern": {
        markWrite(childPath(targetPath, "left"));

        return;
      }

      case "RestElement": {
        markWrite(childPath(targetPath, "argument"));

        return;
      }

      case "ArrayPattern": {
        for (const element of childPaths(targetPath, "elements")) {
          markWrite(element);
        }
        return;
      }

      case "ObjectPattern": {
        for (const property of childPaths(targetPath, "properties")) {
          if (!property.node) {
            continue;
          }

          if (property.isRestElement()) {
            markWrite(childPath(property, "argument"));
          } else if (property.isObjectProperty()) {
            markWrite(childPath(property, "value"));
          }
        }

        return;
      }

      case "MemberExpression":
      case "OptionalMemberExpression": {
        // 字段写入会改变根绑定所持对象的可观察状态；保守地按根绑定写入失效。
        const root = memberRootIdentifier(targetPath);
        const key = root ? resolve(root, "write") : null;

        if (key != null) {
          writes.add(key);
        }

        return;
      }

      default: {
        return;
      }
    }
  };

  root.traverse({
    ReferencedIdentifier(path) {
      const key = resolve(path, "read");

      if (key != null) {
        reads.add(key);
      }
    },
    AssignmentExpression(path) {
      markWrite(childPath(path, "left"));
    },
    UpdateExpression(path) {
      markWrite(childPath(path, "argument"));
    },
    ForInStatement(path) {
      markWrite(childPath(path, "left"));
    },
    ForOfStatement(path) {
      markWrite(childPath(path, "left"));
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        markWrite(childPath(path, "argument"));
      }
    },
  });

  return { reads, writes } satisfies ClosureAccessKeys;
}

function memberRootIdentifier(path: PathInput) {
  let current: PathInput | null = path;

  while (
    current?.node &&
    (t.isMemberExpression(current.node) ||
      t.isOptionalMemberExpression(current.node))
  ) {
    current = childPath(current, "object");
  }

  return current?.node && t.isIdentifier(current.node) ? current : null;
}

/** 只收集“可能被嵌套函数写入”的外层绑定 key。 */
export function collectClosureWriteKeys(
  cfg: FunctionCFG,
  keyFor: ClosureKeyFor
) {
  return collectClosureAccessKeys(cfg, keyFor).writes;
}
