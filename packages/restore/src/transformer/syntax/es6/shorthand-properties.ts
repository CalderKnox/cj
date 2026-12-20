import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import { createStats } from "../../../model/stats.js";
import type { TransformStats } from "../../../model/stats.js";
import {
  collectInlineDynamicScope,
  directOrWithScopeReason,
} from "../../inline/program-facts.js";
import {
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_PASS,
  KIND_SHORTHAND,
  applySafely,
  candidateFromPath,
  createContext,
  fail,
  hasDuplicateParameterNames,
  programCandidate,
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
  // 动态作用域下绑定 / 成员可达性不可判定：直接 eval 与 with 可使转换后的
  // 方法身份或对象绑定被字符串动态访问，与完整 pass 使用同一 fail-closed 契约。
  const dynamic = directOrWithScopeReason(
    collectInlineDynamicScope(context.programPath)
  );

  if (dynamic) {
    recordVerdict(context, programCandidate(), {
      kind: KIND_PASS,
      verdict: "reject",
      check: "dynamic-scope",
      code: dynamic,
    });
    return;
  }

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

  if (t.isStringLiteral(property.key) && property.key.value === "__proto__") {
    return fail("descriptor-difference", "proto-key");
  }

  if (!t.isFunctionExpression(value)) {
    return fail("supported-shape", "not-function");
  }

  const valuePath = path.get("value");

  if (Array.isArray(valuePath) || !valuePath.isFunctionExpression()) {
    return fail("supported-shape", "not-function");
  }

  if (value.id) {
    return fail("identity", "named-function");
  }

  if (hasDuplicateParameterNames(value.params)) {
    return fail("supported-shape", "duplicate-parameter");
  }

  const argumentsUnsafe = argumentsExposureReason(valuePath);

  if (argumentsUnsafe) {
    return fail("identity", argumentsUnsafe);
  }

  const objectPath = path.parentPath;

  if (!objectPath?.isObjectExpression()) {
    return fail("supported-shape", "not-object-literal");
  }

  const local = localObjectBindingOf(objectPath);

  if (!local.ok) {
    return local;
  }

  const members = analyzeObjectMembers(objectPath);

  if (!members.ok) {
    return members;
  }

  const usage = analyzeObjectUsage(local.binding, members.keys);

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

  return validateMemberFunctions(members);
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

/** 计算属性名在外层求值，只有参数和方法体引入新的 this 和 arguments。 */
function skipNestedFunctionScope(inner: NodePath<t.Function>) {
  if (inner.isArrowFunctionExpression()) {
    return;
  }

  if (inner.isObjectMethod() || inner.isClassMethod()) {
    inner.skipKey("params");
    inner.skipKey("body");
    return;
  }

  inner.skip();
}

/**
 * 方法体不得通过 `this` 观察对象上任何函数成员的身份。
 *
 * 允许读取 / 写入对象自身已证明非函数的成员；拒绝：
 * - 访问自身键（包括直接调用，方法/函数构造性差异可经 caller 等间接观察）；
 * - 访问同对象其它函数成员（返回、构造或读取函数值会泄漏其身份）；
 * - 访问继承键（原型可能被改写为 getter / 方法并观察转换后的函数）；
 * - 动态键 `this[k]`；
 * - 把 `this` 作为值传出。
 *
 * 普通嵌套函数的 `this` 是独立绑定，跳过；箭头函数继承外层 `this`，继续检查。
 */
function methodBodySafe(
  valuePath: NodePath,
  keyName: string,
  functionKeys: ReadonlySet<string>,
  dataKeys: ReadonlySet<string>
) {
  let unsafe: string | null = null;

  valuePath.traverse({
    Function: skipNestedFunctionScope,
    Super(superPath) {
      // 对象方法（getter / setter / 普通方法）的 `super` 沿对象原型查找：
      // 原型方法可能以 `this.a` 观察被转换函数，或 `super` 调用本身把
      // 函数身份带回调用方；函数属性不能静态证明无影响，保守拒绝。
      unsafe = "super-reference";
      superPath.stop();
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
          unsafe =
            thisMemberWriteReason(parent) === null
              ? "method-self-reference"
              : "identity-escape";
          thisPath.stop();
          return;
        }

        if (functionKeys.has(key)) {
          unsafe =
            thisMemberWriteReason(parent) === null
              ? "method-sibling-reference"
              : "identity-escape";
          thisPath.stop();
          return;
        }

        if (!dataKeys.has(key)) {
          unsafe = "inherited-this-key";
          thisPath.stop();
          return;
        }

        if (thisMemberWriteReason(parent) !== null) {
          unsafe = "identity-escape";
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

interface FunctionMember {
  readonly key: string;
  readonly path: NodePath;
}

interface ObjectMembers {
  readonly keys: ReadonlySet<string>;
  readonly dataKeys: ReadonlySet<string>;
  readonly functionKeys: ReadonlySet<string>;
  readonly functionMembers: readonly FunctionMember[];
}

/** 对象成员必须全是静态键的普通数据属性或可检查的函数成员。 */
function analyzeObjectMembers(objectPath: NodePath<t.ObjectExpression>) {
  const keys = new Set<string>();
  const dataKeys = new Set<string>();
  const functionKeys = new Set<string>();
  const functionMembers: FunctionMember[] = [];

  for (const propertyPath of objectPath.get("properties")) {
    const node = propertyPath?.node;

    if (!node) {
      return fail("supported-shape", "unsupported-property");
    }

    if (t.isSpreadElement(node)) {
      return fail("identity", "identity-escape");
    }

    if (t.isObjectMethod(node)) {
      if (node.computed) {
        return fail("descriptor-difference", "computed-key");
      }

      const key = methodKeyName(node.key);

      if (key === null) {
        return fail("descriptor-difference", "non-identifier-key");
      }

      if (key === "__proto__") {
        return fail("descriptor-difference", "proto-key");
      }

      keys.add(key);
      functionKeys.add(key);
      functionMembers.push({ key, path: propertyPath });
      continue;
    }

    if (!t.isObjectProperty(node)) {
      return fail("descriptor-difference", "non-data-property");
    }

    if (node.computed) {
      return fail("descriptor-difference", "computed-key");
    }

    const key = methodKeyName(node.key);

    if (key === null) {
      return fail("descriptor-difference", "non-identifier-key");
    }

    if (key === "__proto__") {
      return fail("descriptor-difference", "proto-key");
    }

    keys.add(key);

    const valuePath = propertyPath.get("value");

    if (Array.isArray(valuePath) || !valuePath.node) {
      return fail("supported-shape", "unsupported-property");
    }

    if (valuePath.isFunctionExpression()) {
      functionKeys.add(key);
      functionMembers.push({ key, path: valuePath });
      continue;
    }

    if (!isInertMemberValue(valuePath.node)) {
      return fail("identity", "identity-escape");
    }

    dataKeys.add(key);
  }

  return { ok: true as const, keys, dataKeys, functionKeys, functionMembers };
}

/** 非函数成员值必须静态不可调用且不能观察本对象自身的函数身份。 */
function isInertMemberValue(node: t.Node) {
  if (
    t.isNumericLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isRegExpLiteral(node) ||
    t.isTemplateLiteral(node) ||
    t.isObjectExpression(node) ||
    t.isArrayExpression(node) ||
    t.isClassExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isUnaryExpression(node) ||
    t.isBinaryExpression(node)
  ) {
    return true;
  }

  return node.type === "BigIntLiteral";
}

function validateMemberFunctions(members: ObjectMembers) {
  for (const member of members.functionMembers) {
    const result = methodBodySafe(
      member.path,
      member.key,
      members.functionKeys,
      members.dataKeys
    );

    if (!result.ok) {
      return result;
    }

    if (member.path.isObjectMethod() && member.path.node.kind === "get") {
      const getterResult = getterReturnSafe(member.path);

      if (!getterResult.ok) {
        return getterResult;
      }
    }
  }

  return { ok: true as const };
}

/**
 * getter 只能返回静态可证的非可调用原始值。
 *
 * 调用 `obj.getter()` 时，getter 返回的普通函数会以 `this === obj` 被调用，
 * 绕过 `methodBodySafe` 对嵌套普通函数独立 `this` 的跳过；因此只接受原始
 * 值返回（含无返回 / `undefined`），其余可调用或未知返回值保守拒绝。
 */
function getterReturnSafe(getterPath: NodePath<t.ObjectMethod>) {
  let unsafe = false;

  getterPath.traverse({
    Function(inner) {
      inner.skip();
    },
    ReturnStatement(returnPath) {
      const argument = returnPath.node.argument;

      if (argument && !isStaticPrimitiveAssignmentValue(argument, returnPath)) {
        unsafe = true;
        returnPath.stop();
      }
    },
  });

  return unsafe ? fail("identity", "identity-escape") : { ok: true as const };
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

/** 对象的每个引用都必须是对象自身静态键的直接成员调用或成员赋值。 */
function analyzeObjectUsage(binding: Binding, ownKeys: ReadonlySet<string>) {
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

    const memberKey = staticMemberName(memberPath.node);

    // 访问非自身键会落入原型链（可能被改写为 getter / 方法）；动态键无法
    // 排除命中被转换的成员身份。
    if (memberKey === null || !ownKeys.has(memberKey)) {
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
      usePath.node.left === memberPath.node
    ) {
      if (
        usePath.node.operator === "=" &&
        isStaticPrimitiveAssignmentValue(usePath.node.right, usePath)
      ) {
        continue;
      }

      return fail("identity", "identity-escape");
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

/**
 * `this.x` 只能作为读取或静态原始值直接写入使用。
 *
 * 写入已有数据键的可调用值会让方法体在后续调用中观察被转换函数与普通函数
 * 的 `prototype` / 可构造性差异；复合赋值、更新、删除、解构与 for-in/of
 * 左值同样不是可直接证明的原始值写入，保守拒绝。
 */
function thisMemberWriteReason(memberPath: NodePath<t.MemberExpression>) {
  const parent = memberPath.parentPath;

  if (!parent?.node) {
    return null;
  }

  if (parent.isAssignmentExpression()) {
    if (parent.node.left !== memberPath.node) {
      return null;
    }

    return parent.node.operator === "=" &&
      isStaticPrimitiveAssignmentValue(parent.node.right, parent)
      ? null
      : "identity-escape";
  }

  if (parent.isUpdateExpression() && parent.node.argument === memberPath.node) {
    return "identity-escape";
  }

  if (
    parent.isUnaryExpression() &&
    parent.node.operator === "delete" &&
    parent.node.argument === memberPath.node
  ) {
    return "identity-escape";
  }

  if (parent.isForInStatement() && parent.node.left === memberPath.node) {
    return "identity-escape";
  }

  if (parent.isForOfStatement() && parent.node.left === memberPath.node) {
    return "identity-escape";
  }

  if (isDestructuringWriteTarget(memberPath)) {
    return "identity-escape";
  }

  return null;
}

/** 成员表达式是否位于赋值 / for-in/of 左侧的解构目标中。 */
function isDestructuringWriteTarget(memberPath: NodePath) {
  let current: NodePath | null = memberPath;

  while (current?.node) {
    const parent: NodePath | null = current.parentPath;

    if (!parent?.node) {
      return false;
    }

    if (parent.isAssignmentExpression()) {
      return parent.node.left === current.node;
    }

    if (parent.isForInStatement() || parent.isForOfStatement()) {
      return parent.node.left === current.node;
    }

    if (parent.isVariableDeclarator()) {
      return parent.node.id === current.node;
    }

    if (
      parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      parent.isAssignmentPattern() ||
      parent.isRestElement()
    ) {
      current = parent;
      continue;
    }

    if (
      parent.isObjectProperty() &&
      parent.parentPath?.isObjectPattern() &&
      parent.node.value === current.node
    ) {
      current = parent;
      continue;
    }

    return false;
  }

  return false;
}

const PRIMITIVE_UNARY_OPERATORS: ReadonlySet<string> = new Set([
  "-",
  "+",
  "~",
  "!",
  "void",
  "typeof",
]);

/**
 * 当前引用可见的作用域链中是否存在可能遮蔽 / Annex B 提升该名字的声明。
 *
 * Babel 对块级函数声明（`{ function next() {} }`、switch case 等）可能只登记
 * 块作用域绑定，导致外层 `var` / 未绑定全局名看起来恒定；sloppy 模式下
 * Annex B 会把块级函数提升为函数级 `var`。这里保守扫描每个祖先函数 /
 * Program 作用域内（不进入嵌套函数）的所有 `FunctionDeclaration` 与 `var`
 * 声明，遇到同名即拒绝。
 */
function hasHoistableDeclaration(
  path: NodePath | null | undefined,
  name: string
) {
  let scope = path?.scope ?? null;

  while (scope) {
    const scopePath = scope.path;

    if (
      scopePath.isProgram() ||
      scopePath.isFunction() ||
      scopePath.isStaticBlock()
    ) {
      if (
        scopePath.isFunctionDeclaration() &&
        scopePath.node.id?.name === name
      ) {
        return true;
      }

      let found = false;

      scopePath.traverse({
        Function(inner) {
          if (inner.isFunctionDeclaration() && inner.node.id?.name === name) {
            found = true;
            inner.stop();
            return;
          }

          inner.skip();
        },
        Class(inner) {
          inner.skip();
        },
        VariableDeclaration(declaration) {
          if (
            declaration.node.kind === "var" &&
            Object.keys(t.getBindingIdentifiers(declaration.node)).includes(
              name
            )
          ) {
            found = true;
            declaration.stop();
          }
        },
      });

      if (found) {
        return true;
      }
    }

    scope = scope.parent ?? null;
  }

  return false;
}

/**
 * 赋值右侧是否静态可证为不可调用原始值。
 *
 * 接受原始字面量、无 tag 模板串、结果为原始值的 unary / binary 表达式，以及
 * 未绑定的 `undefined` / `NaN` / `Infinity` 或非 Program 作用域内的不可变
 * `const` 原始值绑定；函数、对象、条件 / 逻辑 / 序列结果、调用返回值、var /
 * let / 参数、被 Annex B 块级函数或同名 var 声明的别名一律拒绝。
 */
function isStaticPrimitiveAssignmentValue(
  node: t.Node | null | undefined,
  path: NodePath | null | undefined,
  seen = new Set<Binding>()
): boolean {
  if (!node) {
    return false;
  }

  if (
    t.isNumericLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    node.type === "BigIntLiteral" ||
    t.isTemplateLiteral(node) ||
    t.isBinaryExpression(node)
  ) {
    return true;
  }

  if (t.isUnaryExpression(node)) {
    return PRIMITIVE_UNARY_OPERATORS.has(node.operator);
  }

  if (!t.isIdentifier(node)) {
    return false;
  }

  const binding = path?.scope.getBinding(node.name);

  if (!binding) {
    return (
      (node.name === "undefined" ||
        node.name === "NaN" ||
        node.name === "Infinity") &&
      !hasHoistableDeclaration(path, node.name)
    );
  }

  if (
    !binding.constant ||
    binding.kind !== "const" ||
    binding.scope.path.isProgram() ||
    seen.has(binding) ||
    hasHoistableDeclaration(path, node.name)
  ) {
    return false;
  }

  const bindingPath = binding.path;

  if (!bindingPath?.isVariableDeclarator()) {
    return false;
  }

  const declarationPath = bindingPath.parentPath;

  if (
    !declarationPath?.isVariableDeclaration() ||
    declarationPath.node.kind !== "const"
  ) {
    return false;
  }

  const id = bindingPath.node.id;

  if (!t.isIdentifier(id) || id.name !== node.name) {
    return false;
  }

  const init = bindingPath.node.init;

  if (!init) {
    return false;
  }

  seen.add(binding);

  try {
    return isStaticPrimitiveAssignmentValue(init, bindingPath, seen);
  } finally {
    seen.delete(binding);
  }
}

/** 能够真正遮蔽隐式 `arguments` 对象的绑定种类（`var` / `hoisted` 不算）。 */
const ARGUMENTS_SHADOWING_BINDING_KINDS: ReadonlySet<string> = new Set([
  "param",
  "let",
  "const",
  "module",
]);

/**
 * 方法的作用域（参数默认值 + 函数体）是否通过 `arguments` 暴露函数身份。
 *
 * 方法简写与函数表达式的 `arguments` 不同点只在 `arguments.callee`（以及把
 * `arguments` 传出后间接读取 `callee`）：它返回函数对象本身，而方法不可构造、
 * 没有 `prototype`。因此只允许静态无法成为 `callee` 的属性读取；动态键、
 * 模板键、别名逃逸与非 `callee` 标识符读取以外的用法全部拒绝。嵌套普通函数
 * 拥有自己的 `arguments`，跳过；箭头函数继承外层 `arguments`，继续检查。
 */
function argumentsExposureReason(valuePath: NodePath<t.FunctionExpression>) {
  let unsafe: string | null = null;

  valuePath.traverse({
    Function: skipNestedFunctionScope,
    Identifier(identifierPath) {
      if (identifierPath.node.name !== "arguments") {
        return;
      }

      if (!identifierPath.isReferencedIdentifier?.()) {
        return;
      }

      if (identifierPath.isBindingIdentifier?.()) {
        return;
      }

      // 局部 / 参数词法绑定遮蔽隐式 arguments 对象时，读取的不是函数身份。
      // `var arguments` 不创建独立遮蔽绑定：无初始化器或 `var arguments =
      // arguments` 时仍指向 arguments 对象，`arguments.callee` 仍会暴露函数
      // 身份，因此只有确定遮蔽的声明种类才可以放行。
      const argumentsBinding = identifierPath.scope.getBinding("arguments");

      if (
        argumentsBinding &&
        ARGUMENTS_SHADOWING_BINDING_KINDS.has(argumentsBinding.kind)
      ) {
        return;
      }

      const reason = argumentsReferenceReason(identifierPath);

      if (reason) {
        unsafe = reason;
        identifierPath.stop();
      }
    },
  });

  return unsafe;
}

function argumentsReferenceReason(identifierPath: NodePath<t.Identifier>) {
  const parent = identifierPath.parentPath;

  if (!parent?.node) {
    return "arguments-escape";
  }

  const isMember = parent.isMemberExpression();
  const isOptionalMember = parent.isOptionalMemberExpression?.() === true;

  if (!isMember && !isOptionalMember) {
    return "arguments-escape";
  }

  // SAFETY: the runtime branch above narrowed the parent to a member expression.
  const member = parent.node as t.MemberExpression | t.OptionalMemberExpression;

  if (member.object !== identifierPath.node) {
    return "arguments-escape";
  }

  if (!member.computed) {
    if (!t.isIdentifier(member.property)) {
      return "arguments-callee";
    }

    return member.property.name === "callee" ? "arguments-callee" : null;
  }

  switch (member.property.type) {
    case "StringLiteral": {
      return member.property.value === "callee" ? "arguments-callee" : null;
    }

    case "NumericLiteral": {
      return null;
    }

    case "TemplateLiteral": {
      if (member.property.expressions.length !== 0) {
        return "arguments-callee";
      }

      const quasi = member.property.quasis[0];
      const name = quasi?.value.cooked ?? quasi?.value.raw;

      return name === "callee" ? "arguments-callee" : null;
    }

    default: {
      // 计算键无法静态排除 "callee"。
      return "arguments-callee";
    }
  }
}
