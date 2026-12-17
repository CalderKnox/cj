import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalMemberWrites } from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import { isInitializedBeforeRead } from "../../inline/binding-initialization.js";
import { collectInlineDynamicScope } from "../../inline/program-facts.js";
import type { InlineDynamicScope } from "../../inline/program-facts.js";
import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_NULLISH,
  KIND_OPTIONAL,
  applySafely,
  candidateFromPath,
  fail,
  isProgramBindingGlobalAliasRisk,
  recordVerdict,
} from "./shared.js";
import type { Es6Context } from "./shared.js";

interface ReceiverFact {
  kind: string;
  initNode?: t.Expression;
}

/**
 * (f) 可选链 / 空值合并。
 *
 * `a && a.b` → `a?.b` 只接受静态可证为 object / undefined 的接收者；
 * `a || b` → `a ?? b` 只接受静态可证为 null / undefined / object 的接收者。
 * falsy 非 nullish、未证明接收者、getter 来源与引用位置（call / delete /
 * 写目标 / 可选链延续）全部拒绝。
 */
export function runConditionalAccess(context: Es6Context) {
  const memberWrites = collectGlobalMemberWrites(context.programPath);
  const dynamicScope = collectInlineDynamicScope(context.programPath);
  const candidates: {
    path: NodePath<t.LogicalExpression>;
    mode: string;
  }[] = [];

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
    let result: ReturnType<typeof analyzeConditionalAccess>;

    try {
      result = analyzeConditionalAccess(
        path,
        mode,
        context.programPath,
        memberWrites,
        dynamicScope
      );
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

function isOptionalChainCandidate(node: t.LogicalExpression) {
  return (
    t.isIdentifier(node.left) &&
    t.isMemberExpression(node.right) &&
    t.isIdentifier(node.right.object) &&
    node.right.object.name === node.left.name
  );
}

/** 节点身份比较；用于在可能被收窄的联合类型之间比较 `===`。 */
const isSameNode: (
  left: t.Node | null | undefined,
  right: t.Node | null | undefined
) => boolean = (left, right) => left === right;

/** 父路径是否把当前逻辑表达式当作写入目标（赋值 / 更新 / for-in/of 左侧）。 */
function isWritePositionTarget(
  parent: NodePath | null | undefined,
  node: t.Node
) {
  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && isSameNode(parent.node.left, node)) {
    return true;
  }

  if (parent.isUpdateExpression() && isSameNode(parent.node.argument, node)) {
    return true;
  }

  return Boolean(
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    isSameNode(parent.node.left, node)
  );
}

function analyzeConditionalAccess(
  path: NodePath<t.LogicalExpression>,
  mode: string,
  programPath: NodePath<t.Program>,
  memberWrites: ReadonlySet<string>,
  dynamicScope?: InlineDynamicScope
) {
  const node = path.node;
  const positionFailure = checkReadPosition(path, mode);

  if (positionFailure) {
    return positionFailure;
  }

  const leftPath = path.get("left");

  if (leftPath.isIdentifier()) {
    const binding = leftPath.scope.getBinding(leftPath.node.name);

    if (
      isProgramBindingGlobalAliasRisk(
        programPath,
        binding,
        memberWrites,
        dynamicScope
      )
    ) {
      return fail("static-receiver", "global-alias");
    }
  }

  const receiver = staticReceiverKind(leftPath, path);

  if (!receiver) {
    return fail("static-receiver", "unproven-operand");
  }

  if (mode === KIND_OPTIONAL) {
    return analyzeOptionalChain(node, receiver);
  }

  return analyzeNullishChain(node, receiver);
}

function checkReadPosition(path: NodePath<t.LogicalExpression>, mode: string) {
  const parent: NodePath | null = path.parentPath;
  const node: t.Node = path.node;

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
    parent.node.callee === node
  ) {
    return fail("read-position", "call-position");
  }

  if (parent.isTaggedTemplateExpression() && parent.node.tag === node) {
    return fail("read-position", "tagged-position");
  }

  if (isWritePositionTarget(parent, node)) {
    return fail("read-position", "write-position");
  }

  // 可选链会被后续成员访问吸收：`(a && a.b).c` ≠ `a?.b.c`。
  if (
    mode === KIND_OPTIONAL &&
    (parent.isMemberExpression() || parent.isOptionalMemberExpression()) &&
    parent.node.object === node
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

function analyzeOptionalChain(
  node: t.LogicalExpression,
  receiver: ReceiverFact
) {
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

  const initNode = receiver.initNode;

  if (
    receiver.kind === "object" &&
    initNode?.type === "ObjectExpression" &&
    !isPlainDataObject(initNode)
  ) {
    return fail("static-receiver", "accessor-or-dynamic-source");
  }

  const member = node.right;

  if (!t.isMemberExpression(member)) {
    return fail("supported-shape", "non-member-chain");
  }

  return {
    ok: true as const,
    kind: receiver.kind,
    replacement: t.optionalMemberExpression(
      t.cloneNode(node.left, true),
      t.cloneNode(member.property, true),
      member.computed,
      true
    ),
  };
}

function analyzeNullishChain(
  node: t.LogicalExpression,
  receiver: ReceiverFact
) {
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
    ok: true as const,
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
const staticReceiverKind: (
  identifierPath: NodePath | null | undefined,
  usePath: NodePath
) => ReceiverFact | null = (identifierPath, usePath) => {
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

  // 解构模式绑定的值来自模式提取结果，不能把声明初始化器当作该绑定的值。
  if (
    !t.isIdentifier(declarator.node.id) ||
    declarator.node.id.name !== identifierPath.node.name
  ) {
    return null;
  }

  // `for (const x of ...)` / `for (var k in ...)` 的声明没有初始化器，但每次
  // 迭代会写入元素 / 键；不能按“未初始化 ⇒ undefined”处理。
  if (isForIterationBinding(declarator)) {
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
      const value: unknown = Reflect.get(init, "value");

      return { kind: value === "0" ? "falsy" : "truthy-primitive" };
    }

    default: {
      return null;
    }
  }
};

/** 声明是否为 `for-in` / `for-of` 头部的迭代绑定（初始化器为空但逐次赋值）。 */
function isForIterationBinding(declaratorPath: NodePath) {
  const declarationPath = declaratorPath.parentPath;

  if (!declarationPath?.isVariableDeclaration()) {
    return false;
  }

  const loopPath = declarationPath.parentPath;

  if (!loopPath) {
    return false;
  }

  if (!loopPath.isForInStatement() && !loopPath.isForOfStatement()) {
    return false;
  }

  return loopPath.node.left === declarationPath.node;
}

function isPlainDataObject(node: t.ObjectExpression) {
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
