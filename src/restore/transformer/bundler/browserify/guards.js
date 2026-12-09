import * as t from "@babel/types";

import { isLiteralModuleId, isStaticProperty, rootIdentifier } from "./ast.js";
import { DYNAMIC_SCOPE_NAMES, HOST_MODULES } from "./constants.js";

/** Browserify factory 的静态守卫与 require 边分析。 */

/* -------------------------------------------------------------------------- *
 * Factory analysis
 * -------------------------------------------------------------------------- */

function hasBrowserifyParams(fn) {
  const names = ["require", "module", "exports"];

  return (
    fn.params.length === 3 &&
    fn.params.every(
      (param, index) => t.isIdentifier(param) && param.name === names[index]
    )
  );
}

function analyzeFactory({ id, factoryPath, moduleIds }) {
  if (!factoryPath) {
    return rejectFactory("factory-signature", "path", `无法解析模块 ${id}`);
  }

  const scopeIssue = findScopeIssue(factoryPath);

  if (scopeIssue) {
    return rejectFactory(
      "module-scope",
      scopeIssue,
      "模块体使用了不支持的动态作用域 / this 形态"
    );
  }

  const dynamicProperty = findDynamicProperty(factoryPath);

  if (dynamicProperty) {
    return rejectFactory(
      "static-property",
      "dynamic-property",
      `模块 ${id} 存在动态属性读取`
    );
  }

  const introspection = findFunctionIntrospection(factoryPath);

  if (introspection) {
    return rejectFactory(
      "function-identity",
      "function-introspection",
      `模块 ${id} 读取了 require 函数的内省属性`
    );
  }

  const binding = factoryPath.scope.getBinding("require");

  if (!binding) {
    return rejectFactory(
      "require-binding",
      "missing",
      `模块 ${id} 缺少 require 绑定`
    );
  }

  if (binding.kind !== "param" || binding.constantViolations.length > 0) {
    return rejectFactory(
      "require-binding",
      "rebinding",
      `模块 ${id} 重绑定 / 复用了 require`
    );
  }

  if (findRequireRebinding(factoryPath)) {
    return rejectFactory(
      "require-binding",
      "rebinding",
      `模块 ${id} 内重新声明了 require`
    );
  }

  const edges = [];
  let edgeIssue = null;

  for (const reference of binding.referencePaths) {
    if (edgeIssue) {
      break;
    }

    const parent = reference.parentPath;

    if (
      !parent?.isCallExpression() ||
      parent.node.callee !== reference.node ||
      parent.node.optional
    ) {
      edgeIssue = rejectFactory(
        "require-binding",
        "alias",
        `模块 ${id} 把 require 用作别名 / 值`
      );
      continue;
    }

    const call = parent.node;

    if (call.arguments.length !== 1) {
      edgeIssue = rejectFactory(
        "static-require",
        "arity",
        `模块 ${id} 的 require 调用参数数量不为 1`
      );
      continue;
    }

    const argument = call.arguments[0];

    if (!isLiteralModuleId(argument)) {
      edgeIssue = rejectFactory(
        "static-require",
        "non-literal",
        `模块 ${id} 的 require 实参不是字面量`
      );
      continue;
    }

    const target = String(argument.value);

    if (!moduleIds.has(target)) {
      edgeIssue = rejectFactory(
        "module-graph",
        HOST_MODULES.has(target) ? "host-module" : "external-module",
        `模块 ${id} require 了外部模块 "${target}"`
      );
      continue;
    }

    edges.push({
      to: target,
      start: Number.isFinite(call.start) ? call.start : null,
      end: Number.isFinite(call.end) ? call.end : null,
    });
  }

  if (edgeIssue) {
    return edgeIssue;
  }

  return { ok: true, edges };
}

function rejectFactory(check, code, reason) {
  return { ok: false, check, code, reason };
}

function findScopeIssue(factoryPath) {
  let issue = null;

  factoryPath.traverse({
    ThisExpression() {
      issue = "this";
    },
    Identifier(path) {
      if (issue) {
        return;
      }

      if (path.node.name === "arguments") {
        issue = "arguments";
        return;
      }

      if (
        DYNAMIC_SCOPE_NAMES.has(path.node.name) &&
        !path.scope.getBinding(path.node.name)
      ) {
        issue = path.node.name === "eval" ? "eval" : "function-constructor";
      }
    },
    NewExpression(path) {
      if (
        !issue &&
        t.isIdentifier(path.node.callee, { name: "Function" }) &&
        !path.scope.getBinding("Function")
      ) {
        issue = "function-constructor";
      }
    },
    WithStatement() {
      issue = "with";
    },
  });

  return issue;
}

function findDynamicProperty(factoryPath) {
  let found = false;

  const checkMember = (path) => {
    if (found || !path.node.computed) {
      return;
    }

    if (isStaticProperty(path.node.property)) {
      return;
    }

    const base = rootIdentifier(path.node.object);

    if (!base) {
      return;
    }

    if (!["module", "exports", "require"].includes(base.name)) {
      return;
    }

    const binding = path.scope.getBinding(base.name);
    const param = factoryPath.scope.getBinding(base.name);

    if (binding && param && binding === param) {
      found = true;
    }
  };

  factoryPath.traverse({
    MemberExpression: checkMember,
    OptionalMemberExpression: checkMember,
  });

  return found;
}

function findFunctionIntrospection(factoryPath) {
  let found = false;

  const checkMember = (path) => {
    if (found || path.node.computed) {
      return;
    }

    if (
      !["toString", "name", "length", "caller", "arguments"].includes(
        path.node.property.name
      )
    ) {
      return;
    }

    const base = rootIdentifier(path.node.object);

    if (base?.name !== "require") {
      return;
    }

    const binding = path.scope.getBinding("require");
    const param = factoryPath.scope.getBinding("require");

    if (binding && param && binding === param) {
      found = true;
    }
  };

  factoryPath.traverse({
    MemberExpression: checkMember,
    OptionalMemberExpression: checkMember,
  });

  return found;
}

function findRequireRebinding(factoryPath) {
  let found = false;

  const declaresRequire = (params) =>
    params.some((param) => t.isIdentifier(param, { name: "require" }));

  factoryPath.traverse({
    Function(path) {
      if (!found && declaresRequire(path.node.params)) {
        found = true;
      }
    },
    CatchClause(path) {
      if (!found && t.isIdentifier(path.node.param, { name: "require" })) {
        found = true;
      }
    },
    VariableDeclarator(path) {
      if (t.isIdentifier(path.node.id, { name: "require" })) {
        found = true;
      }
    },
    FunctionDeclaration(path) {
      if (t.isIdentifier(path.node.id, { name: "require" })) {
        found = true;
      }
    },
    ClassDeclaration(path) {
      if (t.isIdentifier(path.node.id, { name: "require" })) {
        found = true;
      }
    },
  });

  return found;
}

export { hasBrowserifyParams, analyzeFactory };
