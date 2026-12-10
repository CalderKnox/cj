import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
  isUnshadowedGlobal,
} from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { literalDataToValue } from "./literal-data.js";
import type { LiteralData } from "./literal-data.js";
import { getStaticPropertyKey, isReadUse } from "./literal-lookup.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";
import { readStaticPath, collectResultChain } from "./projection-read.js";

/** 捕获宿主内置，避免工具进程内其它模块改写后影响折叠结果。 */
type ObjectProjection = (value: LiteralData) => LiteralData;

const OBJECT_KEYS = Object.keys;
const OBJECT_VALUES = Object.values;
const OBJECT_ENTRIES = Object.entries;

const OBJECT_METHODS: Readonly<Record<string, ObjectProjection>> =
  Object.freeze({
    // SAFETY: Object static methods apply ToObject, so primitive literal receivers
    // behave exactly as in the previous reflected invocation.
    keys: (value) => OBJECT_KEYS(value as object),
    // SAFETY: Object static methods apply ToObject, so primitive literal receivers
    // behave exactly as in the previous reflected invocation.
    values: (value) => OBJECT_VALUES(value as object),
    // SAFETY: Object static methods apply ToObject, so primitive literal receivers
    // behave exactly as in the previous reflected invocation.
    entries: (value) => OBJECT_ENTRIES(value as object),
  });

interface ObjectGlobalGuard {
  readonly taint: ReturnType<typeof collectGlobalTaint>;
  readonly memberWrites: Set<string>;
  readonly disabled: boolean;
}

/**
 * `Object.keys/values/entries(<纯字面量对象>)` 的终点原始值投影。
 *
 * 结果数组本身可被观测（身份 / 后续 mutation），因此只接受：
 * - 未遮蔽 / 未被改写的全局 `Object`；
 * - 单个内联纯字面量对象实参（无 getter / spread / 动态键）；
 * - 结果继续被静态索引 / 读 length，且终点是原始值。
 */
export function resolveObjectGlobals() {
  let guard: ObjectGlobalGuard | null = null;

  const plugin: PluginObject = {
    name: "resolve-object-globals",
    visitor: {
      Program: {
        enter(programPath) {
          const taint = collectGlobalTaint(programPath);

          guard = {
            taint,
            memberWrites: collectGlobalMemberWrites(programPath),
            disabled:
              taint.hasDirectEval ||
              taint.hasDynamicCode ||
              taint.hasWith ||
              !hasOnlySafeObjectReferences(programPath),
          };
        },
      },
      CallExpression: {
        exit(callPath) {
          if (!guard || guard.disabled) {
            return;
          }

          const method = resolveMethod(callPath, guard);

          if (!method) {
            return;
          }

          const args = callPath.node.arguments;

          const argument = args[0];

          if (args.length !== 1 || !argument || t.isSpreadElement(argument)) {
            return;
          }

          const literal = literalDataToValue(argument, { holes: "absent" });

          if (!literal.ok) {
            return;
          }

          let result: LiteralData;

          try {
            result = method(literal.value);
          } catch {
            return;
          }

          const chain = collectResultChain(callPath);

          if (!chain || !isReadUse(chain.outermost)) {
            return;
          }

          const resolved = readStaticPath(result, chain.keys);

          if (!resolved.ok) {
            return;
          }

          if (!isLiteralValue(resolved.value)) {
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
        },
      },
    },
  };

  return plugin;
}

function resolveMethod(
  callPath: NodePath<t.CallExpression>,
  guard: ObjectGlobalGuard
) {
  const calleePath = callPath.get("callee");

  if (!calleePath.isMemberExpression()) {
    return null;
  }

  const name = getStaticPropertyKey(calleePath.node);
  const method = name ? OBJECT_METHODS[name] : null;

  if (!method) {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier({ name: "Object" })) {
    return null;
  }

  if (!isUnshadowedGlobal(objectPath, "Object", guard.taint)) {
    return null;
  }

  if (isGlobalObjectAliasRisk(objectPath, guard.memberWrites)) {
    return null;
  }

  // 别名写入（`const O = globalThis.Object; O.keys = ...`）只会记录成员名，
  // 不会记录 `Object` 本身；按方法名保守拒绝。
  if (
    name === null ||
    guard.memberWrites.has(name) ||
    guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD)
  ) {
    return null;
  }

  return method;
}

/**
 * 每个未遮蔽的全局 `Object` 引用都必须是静态成员的读取 / 调用。
 * 别名（`const O = Object`）、动态键、写入 / delete 与作为实参传递都整体禁用。
 */
function hasOnlySafeObjectReferences(programPath: NodePath<t.Program>) {
  let safe = true;

  programPath.traverse({
    ReferencedIdentifier(referencePath) {
      if (!referencePath.isIdentifier()) {
        return;
      }

      if (!safe || referencePath.node.name !== "Object") {
        return;
      }

      // 局部遮蔽的 Object 由调用点的 `isUnshadowedGlobal` 负责拒绝。
      if (referencePath.scope.getBinding("Object")) {
        return;
      }

      if (!isSafeObjectReference(referencePath)) {
        safe = false;
      }
    },
  });

  return safe;
}

function isSafeObjectReference(referencePath: NodePath<t.Identifier>) {
  const memberPath = referencePath.parentPath;

  if (
    !memberPath?.isMemberExpression() ||
    memberPath.node.object !== referencePath.node
  ) {
    return false;
  }

  // 动态成员键（`Object[k]`）无法证明不是对 `Object.keys` 的写入。
  if (getStaticPropertyKey(memberPath.node) == null) {
    return false;
  }

  return isReadPosition(memberPath);
}

function isReadPosition(memberPath: NodePath<t.MemberExpression>) {
  if (!memberPath.isReferenced()) {
    return false;
  }

  const parent = memberPath.parentPath;

  if (parent?.isUnaryExpression({ operator: "delete" })) {
    return false;
  }

  if (parent?.isUpdateExpression()) {
    return false;
  }

  return !(
    (parent?.isForInStatement() || parent?.isForOfStatement()) &&
    parent.node.left === memberPath.node
  );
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
