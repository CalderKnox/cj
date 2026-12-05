import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
  isUnshadowedGlobal,
} from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";

/** 捕获宿主内置，避免工具进程内其它模块改写 JSON 后影响折叠结果。 */
const JSON_STRINGIFY = JSON.stringify;
const MAX_RESULT_LENGTH = 100_000;
const UNARY_OPERATORS = new Set(["-", "+", "!", "~", "void"]);

/**
 * `JSON.stringify(<纯字面量数据>)` 投影。
 *
 * 只接受：
 * - 未遮蔽的全局 `JSON`，且 `JSON.stringify` 未被成员写改写；
 * - 程序中每个全局 `JSON` 引用都是直接 `JSON.stringify(<纯字面量>)` 调用
 *   （出现别名、`JSON.parse`、间接 `.call` 或任何写入都整体禁用）；
 * - 单个实参，且实参是纯字面量数据（对象 / 数组 / 原始值 / 一元常量），
 *   不含 getter / method / spread / 函数 / 调用 / 动态键；
 * - 原型链上没有 `toJSON` 改写（`JSON.stringify` 会调用继承的 `toJSON`）；
 * - 结果是非空字符串，长度有界。
 *
 * 结果直接是字符串，没有对象身份问题；不处理 replacer / space 重载。
 */
export function resolveJsonLiterals() {
  let guard = null;

  return {
    name: "resolve-json-literals",
    visitor: {
      Program: {
        enter(programPath) {
          const taint = collectGlobalTaint(programPath);
          const memberWrites = collectGlobalMemberWrites(programPath);

          guard = {
            taint,
            memberWrites,
            disabled: isDisabled(programPath, taint, memberWrites),
          };
        },
      },
      CallExpression: {
        exit(callPath) {
          if (!guard || guard.disabled) {
            return;
          }

          const calleePath = callPath.get("callee");

          if (!calleePath.isMemberExpression()) {
            return;
          }

          if (staticMethodName(calleePath.node) !== "stringify") {
            return;
          }

          const objectPath = calleePath.get("object");

          if (!objectPath.isIdentifier({ name: "JSON" })) {
            return;
          }

          if (!isUnshadowedGlobal(objectPath, "JSON", guard.taint)) {
            return;
          }

          if (isGlobalObjectAliasRisk(objectPath, guard.memberWrites)) {
            return;
          }

          const args = callPath.node.arguments;

          if (args.length !== 1 || t.isSpreadElement(args[0])) {
            return;
          }

          const literal = literalDataToValue(args[0]);

          if (!literal.ok) {
            return;
          }

          let value;

          try {
            value = JSON_STRINGIFY(literal.value);
          } catch {
            return;
          }

          if (
            typeof value !== "string" ||
            value.length === 0 ||
            value.length > MAX_RESULT_LENGTH
          ) {
            return;
          }

          const replacement = t.stringLiteral(value);

          if (!canReplaceWithStringLiteral(callPath, replacement)) {
            return;
          }

          callPath.replaceWith(replacement);
        },
      },
    },
  };
}

/**
 * 全 pass 的安全闸门。任何一条成立都禁用本 pass：
 * - 动态代码 / `with`；
 * - `JSON` 或 `stringify` 被写入（含别名、`delete`、`defineProperty`、
 *   `Reflect.set` 与通配键）；
 * - 原型链上可能出现 `toJSON`（`JSON.stringify` 读取继承的 `toJSON`）；
 * - 程序中存在任何不是“直接 `JSON.stringify(<纯字面量>)`”的全局 JSON 引用
 *   （别名、`JSON.parse`、间接调用等）。
 */
function isDisabled(programPath, taint, memberWrites) {
  return (
    taint.hasDirectEval ||
    taint.hasDynamicCode ||
    taint.hasWith ||
    taint.tainted.has("JSON") ||
    taint.tainted.has("stringify") ||
    memberWrites.has("JSON") ||
    memberWrites.has("stringify") ||
    memberWrites.has("toJSON") ||
    memberWrites.has(GLOBAL_MEMBER_WILDCARD) ||
    taint.prototypeTainted.has("toJSON") ||
    taint.prototypeTainted.has(GLOBAL_MEMBER_WILDCARD) ||
    !hasOnlyDirectStringifyReferences(programPath)
  );
}

/** 每个未遮蔽的全局 `JSON` 引用都必须是直接 `JSON.stringify(<纯字面量>)`。 */
function hasOnlyDirectStringifyReferences(programPath) {
  let safe = true;

  programPath.traverse({
    ReferencedIdentifier(referencePath) {
      if (!safe || referencePath.node.name !== "JSON") {
        return;
      }

      // 局部遮蔽的 JSON 由调用点的 `isUnshadowedGlobal` 负责拒绝。
      if (referencePath.scope.getBinding("JSON")) {
        return;
      }

      if (!isDirectStringifyLiteralCall(referencePath)) {
        safe = false;
      }
    },
  });

  return safe;
}

function isDirectStringifyLiteralCall(referencePath) {
  const memberPath = referencePath.parentPath;

  if (
    !memberPath?.isMemberExpression() ||
    memberPath.node.object !== referencePath.node
  ) {
    return false;
  }

  if (staticMethodName(memberPath.node) !== "stringify") {
    return false;
  }

  const callPath = memberPath.parentPath;

  if (
    !callPath?.isCallExpression() ||
    callPath.node.callee !== memberPath.node
  ) {
    return false;
  }

  const args = callPath.node.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    return false;
  }

  return literalDataToValue(args[0]).ok;
}

function staticMethodName(node) {
  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }

  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }

  return null;
}

/**
 * 把纯字面量 AST 变成宿主值。失败返回 `{ ok: false }`。
 *
 * 数组空洞按 JSON 语义变成 `null`；对象只接受非计算键的数据属性；
 * `__proto__` 拒绝（非计算键会设置原型，语义不同）。计算键可能求值代码，
 * 因此整体拒绝；一元表达式只允许作用在原始字面量上。
 */
function literalDataToValue(node) {
  if (!node) {
    return { ok: false };
  }

  if (t.isStringLiteral(node)) {
    return { ok: true, value: node.value };
  }

  if (t.isNumericLiteral(node)) {
    return { ok: true, value: node.value };
  }

  if (t.isBooleanLiteral(node)) {
    return { ok: true, value: node.value };
  }

  if (t.isNullLiteral(node)) {
    return { ok: true, value: null };
  }

  if (t.isUnaryExpression(node) && UNARY_OPERATORS.has(node.operator)) {
    const argument = literalDataToValue(node.argument);

    if (!argument.ok || isObjectValue(argument.value)) {
      return { ok: false };
    }

    // `void` 的值与实参无关，且实参已证明是纯字面量。
    if (node.operator === "void") {
      return { ok: true, value: undefined };
    }

    return { ok: true, value: applyUnary(node.operator, argument.value) };
  }

  if (t.isArrayExpression(node)) {
    const value = [];

    for (const element of node.elements) {
      if (element == null) {
        value.push(null);
        continue;
      }

      if (t.isSpreadElement(element)) {
        return { ok: false };
      }

      const child = literalDataToValue(element);

      if (!child.ok) {
        return { ok: false };
      }

      value.push(child.value);
    }

    return { ok: true, value };
  }

  if (t.isObjectExpression(node)) {
    // 无原型对象避免宿主 Object.prototype 上的 toJSON 影响结果。
    const value = Object.create(null);

    for (const property of node.properties) {
      if (!t.isObjectProperty(property) || property.shorthand) {
        return { ok: false };
      }

      const key = literalObjectKey(property);

      if (key == null || key === "__proto__") {
        return { ok: false };
      }

      const child = literalDataToValue(property.value);

      if (!child.ok) {
        return { ok: false };
      }

      value[key] = child.value;
    }

    return { ok: true, value };
  }

  return { ok: false };
}

function isObjectValue(value) {
  return value !== null && typeof value === "object";
}

function applyUnary(operator, value) {
  switch (operator) {
    case "-": {
      return -value;
    }

    case "+": {
      return +value;
    }

    case "!": {
      return !value;
    }

    default: {
      return ~value;
    }
  }
}

/** 对象字面量的非计算键；计算键可能求值代码，整体拒绝。 */
function literalObjectKey(property) {
  if (property.computed) {
    return null;
  }

  if (t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  if (t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}
