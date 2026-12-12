import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import { createStats } from "../../../model/stats.js";
import type { TransformStats } from "../../../model/stats.js";
import {
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_SHORTHAND,
  applySafely,
  candidateFromPath,
  createContext,
  fail,
  recordVerdict,
  staticMemberName,
} from "./shared.js";
import type { Es6Context } from "./shared.js";

/**
 * (e) 属性简写：`{ x: x }` → `{ x }`。
 *
 * 只处理普通数据属性；getter / setter / method / computed / `__proto__`
 * 都会改变描述符或原型语义，拒绝。
 */

/**
 * 只运行属性简写类别的 Babel pre-pass。
 *
 * 与 `es6SyntaxPass` 的 decision 契约一致（pass / kind / check / code 相同），
 * 但不触发 var→let、箭头、模板、解构、可选链等其它类别。P3-J 可在主
 * pipeline 之前单独接线；与完整 pass 同时运行是幂等的（已简写属性不会再次
 * 进入候选）。
 *
 */
export function shorthandPrePass({ stats }: { stats?: TransformStats } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: "es6-shorthand-prepass",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runShorthand(createContext(decisionStats, programPath));
        },
      },
    },
  };
}

/** 对 `{ x: x }` 候选执行属性简写恢复并记录裁决。 */
export function runShorthand(context: Es6Context) {
  const candidates: NodePath<t.ObjectProperty | t.ObjectMethod>[] = [];

  context.programPath.traverse({
    ObjectExpression(path) {
      for (const propertyPath of path.get("properties")) {
        if (!propertyPath?.node) {
          continue;
        }

        if (propertyPath.isSpreadElement()) {
          continue;
        }

        if (
          (propertyPath.isObjectProperty() && !propertyPath.node.shorthand) ||
          propertyPath.isObjectMethod()
        ) {
          candidates.push(propertyPath);
        }
      }
    },
  });

  for (const path of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);

    if (path.isObjectMethod()) {
      recordVerdict(context, candidate, {
        kind: KIND_SHORTHAND,
        verdict: "reject",
        check: "descriptor-difference",
        code:
          path.node.kind === "get" || path.node.kind === "set"
            ? "accessor"
            : "method-shorthand",
      });
      continue;
    }

    // `{ a: function (...) {...} }` → `{ a(...) {...} }`。方法与函数表达式
    // 的 `this` / `arguments` / `length` / 推断 `name` 相同，但方法不可
    // 构造、没有 `prototype`；只有证明对象是局部且函数身份不被观察时才
    // 接受。
    if (!path.node.shorthand && t.isFunctionExpression(path.node.value)) {
      applyMethodShorthand(context, candidate, path);
      continue;
    }

    const result = analyzeShorthand(path);

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: KIND_SHORTHAND,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    if (
      !applySafely(() => {
        Object.assign(path.node, {
          shorthand: true,
          value: t.cloneNode(path.node.key, true),
        });
      })
    ) {
      recordVerdict(context, candidate, {
        kind: KIND_SHORTHAND,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: KIND_SHORTHAND,
      verdict: "accept",
      check: "identifier-key-value",
      code: null,
    });
  }
}

function analyzeShorthand(path: NodePath<t.ObjectProperty>) {
  const property = path.node;

  if (property.computed) {
    return fail("descriptor-difference", "computed-key");
  }

  if (!t.isIdentifier(property.key)) {
    return fail("descriptor-difference", "non-identifier-key");
  }

  if (property.key.name === "__proto__") {
    return fail("descriptor-difference", "proto-key");
  }

  if (!t.isIdentifier(property.value)) {
    return fail("descriptor-difference", "non-identifier-value");
  }

  if (property.value.name !== property.key.name) {
    return fail("descriptor-difference", "key-value-differ");
  }

  return { ok: true as const };
}

/**
 * `{ a: function (x) { ... } }` → `{ a(x) { ... } }`。
 *
 * 形状差异只有三点：
 * - 方法不可 `new`，且没有 `prototype` 属性；
 * - 方法的 `this` / `arguments` / `length` / 推断 `name` 与函数表达式一致；
 * - 方法的源码文本不同（`Function.prototype.toString`）。
 *
 * 因此证明义务是：对象是**局部、不可重绑定**的绑定，且函数的**身份从未被
 * 观察**——只允许直接调用 `obj.a(...)`，或对成员赋值。任何读取、传参、
 * 返回、`new`、`prototype` / `name` / `length` 读取、解构、展开、反射
 * 调用都拒绝。
 */
function applyMethodShorthand(
  context: Es6Context,
  candidate: ReturnType<typeof candidateFromPath>,
  path: NodePath<t.ObjectProperty>
) {
  const result = analyzeMethodShorthand(path);

  if (!result.ok) {
    recordVerdict(context, candidate, {
      kind: KIND_SHORTHAND,
      verdict: "reject",
      check: result.check,
      code: result.code,
    });
    return;
  }

  const replacement = methodNodeOf(path);

  if (
    !replacement ||
    !applySafely(() => {
      path.replaceWith(replacement);
    })
  ) {
    recordVerdict(context, candidate, {
      kind: KIND_SHORTHAND,
      verdict: "reject",
      check: GUARD_ANALYSIS,
      code: CODE_APPLY_THREW,
    });
    return;
  }

  recordVerdict(context, candidate, {
    kind: KIND_SHORTHAND,
    verdict: "accept",
    check: "local-method-identity",
    code: "method-shorthand",
  });
}

function analyzeMethodShorthand(path: NodePath<t.ObjectProperty>) {
  const property = path.node;
  const value = property.value;

  if (property.computed) {
    return fail("descriptor-difference", "computed-key");
  }

  if (!(
    t.isIdentifier(property.key) ||
    t.isStringLiteral(property.key) ||
    t.isNumericLiteral(property.key)
  )) {
    return fail("descriptor-difference", "non-identifier-key");
  }

  if (t.isIdentifier(property.key) && property.key.name === "__proto__") {
    return fail("descriptor-difference", "proto-key");
  }

  if (!t.isFunctionExpression(value)) {
    return fail("supported-shape", "not-function");
  }

  if (value.id) {
    return fail("identity", "named-function");
  }

  if (readsArgumentsCallee(value.body)) {
    return fail("identity", "arguments-callee");
  }

  const objectPath = path.parentPath;

  if (!objectPath?.isObjectExpression()) {
    return fail("supported-shape", "not-object-literal");
  }

  const local = localObjectBindingOf(objectPath);

  if (!local.ok) {
    return local;
  }

  const usage = analyzeObjectUsage(local.binding);

  if (!usage.ok) {
    return usage;
  }

  const keyName = methodKeyName(property.key);

  if (keyName === null) {
    return fail("descriptor-difference", "non-identifier-key");
  }

  const bodyPath = path.get("value.body");

  if (Array.isArray(bodyPath) || !bodyPath.isBlockStatement()) {
    return fail("supported-shape", "unsupported-body");
  }

  return methodBodySafe(bodyPath, keyName);
}

function methodKeyName(key: t.ObjectProperty["key"]) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  return null;
}

/**
 * 方法体不得通过 `this` 观察方法自身的身份。
 *
 * 允许 `this.other` 的读取 / 写入 / 调用；拒绝：
 * - `this[<方法键>]`（读取方法函数值，进而可观察 `prototype` / `name`）；
 * - 动态键 `this[k]`（可能等于方法键）；
 * - 把 `this` 作为值传出（实参、返回、赋值、模板等），外部代码可据此
 *   读取 `this.<方法键>`。
 *
 * 普通嵌套函数的 `this` 是独立绑定，跳过；箭头函数继承外层 `this`，继续检查。
 */
function methodBodySafe(bodyPath: NodePath, keyName: string) {
  let unsafe: string | null = null;

  bodyPath.traverse({
    Function(inner) {
      if (!inner.isArrowFunctionExpression()) {
        inner.skip();
      }
    },
    ThisExpression(thisPath) {
      const parent = thisPath.parentPath;

      if (
        parent?.isMemberExpression() &&
        parent.node.object === thisPath.node
      ) {
        const key = staticMemberName(parent.node);

        if (key === null) {
          unsafe = "dynamic-this-key";
          thisPath.stop();
          return;
        }

        if (key === keyName) {
          unsafe = "method-self-reference";
          thisPath.stop();
        }

        return;
      }

      unsafe = "this-escape";
      thisPath.stop();
    },
  });

  return unsafe === null ? { ok: true as const } : fail("identity", unsafe);
}

function methodNodeOf(path: NodePath<t.ObjectProperty>) {
  const value = path.node.value;
  const key = path.node.key;

  if (!t.isFunctionExpression(value) || t.isPrivateName(key)) {
    return null;
  }

  if (!(
    t.isIdentifier(key) ||
    t.isStringLiteral(key) ||
    t.isNumericLiteral(key)
  )) {
    return null;
  }

  const method = t.objectMethod(
    "method",
    key,
    value.params,
    value.body,
    false,
    value.generator,
    value.async
  );

  t.inherits(method, path.node);

  if (value.returnType) {
    method.returnType = value.returnType;
  }

  if (value.typeParameters) {
    method.typeParameters = value.typeParameters;
  }

  return method;
}

/**
 * 对象字面量是否绑在函数局部的不可重绑定标识符上。
 *
 * Program 顶层对象不参与：顶层 `var` 会暴露到 `globalThis`，把成员函数
 * 换成方法后，宿主仍可通过全局名字观察 `new` / `prototype`。
 */
function localObjectBindingOf(objectPath: NodePath<t.ObjectExpression>) {
  const declaratorPath = objectPath.parentPath;

  if (
    !declaratorPath?.isVariableDeclarator() ||
    declaratorPath.node.init !== objectPath.node ||
    !t.isIdentifier(declaratorPath.node.id)
  ) {
    return fail("identity", "identity-escape");
  }

  const binding = declaratorPath.scope.getBinding(declaratorPath.node.id.name);

  if (!binding || binding.path?.node !== declaratorPath.node) {
    return fail("identity", "identity-escape");
  }

  if (binding.scope.path.isProgram()) {
    return fail("identity", "program-scope");
  }

  if (!binding.constant) {
    return fail("identity", "mutable-binding");
  }

  return { ok: true as const, binding };
}

/** 对象的每个引用都必须是直接成员调用或成员赋值。 */
function analyzeObjectUsage(binding: Binding) {
  for (const reference of binding.referencePaths) {
    if (!isAlive(reference)) {
      continue;
    }

    const memberPath = reference.parentPath;

    if (
      !memberPath?.isMemberExpression() ||
      memberPath.node.object !== reference.node
    ) {
      return fail("identity", "identity-escape");
    }

    const usePath = memberPath.parentPath;

    if (!usePath?.node) {
      return fail("identity", "identity-escape");
    }

    if (usePath.isNewExpression() && usePath.node.callee === memberPath.node) {
      return fail("constructibility", "new-call");
    }

    if (usePath.isCallExpression() && usePath.node.callee === memberPath.node) {
      continue;
    }

    if (
      usePath.isAssignmentExpression() &&
      usePath.node.left === memberPath.node &&
      usePath.node.operator === "="
    ) {
      continue;
    }

    if (
      usePath.isTaggedTemplateExpression() &&
      usePath.node.tag === memberPath.node
    ) {
      return fail("identity", "tagged-call");
    }

    return fail("identity", "identity-escape");
  }

  return { ok: true as const };
}

/** 函数体是否读取 `arguments.callee`（会暴露函数身份）。 */
function readsArgumentsCallee(node: t.Node) {
  let found = false;

  t.traverseFast(node, (child) => {
    if (found) {
      return;
    }

    if (
      child.type === "MemberExpression" &&
      t.isIdentifier(child.object) &&
      child.object.name === "arguments" &&
      ((t.isIdentifier(child.property) && child.property.name === "callee") ||
        (t.isStringLiteral(child.property) &&
          child.property.value === "callee"))
    ) {
      found = true;
    }
  });

  return found;
}
