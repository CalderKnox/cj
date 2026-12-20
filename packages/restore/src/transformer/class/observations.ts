import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { dynamicScopeReason } from "@cj/core/utils/globals.js";

import { memberPropertyName, objectChainHasMethod } from "./ast.js";
import {
  CODE_CONSTRUCTOR_ESCAPE,
  CODE_DYNAMIC_MEMBER,
  CODE_ENUMERABLE_OBSERVATION,
  CODE_EVAL,
  CODE_METHOD_ESCAPE,
  CODE_NAME_LENGTH,
  CODE_PRIVATE_FIELD,
  CODE_PROTOTYPE_ESCAPED,
  CODE_PROTOTYPE_REFLECTION,
  CODE_WITH_STATEMENT,
  FUNCTION_IDENTITY_MEMBERS,
  GUARD_CLASS_SYNTAX,
  GUARD_CONSTRUCTOR_IDENTITY,
  GUARD_DYNAMIC_SCOPE,
  GUARD_FUNCTION_SIGNATURE,
  GUARD_PROPERTY_DESCRIPTOR,
  GUARD_PROTOTYPE_IDENTITY,
  NAME_LENGTH,
  PRIVATE_BINDINGS,
  mappedRefusal,
} from "./constants.js";
import { reject } from "./decisions.js";
import {
  collectReflectionAliases,
  reflectionCallRefusal,
  reflectionCallTargets,
} from "./reflection-aliases.js";

/**
 * 全范围观测盲区守卫：原型 / 描述符 / 枚举 / 私有字段 / 方法函数逃逸。
 *
 * 使用 Program 作用域（而不是候选所在函数）是有意的保守选择：只要同一
 * script 中出现这些观测方式，就认为身份 / 描述符可能被观察。
 *
 */
export function findScopeObservations(
  programPath: NodePath<t.Program>,
  {
    methodNames,
    allowedMemberNodes,
    allowedPrototypeNodes,
  }: {
    methodNames: ReadonlySet<string>;
    allowedMemberNodes: ReadonlySet<t.Node>;
    allowedPrototypeNodes: ReadonlySet<t.Node>;
  }
) {
  let issue: ReturnType<typeof reject> | null = null;

  const dynamicReason = dynamicScopeReason(programPath);

  if (dynamicReason === "direct-eval") {
    return reject(GUARD_DYNAMIC_SCOPE, CODE_EVAL);
  }

  if (dynamicReason === "with-statement") {
    return reject(GUARD_DYNAMIC_SCOPE, CODE_WITH_STATEMENT);
  }

  const reflectionAliases = collectReflectionAliases(programPath);

  const observeCall = (calleePath: NodePath) => {
    if (issue) {
      return;
    }

    const mapped = reflectionCallRefusal(calleePath, reflectionAliases);

    if (mapped) {
      issue = reject(mapped[0], mapped[1]);
    }
  };

  const observeReflectGet = (
    callPath: NodePath<t.CallExpression | t.OptionalCallExpression>
  ) => {
    if (!issue) {
      issue = reflectGetObservationIssue(
        callPath,
        reflectionAliases,
        methodNames
      );
    }
  };

  const observeMember = (path: NodePath<t.Node>) => {
    if (!issue) {
      issue = memberObservationIssue(
        path,
        reflectionAliases,
        allowedMemberNodes,
        allowedPrototypeNodes,
        methodNames
      );
    }
  };

  programPath.traverse({
    ForInStatement() {
      issue ??= reject(GUARD_PROPERTY_DESCRIPTOR, CODE_ENUMERABLE_OBSERVATION);
    },
    CallExpression(path) {
      observeCall(path.get("callee"));
      observeReflectGet(path);
    },
    OptionalCallExpression(path) {
      observeCall(path.get("callee"));
      observeReflectGet(path);
    },
    ObjectPattern(path) {
      if (issue) {
        return;
      }

      // `const { method } = new Foo()` reads the inherited method through a
      // destructuring GetValue and extracts the function value without any
      // `instance.method` member expression for the member guard to see.
      for (const property of path.node.properties) {
        if (!t.isObjectProperty(property)) {
          continue;
        }

        const key = objectPropertyKey(property);

        if (key === null && property.computed) {
          issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_DYNAMIC_MEMBER);
          return;
        }

        if (key === "constructor") {
          issue = reject(GUARD_CONSTRUCTOR_IDENTITY, CODE_CONSTRUCTOR_ESCAPE);
          return;
        }

        if (key === "caller" || key === "arguments") {
          issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
          return;
        }

        if (key === "__proto__") {
          issue = reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION);
          return;
        }

        if (key !== null && methodNames.has(key)) {
          issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
          return;
        }
      }
    },
    MemberExpression(path) {
      observeMember(path);
    },
    OptionalMemberExpression(path) {
      observeMember(path);
    },
    Identifier(path) {
      if (issue || !path.isReferencedIdentifier()) {
        return;
      }

      if (PRIVATE_BINDINGS.has(path.node.name)) {
        issue = reject(GUARD_CLASS_SYNTAX, CODE_PRIVATE_FIELD);
        return;
      }

      // 解构 / 赋值得到的反射方法别名（`const { getOwnPropertyDescriptor: d }
      // = Object`）作为值传入 Reflect.apply 等调用时同样需要拒绝。
      const reflectionIssue = reflectionReferenceIssue(path, reflectionAliases);

      if (reflectionIssue) {
        issue = reflectionIssue;
      }
    },
  });

  return issue;
}

/** Reflect.get 可读取的函数引用键；持有这些函数后可间接完成描述符 / 调用观测。 */
const REFLECT_INVOCATION_KEYS = new Set([
  "get",
  "apply",
  "construct",
  "call",
  "bind",
  "getOwnPropertySymbols",
]);

function reflectGetObservationIssue(
  callPath: NodePath<t.CallExpression | t.OptionalCallExpression>,
  reflectionAliases: ReturnType<typeof collectReflectionAliases>,
  methodNames: ReadonlySet<string>
) {
  const calleePath = callPath.get("callee");
  const targets = reflectionCallTargets(calleePath, reflectionAliases);

  if (
    !targets.some(
      ({ object, property }) => object === "Reflect" && property === "get"
    )
  ) {
    return null;
  }

  const callee = calleePath.node;
  const accessor =
    t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)
      ? memberPropertyName(callee)
      : null;

  if (accessor === "bind" || accessor === "apply") {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
  }

  const offset = accessor === "call" ? 1 : 0;
  const args = callPath.get("arguments");
  const keyArg = args[offset + 1];

  if (!keyArg) {
    // 缺失键会被 ToPropertyKey(undefined) 隐式转换成 "undefined"，无法
    // 排除命中同名方法，按动态键失败关闭。
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_DYNAMIC_MEMBER);
  }

  const key = keyArg.isSpreadElement()
    ? null
    : staticCallPropertyKey(keyArg.node);

  if (key === null) {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_DYNAMIC_MEMBER);
  }

  const keyIssue = reflectionKeyIssue(key);

  if (keyIssue) {
    return keyIssue;
  }

  if (NAME_LENGTH.has(key)) {
    const target = args[offset]?.node;

    return target && objectChainHasMethod(target, methodNames)
      ? reject(GUARD_FUNCTION_SIGNATURE, CODE_NAME_LENGTH)
      : null;
  }

  return methodNames.has(key)
    ? reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE)
    : null;
}

function memberObservationIssue(
  path: NodePath<t.Node>,
  reflectionAliases: ReturnType<typeof collectReflectionAliases>,
  allowedMemberNodes: ReadonlySet<t.Node>,
  allowedPrototypeNodes: ReadonlySet<t.Node>,
  methodNames: ReadonlySet<string>
) {
  const node = path.node;

  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }

  const property = memberPropertyName(node);

  // 计算键成员访问（`obj[key]` / `obj?.[key]`）可能动态读到方法函数或
  // 原型；没有静态键就无法证明 name / length / 身份未被观察。
  if (node.computed && property === null) {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_DYNAMIC_MEMBER);
  }

  // 反射方法本身作为值读取（`Reflect.apply(Object.getOwnPropertyDescriptor,
  // ...)` / 别名参数）会绕过调用点的反射守卫，等价于直接观测 / 改写。
  const reflectionIssue = reflectionReferenceIssue(path, reflectionAliases);

  if (reflectionIssue) {
    return reflectionIssue;
  }

  const callerIssue = callerArgumentsMemberIssue(
    path.parentPath,
    property,
    node,
    allowedMemberNodes,
    methodNames
  );

  if (callerIssue) {
    return callerIssue;
  }

  // 除已吸收的 `Foo.prototype` 方法赋值外，任何原型读取都拒绝：
  // `inst.constructor.prototype`、`Object.prototype` 等都会绕开
  // 构造器绑定的引用检查。
  if (property === "prototype" && !allowedPrototypeNodes.has(node)) {
    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
  }

  if (property === "__proto__") {
    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION);
  }

  if (property && NAME_LENGTH.has(property)) {
    return objectChainHasMethod(node.object, methodNames)
      ? reject(GUARD_FUNCTION_SIGNATURE, CODE_NAME_LENGTH)
      : null;
  }

  if (property && FUNCTION_IDENTITY_MEMBERS.has(property)) {
    return objectChainHasMethod(node.object, methodNames)
      ? reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE)
      : null;
  }

  // `instance.constructor` / `this.constructor` exposes the constructor
  // function itself (class vs function observably differs for calls,
  // prototype descriptors and toString).
  if (property === "constructor") {
    return reject(GUARD_CONSTRUCTOR_IDENTITY, CODE_CONSTRUCTOR_ESCAPE);
  }

  if (!property || !methodNames.has(property)) {
    return null;
  }

  if (allowedMemberNodes.has(node)) {
    return null;
  }

  // 方法函数值只允许作为直接调用 callee（`obj.m()` / `obj?.m()`），
  // 否则视为逃逸。
  const parentPath = path.parentPath;

  if (
    (parentPath?.isCallExpression?.() ||
      parentPath?.isOptionalCallExpression?.()) &&
    parentPath.node.callee === node
  ) {
    return null;
  }

  return reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
}

/** Reflect.get / call / apply 特殊键的统一拒绝（含 strict caller / arguments）。 */
function reflectionKeyIssue(key: string) {
  if (key === "caller" || key === "arguments") {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
  }

  if (key === "constructor") {
    return reject(GUARD_CONSTRUCTOR_IDENTITY, CODE_CONSTRUCTOR_ESCAPE);
  }

  if (key === "__proto__") {
    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION);
  }

  if (key === "prototype") {
    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
  }

  const mapped =
    mappedRefusal({ object: "Object", property: key }) ??
    mappedRefusal({ object: "Reflect", property: key });

  if (mapped) {
    return reject(mapped[0], mapped[1]);
  }

  if (REFLECT_INVOCATION_KEYS.has(key)) {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
  }

  return null;
}

/** 反射方法引用 / 别名作为值出现时的统一拒绝。 */
function reflectionReferenceIssue(
  path: NodePath,
  aliases: ReturnType<typeof collectReflectionAliases>
) {
  const mapped = reflectionCallRefusal(path, aliases);

  return mapped ? reject(mapped[0], mapped[1]) : null;
}

/** class 严格模式下的 caller / arguments 观察拒绝；允许已吸收节点与同名方法直接调用。 */
function callerArgumentsMemberIssue(
  parentPath: NodePath | null,
  property: string | null,
  node: t.MemberExpression | t.OptionalMemberExpression,
  allowedMemberNodes: ReadonlySet<t.Node>,
  methodNames: ReadonlySet<string>
) {
  if (property !== "caller" && property !== "arguments") {
    return null;
  }

  const invoked =
    (parentPath?.isCallExpression?.() ||
      parentPath?.isOptionalCallExpression?.()) &&
    parentPath.node.callee === node;

  if (allowedMemberNodes.has(node) || (invoked && methodNames.has(property))) {
    return null;
  }

  return reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
}

/** Static property key of a call argument (non-computed / literal). */
function staticCallPropertyKey(node: t.Node | null | undefined) {
  let value = node;

  while (value && t.isParenthesizedExpression(value)) {
    value = value.expression;
  }

  if (!value) {
    return null;
  }

  if (t.isStringLiteral(value) || t.isNumericLiteral(value)) {
    return String(value.value);
  }

  if (t.isTemplateLiteral(value) && value.expressions.length === 0) {
    const quasi = value.quasis[0];

    return quasi?.value.cooked ?? quasi?.value.raw ?? null;
  }

  return null;
}

/** Static property key of an ObjectPattern property (non-computed or string). */
function objectPropertyKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  return null;
}
