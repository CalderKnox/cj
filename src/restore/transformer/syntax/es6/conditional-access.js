import * as t from "@babel/types";

import { isAlive } from "../../../../utils/path.js";
import { isInitializedBeforeRead } from "../../inline/binding-initialization.js";
import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_NULLISH,
  KIND_OPTIONAL,
  applySafely,
  candidateFromPath,
  fail,
  recordVerdict,
} from "./shared.js";

/**
 * (f) 可选链 / 空值合并。
 *
 * `a && a.b` → `a?.b` 只接受静态可证为 object / undefined 的接收者；
 * `a || b` → `a ?? b` 只接受静态可证为 null / undefined / object 的接收者。
 * falsy 非 nullish、未证明接收者、getter 来源与引用位置（call / delete /
 * 写目标 / 可选链延续）全部拒绝。
 */

export function runConditionalAccess(context) {
  const candidates = [];

  context.programPath.traverse({
    LogicalExpression(path) {
      if (path.node.operator === "&&") {
        if (isOptionalChainCandidate(path.node)) {
          candidates.push({ path, mode: KIND_OPTIONAL });
        }
        return;
      }

      if (path.node.operator === "||" && t.isIdentifier(path.node.left)) {
        candidates.push({ path, mode: KIND_NULLISH });
      }
    },
  });

  for (const { path, mode } of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);
    let result;

    try {
      result = analyzeConditionalAccess(path, mode);
    } catch {
      result = fail(GUARD_ANALYSIS, CODE_ANALYSIS_THREW);
    }

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: mode,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    if (
      !applySafely(() => {
        path.replaceWith(result.replacement);
      })
    ) {
      recordVerdict(context, candidate, {
        kind: mode,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: mode,
      verdict: "accept",
      check: "static-receiver",
      code: result.kind,
    });
  }
}

function isOptionalChainCandidate(node) {
  return (
    t.isIdentifier(node.left) &&
    t.isMemberExpression(node.right) &&
    !node.right.optional &&
    t.isIdentifier(node.right.object) &&
    node.right.object.name === node.left.name
  );
}

function analyzeConditionalAccess(path, mode) {
  const node = path.node;
  const positionFailure = checkReadPosition(path, mode);

  if (positionFailure) {
    return positionFailure;
  }

  const receiver = staticReceiverKind(path.get("left"), path);

  if (!receiver) {
    return fail("static-receiver", "unproven-operand");
  }

  if (mode === KIND_OPTIONAL) {
    return analyzeOptionalChain(node, receiver);
  }

  return analyzeNullishChain(node, receiver);
}

function checkReadPosition(path, mode) {
  const parent = path.parentPath;

  if (!parent?.node) {
    return fail("read-position", "unsupported-position");
  }

  if (parent.isUnaryExpression() && parent.node.operator === "delete") {
    return fail("read-position", "delete-position");
  }

  if (
    (parent.isCallExpression() ||
      parent.isOptionalCallExpression?.() ||
      parent.isNewExpression()) &&
    parent.node.callee === path.node
  ) {
    return fail("read-position", "call-position");
  }

  if (parent.isTaggedTemplateExpression() && parent.node.tag === path.node) {
    return fail("read-position", "tagged-position");
  }

  if (
    (parent.isAssignmentExpression() && parent.node.left === path.node) ||
    (parent.isUpdateExpression() && parent.node.argument === path.node) ||
    ((parent.isForInStatement() || parent.isForOfStatement()) &&
      parent.node.left === path.node)
  ) {
    return fail("read-position", "write-position");
  }

  // 可选链会被后续成员访问吸收：`(a && a.b).c` ≠ `a?.b.c`。
  if (
    mode === KIND_OPTIONAL &&
    (parent.isMemberExpression() || parent.isOptionalMemberExpression()) &&
    parent.node.object === path.node
  ) {
    return fail("read-position", "chain-continuation");
  }

  // `??` 不能与 `&&` / `||` 无括号混用；保守拒绝。
  if (
    mode === KIND_NULLISH &&
    parent.isLogicalExpression() &&
    parent.node.operator !== "??"
  ) {
    return fail("read-position", "mixed-logical");
  }

  return null;
}

function analyzeOptionalChain(node, receiver) {
  if (receiver.kind === "null") {
    // `null && x` 返回 null；`null?.x` 返回 undefined。
    return fail("static-receiver", "null-result-mismatch");
  }

  if (receiver.kind === "falsy") {
    return fail("static-receiver", "falsy-non-nullish");
  }

  if (receiver.kind !== "object" && receiver.kind !== "undefined") {
    return fail("static-receiver", "non-object-primitive");
  }

  if (
    receiver.kind === "object" &&
    receiver.initNode?.type === "ObjectExpression" &&
    !isPlainDataObject(receiver.initNode)
  ) {
    return fail("static-receiver", "accessor-or-dynamic-source");
  }

  const member = node.right;

  return {
    ok: true,
    kind: receiver.kind,
    replacement: t.optionalMemberExpression(
      t.cloneNode(node.left, true),
      t.cloneNode(member.property, true),
      member.computed,
      true
    ),
  };
}

function analyzeNullishChain(node, receiver) {
  if (receiver.kind === "falsy") {
    return fail("static-receiver", "falsy-non-nullish");
  }

  if (
    receiver.kind !== "null" &&
    receiver.kind !== "undefined" &&
    receiver.kind !== "object"
  ) {
    return fail("static-receiver", "non-nullish-primitive");
  }

  return {
    ok: true,
    kind: receiver.kind,
    replacement: t.logicalExpression(
      "??",
      t.cloneNode(node.left, true),
      t.cloneNode(node.right, true)
    ),
  };
}

/**
 * 静态判定接收者绑定的运行时类别。
 *
 * 只接受：
 * - 局部、不可变、已在读取前初始化的 var/let/const 绑定；
 * - 初始化器可静态分类为 null / undefined / 对象 / falsy / truthy 原始值。
 *
 * 参数、函数声明、import、可写绑定以及未知初始化器一律返回 null。
 */
function staticReceiverKind(identifierPath, usePath) {
  if (!identifierPath?.isIdentifier()) {
    return null;
  }

  const binding = identifierPath.scope.getBinding(identifierPath.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  if (
    binding.kind === "param" ||
    binding.kind === "hoisted" ||
    binding.kind === "module"
  ) {
    return null;
  }

  const declarator = binding.path;

  if (!declarator?.isVariableDeclarator()) {
    return null;
  }

  if (!isInitializedBeforeRead(binding, usePath)) {
    return null;
  }

  const init = declarator.node.init;

  if (!init) {
    return { kind: "undefined" };
  }

  switch (init.type) {
    case "NullLiteral": {
      return { kind: "null" };
    }

    case "Identifier": {
      if (
        init.name === "undefined" &&
        !identifierPath.scope.getBinding("undefined")
      ) {
        return { kind: "undefined" };
      }

      return null;
    }

    case "UnaryExpression": {
      return init.operator === "void" ? { kind: "undefined" } : null;
    }

    case "ObjectExpression":
    case "ArrayExpression":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassExpression":
    case "RegExpLiteral": {
      return { kind: "object", initNode: init };
    }

    case "StringLiteral": {
      return { kind: init.value === "" ? "falsy" : "truthy-primitive" };
    }

    case "NumericLiteral": {
      return {
        kind:
          init.value === 0 || Number.isNaN(init.value)
            ? "falsy"
            : "truthy-primitive",
      };
    }

    case "BooleanLiteral": {
      return { kind: init.value ? "truthy-primitive" : "falsy" };
    }

    case "BigIntLiteral": {
      return { kind: init.value === "0" ? "falsy" : "truthy-primitive" };
    }

    default: {
      return null;
    }
  }
}

function isPlainDataObject(node) {
  return node.properties.every(
    (property) =>
      t.isObjectProperty(property) &&
      !property.computed &&
      !(
        !property.computed &&
        t.isIdentifier(property.key) &&
        property.key.name === "__proto__"
      )
  );
}
