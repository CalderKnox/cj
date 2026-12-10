import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { GlobalTaint } from "@cj/core/utils/globals.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
  isUnshadowedGlobal,
} from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { evaluateConstant } from "./evaluator.js";
import { literalDataToValue } from "./literal-data.js";
import { getStaticPropertyKey, isReadUse } from "./literal-lookup.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";
import { collectResultChain, readStaticPath } from "./projection-read.js";

/** 捕获宿主内置，避免工具进程内其它模块改写 JSON 后影响折叠结果。 */
const JSON_STRINGIFY = JSON.stringify;
const JSON_PARSE = JSON.parse;
const MAX_RESULT_LENGTH = 100_000;
const MAX_INPUT_LENGTH = 100_000;
const MAX_CHAIN_DEPTH = 32;

interface JsonLiteralGuard {
  readonly taint: GlobalTaint;
  readonly memberWrites: Set<string>;
  readonly disabled: boolean;
}

type JsonArgumentPath = NodePath;

/**
 * `JSON.stringify(<纯字面量数据>)` 与 `JSON.parse(<常量字符串>)` 投影。
 *
 * 共同安全闸门：
 * - 未遮蔽的全局 `JSON`，且 `JSON` / `stringify` / `parse` 未被成员写改写；
 * - 程序中每个全局 `JSON` 引用都是直接 `stringify(<纯字面量或 JSON.parse
 *   静态投影>)` 或 `parse(<常量字符串>)` 调用（别名、间接 `.call` 或任何
 *   写入都整体禁用）；
 * - 原型链上没有 `toJSON` 改写（`JSON.stringify` 会调用继承的 `toJSON`）。
 *
 * `stringify` 处理单实参纯字面量，或 `JSON.parse(<常量字符串>)` 及其静态
 * 成员链（例如 `JSON.parse("{\"a\":1}").a`、`.length`）。因为值会被
 * stringify 消费、不暴露对象身份，静态链终点允许是对象 / 数组。
 * `parse` 只处理常量字符串：原始值结果直接折叠；对象 / 数组结果必须继续
 * 被静态索引 / 读 length，终点是原始值（结果对象身份可观测）。
 */
export function resolveJsonLiterals() {
  let guard: JsonLiteralGuard | null = null;

  return {
    name: "resolve-json-literals",
    visitor: {
      Program: {
        enter(programPath: NodePath<t.Program>) {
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
        exit(callPath: NodePath<t.CallExpression>) {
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
            handleStringify(callPath, guard);

            return;
          }

          handleParse(callPath);
        },
      },
    },
  };
}

function handleStringify(
  callPath: NodePath<t.CallExpression>,
  guard: JsonLiteralGuard
) {
  const args = callPath.node.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    return;
  }

  const argumentPath: JsonArgumentPath = callPath.get("arguments.0");
  const literal = literalDataToValue(argumentPath.node);
  const resolved = literal.ok
    ? { ok: true, value: literal.value }
    : resolveJsonParseArgument(argumentPath, guard);

  if (!resolved.ok) {
    return;
  }

  let value;

  try {
    value = JSON_STRINGIFY(resolved.value);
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

/**
 * 解析 `JSON.stringify(<JSON.parse 常量>[静态链])` 的实参值。
 *
 * `JSON.stringify` 只消费值、不暴露对象身份，因此允许终点是对象 / 数组；
 * 这覆盖 `JSON.stringify(JSON.parse("1"))`、
 * `JSON.stringify(JSON.parse('{"a":1}').a)` 与 `.length` 等形态。
 */
function resolveJsonParseArgument(
  argumentPath: JsonArgumentPath,
  guard: JsonLiteralGuard
) {
  const keys: string[] = [];
  let current = argumentPath;
  let depth = 0;

  while (current.isMemberExpression()) {
    if (depth >= MAX_CHAIN_DEPTH) {
      return { ok: false };
    }

    const key = getStaticPropertyKey(current.node);

    if (key == null) {
      return { ok: false };
    }

    keys.unshift(key);
    depth += 1;
    current = current.get("object");
  }

  if (!isJsonParseCall(current, guard)) {
    return { ok: false };
  }

  const parsed = parseJsonArguments(current);

  if (!parsed.ok) {
    return { ok: false };
  }

  if (keys.length === 0) {
    return parsed;
  }

  return readStaticPath(parsed.value, keys, { allowObject: true });
}

function isJsonParseCall(
  callPath: NodePath | null | undefined,
  guard: JsonLiteralGuard
): callPath is NodePath<t.CallExpression> {
  if (!callPath?.isCallExpression()) {
    return false;
  }

  const callee = callPath.get("callee");

  if (
    !callee.isMemberExpression() ||
    staticMethodName(callee.node) !== "parse"
  ) {
    return false;
  }

  const object = callee.get("object");

  return (
    object.isIdentifier({ name: "JSON" }) &&
    isUnshadowedGlobal(object, "JSON", guard.taint) &&
    !isGlobalObjectAliasRisk(object, guard.memberWrites)
  );
}

function parseJsonArguments(callPath: NodePath<t.CallExpression>) {
  const args = callPath.node.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    return { ok: false };
  }

  const input = evaluateConstant(args[0]);

  if (
    !input.ok ||
    typeof input.value !== "string" ||
    input.value.length > MAX_INPUT_LENGTH
  ) {
    return { ok: false };
  }

  try {
    return { ok: true, value: JSON_PARSE(input.value) };
  } catch {
    return { ok: false };
  }
}

function handleParse(callPath: NodePath<t.CallExpression>) {
  const parsed = parseJsonArguments(callPath);

  if (!parsed.ok) {
    return;
  }

  const { value } = parsed;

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

  if (!resolved.ok || !isLiteralValue(resolved.value)) {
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

function isLiteralValue(value: unknown): value is LiteralValue {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  );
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
function isDisabled(
  programPath: NodePath<t.Program>,
  taint: GlobalTaint,
  memberWrites: Set<string>
) {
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
function hasOnlyDirectJsonLiteralReferences(programPath: NodePath<t.Program>) {
  let safe = true;

  programPath.traverse({
    ReferencedIdentifier(
      referencePath: NodePath<t.Identifier | t.JSXIdentifier>
    ) {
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

function isDirectJsonLiteralCall(
  referencePath: NodePath<t.Identifier | t.JSXIdentifier>
) {
  const memberPath = referencePath.parentPath;

  if (!memberPath?.isMemberExpression()) {
    return false;
  }

  if (memberPath.node.object !== referencePath.node) {
    return false;
  }

  const method = staticMethodName(memberPath.node);

  if (method !== "stringify" && method !== "parse") {
    return false;
  }

  const callPath = memberPath.parentPath;

  if (!callPath?.isCallExpression()) {
    return false;
  }

  if (callPath.node.callee !== memberPath.node) {
    return false;
  }

  const args = callPath.node.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    return false;
  }

  const argument = args[0];

  if (!argument || !t.isExpression(argument)) {
    return false;
  }

  if (method === "stringify") {
    return (
      literalDataToValue(argument).ok || isJsonParseProjectionNode(argument)
    );
  }

  const input = evaluateConstant(argument);

  return input.ok && typeof input.value === "string";
}

/**
 * `JSON.parse(<常量字符串>)` 本身，或它后面的静态成员链。
 *
 * 只用于 `JSON.stringify` 的实参门禁：值会被 stringify 消费，不暴露身份。
 */
function isJsonParseProjectionNode(node: t.Node) {
  let current = node;
  let depth = 0;

  while (t.isMemberExpression(current)) {
    if (depth >= MAX_CHAIN_DEPTH) {
      return false;
    }

    if (getStaticPropertyKey(current) == null) {
      return false;
    }

    depth += 1;
    current = current.object;
  }

  if (!t.isCallExpression(current)) {
    return false;
  }

  const { callee } = current;

  if (
    !t.isMemberExpression(callee) ||
    staticMethodName(callee) !== "parse" ||
    !t.isIdentifier(callee.object, { name: "JSON" })
  ) {
    return false;
  }

  const args = current.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    return false;
  }

  const input = evaluateConstant(args[0]);

  return (
    input.ok &&
    typeof input.value === "string" &&
    input.value.length <= MAX_INPUT_LENGTH
  );
}

function staticMethodName(node: t.MemberExpression) {
  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }

  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }

  return null;
}
