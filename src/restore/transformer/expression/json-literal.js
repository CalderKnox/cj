import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
  isUnshadowedGlobal,
} from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { literalDataToValue } from "./literal-data.js";
import { isReadUse } from "./literal-lookup.js";
import { toLiteralNode } from "./literal-node.js";
import { collectResultChain, readStaticPath } from "./projection-read.js";

/** 捕获宿主内置，避免工具进程内其它模块改写 JSON 后影响折叠结果。 */
const JSON_STRINGIFY = JSON.stringify;
const JSON_PARSE = JSON.parse;
const MAX_RESULT_LENGTH = 100_000;
const MAX_INPUT_LENGTH = 100_000;

/**
 * `JSON.stringify(<纯字面量数据>)` 与 `JSON.parse(<常量字符串>)` 投影。
 *
 * 共同安全闸门：
 * - 未遮蔽的全局 `JSON`，且 `JSON` / `stringify` / `parse` 未被成员写改写；
 * - 程序中每个全局 `JSON` 引用都是直接 `stringify(<纯字面量>)` 或
 *   `parse(<常量字符串>)` 调用（别名、间接 `.call` 或任何写入都整体禁用）；
 * - 原型链上没有 `toJSON` 改写（`JSON.stringify` 会调用继承的 `toJSON`）。
 *
 * `stringify` 只处理单实参纯字面量；结果直接是字符串，没有身份问题。
 * `parse` 只处理常量字符串：原始值结果直接折叠；对象 / 数组结果必须继续
 * 被静态索引 / 读 length，终点是原始值（结果对象身份可观测）。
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

          const method = staticMethodName(calleePath.node);

          if (method !== "stringify" && method !== "parse") {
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

          if (method === "stringify") {
            handleStringify(callPath);

            return;
          }

          handleParse(callPath);
        },
      },
    },
  };
}

function handleStringify(callPath) {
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
}

function handleParse(callPath) {
  const args = callPath.node.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    return;
  }

  const input = evaluateConstant(args[0]);

  if (
    !input.ok ||
    typeof input.value !== "string" ||
    input.value.length > MAX_INPUT_LENGTH
  ) {
    return;
  }

  let value;

  try {
    value = JSON_PARSE(input.value);
  } catch {
    return;
  }

  if (value === null || typeof value !== "object") {
    const replacement = toLiteralNode(value);

    if (!replacement || !canReplaceWithStringLiteral(callPath, replacement)) {
      return;
    }

    callPath.replaceWith(replacement);
    return;
  }

  // 解析出的对象 / 数组身份可观测：只有继续静态索引 / 读 length 到原始值
  // 才折叠。
  const chain = collectResultChain(callPath);

  if (!chain || !isReadUse(chain.outermost)) {
    return;
  }

  const resolved = readStaticPath(value, chain.keys);

  if (!resolved.ok) {
    return;
  }

  const replacement = toLiteralNode(resolved.value);

  if (!replacement) {
    return;
  }

  if (!canReplaceWithStringLiteral(chain.outermost, replacement)) {
    return;
  }

  chain.outermost.replaceWith(replacement);
}

/**
 * 全 pass 的安全闸门。任何一条成立都禁用本 pass：
 * - 动态代码 / `with`；
 * - `JSON` / `stringify` / `parse` 被写入（含别名、`delete`、`defineProperty`、
 *   `Reflect.set` 与通配键）；
 * - 原型链上可能出现 `toJSON`（`JSON.stringify` 读取继承的 `toJSON`）；
 * - 程序中存在任何不是“直接 `stringify(<纯字面量>)` / `parse(<常量字符串>)`”
 *   的全局 JSON 引用（别名、间接调用等）。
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
    memberWrites.has("parse") ||
    memberWrites.has("toJSON") ||
    memberWrites.has(GLOBAL_MEMBER_WILDCARD) ||
    taint.prototypeTainted.has("toJSON") ||
    taint.prototypeTainted.has(GLOBAL_MEMBER_WILDCARD) ||
    !hasOnlyDirectJsonLiteralReferences(programPath)
  );
}

/** 每个未遮蔽的全局 `JSON` 引用都必须是直接 stringify / parse 常量调用。 */
function hasOnlyDirectJsonLiteralReferences(programPath) {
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

      if (!isDirectJsonLiteralCall(referencePath)) {
        safe = false;
      }
    },
  });

  return safe;
}

function isDirectJsonLiteralCall(referencePath) {
  const memberPath = referencePath.parentPath;

  if (
    !memberPath?.isMemberExpression() ||
    memberPath.node.object !== referencePath.node
  ) {
    return false;
  }

  const method = staticMethodName(memberPath.node);

  if (method !== "stringify" && method !== "parse") {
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

  if (method === "stringify") {
    return literalDataToValue(args[0]).ok;
  }

  const input = evaluateConstant(args[0]);

  return input.ok && typeof input.value === "string";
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
