import * as t from "@babel/types";

/**
 * 扫描程序中可能改写“全局函数 / 内建原型”的静态证据。
 *
 * 例如 `atob = ...`、`window.atob = ...`、`String.fromCharCode = ...`、
 * `Array.prototype.push = ...`，以及直接 eval（可能动态创建同名绑定）。
 *
 * 返回：
 * - tainted: 所有被赋值的标识符 / 成员名（用于拒绝直接改写全局的调用）；
 * - prototypeTainted: 明确改写 `X.prototype.<name>` 的方法名（用于判断本地
 *   值上的方法调用是否可能受原型污染影响）；
 * - hasDirectEval: 是否存在直接 eval。
 */
export function collectGlobalTaint(programPath) {
  const tainted = new Set();
  const prototypeTainted = new Set();
  let hasDirectEval = false;

  programPath.traverse({
    AssignmentExpression(path) {
      addAssignmentTarget(path.node.left, tainted, prototypeTainted);
    },
    UpdateExpression(path) {
      addAssignmentTarget(path.node.argument, tainted, prototypeTainted);
    },
    ForInStatement(path) {
      addAssignmentTarget(path.node.left, tainted, prototypeTainted);
    },
    ForOfStatement(path) {
      addAssignmentTarget(path.node.left, tainted, prototypeTainted);
    },
    CallExpression(path) {
      const { callee, arguments: args } = path.node;

      if (t.isIdentifier(callee, { name: "eval" }) && !path.scope.getBinding("eval")) {
        hasDirectEval = true;
      }

      // Object.defineProperty(target, "atob", ...)
      if (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property) &&
        callee.property.name === "defineProperty" &&
        t.isStringLiteral(args[1])
      ) {
        tainted.add(args[1].value);
        if (isPrototypeMember(args[0])) {
          prototypeTainted.add(args[1].value);
        }
      }
    },
  });

  return { tainted, prototypeTainted, hasDirectEval };
}

/** 该标识符是否是当前作用域中未被遮蔽 / 未被改写的全局。 */
export function isUnshadowedGlobal(path, name, taint) {
  if (taint.hasDirectEval) return false;
  if (taint.tainted.has(name)) return false;
  if (path.scope.getBinding(name)) return false;
  if (path.findParent((ancestor) => ancestor.isWithStatement())) return false;
  return true;
}

function addAssignmentTarget(node, tainted, prototypeTainted) {
  if (t.isIdentifier(node)) {
    tainted.add(node.name);
    return;
  }

  if (!t.isMemberExpression(node)) return;

  let name = null;

  if (!node.computed && t.isIdentifier(node.property)) {
    name = node.property.name;
  } else if (node.computed && t.isStringLiteral(node.property)) {
    name = node.property.value;
  }

  if (name == null) return;

  tainted.add(name);

  if (isPrototypeMember(node.object)) {
    prototypeTainted.add(name);
  }
}

function isPrototypeMember(node) {
  if (!t.isMemberExpression(node)) return false;
  if (!node.computed) return t.isIdentifier(node.property, { name: "prototype" });
  return t.isStringLiteral(node.property, { value: "prototype" });
}
