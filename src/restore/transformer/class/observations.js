import {
  memberCalleeName,
  memberPropertyName,
  objectChainHasMethod,
} from "./ast.js";
import {
  CODE_DYNAMIC_MEMBER,
  CODE_ENUMERABLE_OBSERVATION,
  CODE_METHOD_ESCAPE,
  CODE_NAME_LENGTH,
  CODE_PRIVATE_FIELD,
  CODE_PROTOTYPE_ESCAPED,
  CODE_PROTOTYPE_REFLECTION,
  FUNCTION_IDENTITY_MEMBERS,
  GUARD_CLASS_SYNTAX,
  GUARD_FUNCTION_SIGNATURE,
  GUARD_PROPERTY_DESCRIPTOR,
  GUARD_PROTOTYPE_IDENTITY,
  NAME_LENGTH,
  PRIVATE_BINDINGS,
  REFLECT_MEMBERS,
  REFLECT_OBJECT,
} from "./constants.js";
import { reject } from "./decisions.js";

/**
 * 全范围观测盲区守卫：原型 / 描述符 / 枚举 / 私有字段 / 方法函数逃逸。
 *
 * 使用 Program 作用域（而不是候选所在函数）是有意的保守选择：只要同一
 * script 中出现这些观测方式，就认为身份 / 描述符可能被观察。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {{
 *   methodNames: Set<string>,
 *   allowedMemberNodes: Set<object>,
 *   allowedPrototypeNodes: Set<object>,
 * }} options
 * @returns {object | null}
 */
export function findScopeObservations(
  programPath,
  { methodNames, allowedMemberNodes, allowedPrototypeNodes }
) {
  let issue = null;

  programPath.traverse({
    ForInStatement() {
      issue ??= reject(GUARD_PROPERTY_DESCRIPTOR, CODE_ENUMERABLE_OBSERVATION);
    },
    CallExpression(path) {
      if (issue) {
        return;
      }

      const callee = memberCalleeName(path.get("callee"));

      if (!callee) {
        return;
      }

      const mapped =
        callee.object === "Object"
          ? REFLECT_OBJECT[callee.property]
          : callee.object === "Reflect"
            ? REFLECT_MEMBERS[callee.property]
            : null;

      if (mapped) {
        issue = reject(mapped[0], mapped[1]);
      }
    },
    MemberExpression(path) {
      if (issue) {
        return;
      }

      const property = memberPropertyName(path.node);

      // 计算键成员访问（`obj[key]`）可能动态读到方法函数或原型；没有
      // 静态键就无法证明 name / length / 身份未被观察。
      if (path.node.computed && property === null) {
        issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_DYNAMIC_MEMBER);

        return;
      }

      // 除已吸收的 `Foo.prototype` 方法赋值外，任何原型读取都拒绝：
      // `inst.constructor.prototype`、`Object.prototype` 等都会绕开
      // 构造器绑定的引用检查。
      if (property === "prototype" && !allowedPrototypeNodes.has(path.node)) {
        issue = reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_ESCAPED);

        return;
      }

      if (property === "__proto__") {
        issue = reject(GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION);

        return;
      }

      if (property && NAME_LENGTH.has(property)) {
        if (objectChainHasMethod(path.node.object, methodNames)) {
          issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_NAME_LENGTH);
        }

        return;
      }

      if (property && FUNCTION_IDENTITY_MEMBERS.has(property)) {
        if (objectChainHasMethod(path.node.object, methodNames)) {
          issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
        }

        return;
      }

      if (!property || !methodNames.has(property)) {
        return;
      }

      if (allowedMemberNodes.has(path.node)) {
        return;
      }

      // 方法函数值只允许作为直接调用 callee（`obj.m()`），否则视为逃逸。
      const parentPath = path.parentPath;

      if (
        (parentPath?.isCallExpression?.() ||
          parentPath?.isOptionalCallExpression?.()) &&
        parentPath.node.callee === path.node
      ) {
        return;
      }

      issue = reject(GUARD_FUNCTION_SIGNATURE, CODE_METHOD_ESCAPE);
    },
    Identifier(path) {
      if (issue || !path.isReferencedIdentifier()) {
        return;
      }

      if (PRIVATE_BINDINGS.has(path.node.name)) {
        issue = reject(GUARD_CLASS_SYNTAX, CODE_PRIVATE_FIELD);
      }
    },
  });

  return issue;
}
