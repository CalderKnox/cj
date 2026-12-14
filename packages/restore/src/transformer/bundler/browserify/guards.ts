import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { isLiteralModuleId, isStaticProperty, rootIdentifier } from "./ast.js";
import { DYNAMIC_SCOPE_NAMES, HOST_MODULES } from "./constants.js";
import type { BrowserifyRequireEdge } from "./types.js";

/** Rejection payload for a Browserify factory guard. */
export interface FactoryReject {
  readonly ok: false;
  readonly check: string;
  readonly code: string;
  readonly reason: string;
}

/** Accepted static `require` edges for a Browserify factory. */
export interface FactoryAccepted {
  readonly ok: true;
  readonly edges: BrowserifyRequireEdge[];
}

/** Browserify factory 的静态守卫与 require 边分析。 */

/* -------------------------------------------------------------------------- *
 * Factory analysis
 * -------------------------------------------------------------------------- */

function hasBrowserifyParams(fn: t.Function) {
  const names = ["require", "module", "exports"];

  return (
    fn.params.length === 3 &&
    fn.params.every(
      (param, index) => t.isIdentifier(param) && param.name === names[index]
    )
  );
}

function analyzeFactory({
  id,
  factoryPath,
  moduleIds,
}: {
  readonly id: string;
  readonly factoryPath: NodePath<
    t.FunctionExpression | t.ArrowFunctionExpression
  > | null;
  readonly moduleIds: ReadonlySet<string>;
}) {
  if (!factoryPath) {
    return rejectFactory("factory-signature", "path", `无法解析模块 ${id}`);
  }

  const facts = inspectFactory(factoryPath);

  if (facts.scopeIssue) {
    return rejectFactory(
      "module-scope",
      facts.scopeIssue,
      "模块体使用了不支持的动态作用域 / this 形态"
    );
  }

  if (facts.dynamicProperty) {
    return rejectFactory(
      "static-property",
      "dynamic-property",
      `模块 ${id} 存在动态属性读取`
    );
  }

  if (facts.introspection) {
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

  if (facts.rebinding) {
    return rejectFactory(
      "require-binding",
      "rebinding",
      `模块 ${id} 内重新声明了 require`
    );
  }

  const edges: BrowserifyRequireEdge[] = [];

  for (const reference of binding.referencePaths) {
    const parent = reference.parentPath;

    if (!parent?.isCallExpression() || parent.node.callee !== reference.node) {
      return rejectFactory(
        "require-binding",
        "alias",
        `模块 ${id} 把 require 用作别名 / 值`
      );
    }

    const call = parent.node;

    if (call.arguments.length !== 1) {
      return rejectFactory(
        "static-require",
        "arity",
        `模块 ${id} 的 require 调用参数数量不为 1`
      );
    }

    const argument = call.arguments[0];

    if (!isLiteralModuleId(argument)) {
      return rejectFactory(
        "static-require",
        "non-literal",
        `模块 ${id} 的 require 实参不是字面量`
      );
    }

    const target = String(argument.value);

    if (!moduleIds.has(target)) {
      return rejectFactory(
        "module-graph",
        HOST_MODULES.has(target) ? "host-module" : "external-module",
        `模块 ${id} require 了外部模块 "${target}"`
      );
    }

    edges.push({
      to: target,
      start:
        typeof call.start === "number" && Number.isFinite(call.start)
          ? call.start
          : null,
      end:
        typeof call.end === "number" && Number.isFinite(call.end)
          ? call.end
          : null,
    });
  }

  const accepted: FactoryAccepted = { ok: true, edges };

  return accepted;
}

function rejectFactory(check: string, code: string, reason: string) {
  const failure: FactoryReject = { ok: false, check, code, reason };

  return failure;
}

interface FactoryFacts {
  scopeIssue: string | null;
  dynamicProperty: boolean;
  introspection: boolean;
  rebinding: boolean;
}

/** 一次遍历收集工厂守卫事实；调用方按固定优先级选取拒绝原因。 */
function inspectFactory(
  factoryPath: NodePath<t.FunctionExpression | t.ArrowFunctionExpression>
) {
  const facts: FactoryFacts = {
    scopeIssue: null,
    dynamicProperty: false,
    introspection: false,
    rebinding: false,
  };

  function checkMember(
    path: NodePath<t.MemberExpression | t.OptionalMemberExpression>
  ) {
    const { computed, object, property } = path.node;
    const dynamic = computed && !isStaticProperty(property);
    const introspection =
      !computed &&
      t.isIdentifier(property) &&
      ["toString", "name", "length", "caller", "arguments"].includes(
        property.name
      );
    if (!dynamic && !introspection) {
      return;
    }
    const base = rootIdentifier(object);
    if (!base || !["module", "exports", "require"].includes(base.name)) {
      return;
    }
    const param = factoryPath.scope.getBinding(base.name);
    if (param && path.scope.getBinding(base.name) === param) {
      facts.dynamicProperty ||= dynamic;
      facts.introspection ||= introspection && base.name === "require";
    }
  }

  factoryPath.traverse({
    MemberExpression: checkMember,
    OptionalMemberExpression: checkMember,
    ThisExpression() {
      facts.scopeIssue = "this";
    },
    WithStatement() {
      facts.scopeIssue = "with";
    },
    Identifier(path) {
      if (facts.scopeIssue) {
        return;
      }
      const { name } = path.node;
      if (name === "arguments") {
        facts.scopeIssue = "arguments";
      } else if (
        DYNAMIC_SCOPE_NAMES.has(name) &&
        !path.scope.getBinding(name)
      ) {
        facts.scopeIssue = name === "eval" ? "eval" : "function-constructor";
      }
    },
    NewExpression(path) {
      if (
        !facts.scopeIssue &&
        t.isIdentifier(path.node.callee, { name: "Function" }) &&
        !path.scope.getBinding("Function")
      ) {
        facts.scopeIssue = "function-constructor";
      }
    },
    Function(path) {
      facts.rebinding ||=
        path.node.params.some((param) =>
          t.isIdentifier(param, { name: "require" })
        ) ||
        (t.isFunctionDeclaration(path.node) &&
          t.isIdentifier(path.node.id, { name: "require" }));
    },
    CatchClause(path) {
      facts.rebinding ||= t.isIdentifier(path.node.param, { name: "require" });
    },
    VariableDeclarator(path) {
      facts.rebinding ||= t.isIdentifier(path.node.id, { name: "require" });
    },
    ClassDeclaration(path) {
      facts.rebinding ||= t.isIdentifier(path.node.id, { name: "require" });
    },
  });
  return facts;
}

export { hasBrowserifyParams, analyzeFactory };
