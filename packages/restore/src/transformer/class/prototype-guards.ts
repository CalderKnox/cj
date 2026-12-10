import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import {
  isAccessorDescriptor,
  memberCalleeName,
  memberPropertyName,
} from "./ast.js";
import {
  CALL_APPLY_BIND,
  CODE_ACCESSOR,
  CODE_CALL_APPLY_BIND,
  CODE_CALL_WITHOUT_NEW,
  CODE_CONSTRUCTOR_ESCAPE,
  CODE_INSTANCEOF,
  CODE_NAME_LENGTH,
  CODE_PROTOTYPE_ESCAPED,
  CODE_PROTOTYPE_REPLACED,
  CODE_STATIC_MEMBER,
  CONSTRUCTOR_RESERVED_MEMBERS,
  GUARD_CLASS_SYNTAX,
  GUARD_CONSTRUCTOR_IDENTITY,
  GUARD_FUNCTION_SIGNATURE,
  GUARD_PROTOTYPE_IDENTITY,
  GUARD_PROPERTY_DESCRIPTOR,
  GUARD_SLOPPY_THIS,
  NAME_LENGTH,
  REFLECT_MEMBERS,
  REFLECT_OBJECT,
} from "./constants.js";
import { reject } from "./decisions.js";

/** 原型用法分类结果：拒绝原因或可吸收的方法赋值。 */
export type PrototypeUseClassification =
  | ReturnType<typeof reject>
  | {
      kind: "assignment";
      assignmentPath: NodePath<t.AssignmentExpression>;
      memberPath: NodePath<t.MemberExpression>;
      protoPath: NodePath<t.MemberExpression>;
      key: string | null;
      computed: boolean;
      rhsPath: NodePath;
    };

/**
 * prototype 身份 / 逃逸与构造器引用守卫。
 *
 * 只允许两种用法：`new Foo(...)`，以及被 `class.js` 吸收的
 * `Foo.prototype.method = function ...` 赋值 LHS。其余一律拒绝。
 */

/**
 * 判断一条原型成员表达式（`Foo.prototype`）的用法。
 *
 * @param {import("@babel/traverse").NodePath} protoPath
 */
export function classifyPrototypeUse(protoPath: NodePath<t.MemberExpression>) {
  const parentPath = protoPath.parentPath;

  if (!parentPath?.node) {
    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
  }

  // `Foo.prototype = ...`：替换整个原型对象 = 继承 / 原型链变更。
  if (
    parentPath.isAssignmentExpression() &&
    parentPath.node.left === protoPath.node
  ) {
    return reject(GUARD_CLASS_SYNTAX, CODE_PROTOTYPE_REPLACED);
  }

  // `Foo.prototype.method...`
  if (
    parentPath.isMemberExpression() &&
    parentPath.node.object === protoPath.node
  ) {
    const grandParent = parentPath.parentPath;
    const observation = grandParent?.isMemberExpression?.()
      ? memberPropertyName(grandParent.node)
      : null;

    if (observation && NAME_LENGTH.has(observation)) {
      return reject(GUARD_FUNCTION_SIGNATURE, CODE_NAME_LENGTH);
    }

    if (
      grandParent?.isCallExpression?.() &&
      grandParent.node.callee === parentPath.node
    ) {
      return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
    }

    if (
      grandParent?.isAssignmentExpression?.() &&
      grandParent.node.left === parentPath.node &&
      grandParent.node.operator === "="
    ) {
      const classification: PrototypeUseClassification = {
        kind: "assignment",
        assignmentPath: grandParent,
        memberPath: parentPath,
        protoPath,
        key: memberPropertyName(parentPath.node),
        computed: parentPath.node.computed,
        rhsPath: grandParent.get("right"),
      };

      return classification;
    }

    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
  }

  // `Object.defineProperty(Foo.prototype, ...)` 等。
  if (
    parentPath.isCallExpression() &&
    parentPath.node.arguments.includes(protoPath.node)
  ) {
    const callee = memberCalleeName(parentPath.get("callee"));
    const mapped = callee ? mappedRefusal(callee) : null;

    // getter / setter 描述符比普通数据属性定义更明确地改变观测面。
    if (
      callee?.object === "Object" &&
      callee.property === "defineProperty" &&
      isAccessorDescriptor(parentPath.get("arguments")[2])
    ) {
      return reject(GUARD_PROPERTY_DESCRIPTOR, CODE_ACCESSOR);
    }

    if (mapped) {
      return reject(...mapped);
    }

    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
  }

  return reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);
}

/**
 * 判断构造函数绑定的一个非原型引用是否合法（只允许 `new Foo(...)`）。
 *
 */
export function classifyConstructorReference(refPath: NodePath) {
  const parentPath = refPath.parentPath;

  if (!parentPath?.node) {
    return reject(GUARD_CONSTRUCTOR_IDENTITY, CODE_CONSTRUCTOR_ESCAPE);
  }

  // `new Foo(...)` 是唯一允许的构造器调用。
  if (parentPath.isNewExpression() && parentPath.node.callee === refPath.node) {
    return null;
  }

  if (
    parentPath.isBinaryExpression({ operator: "instanceof" }) &&
    parentPath.node.right === refPath.node
  ) {
    return reject(GUARD_PROTOTYPE_IDENTITY, CODE_INSTANCEOF);
  }

  if (
    parentPath.isMemberExpression() &&
    parentPath.node.object === refPath.node
  ) {
    const property = memberPropertyName(parentPath.node);

    if (property && CALL_APPLY_BIND.has(property)) {
      return reject(GUARD_SLOPPY_THIS, CODE_CALL_APPLY_BIND);
    }

    if (property && NAME_LENGTH.has(property)) {
      return reject(GUARD_FUNCTION_SIGNATURE, CODE_NAME_LENGTH);
    }

    if (property && CONSTRUCTOR_RESERVED_MEMBERS.has(property)) {
      return reject(GUARD_CONSTRUCTOR_IDENTITY, CODE_CONSTRUCTOR_ESCAPE);
    }

    return reject(GUARD_CLASS_SYNTAX, CODE_STATIC_MEMBER);
  }

  if (
    (parentPath.isCallExpression() || parentPath.isOptionalCallExpression()) &&
    parentPath.node.callee === refPath.node
  ) {
    return reject(GUARD_SLOPPY_THIS, CODE_CALL_WITHOUT_NEW);
  }

  return reject(GUARD_CONSTRUCTOR_IDENTITY, CODE_CONSTRUCTOR_ESCAPE);
}

function mappedRefusal({
  object,
  property,
}: {
  object: string;
  property: string;
}) {
  if (object !== "Object" && object !== "Reflect") {
    return null;
  }

  const table = object === "Object" ? REFLECT_OBJECT : REFLECT_MEMBERS;
  const value: unknown = Reflect.get(table, property);

  const mapped: readonly [string, string] | null =
    Array.isArray(value) &&
    typeof value[0] === "string" &&
    typeof value[1] === "string"
      ? [value[0], value[1]]
      : null;

  return mapped;
}
