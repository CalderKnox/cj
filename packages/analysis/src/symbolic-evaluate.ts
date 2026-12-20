import * as t from "@babel/types";
import {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
} from "@cj/core/shared/constant-eval.js";

import type { CallNode } from "./call-shape.js";
import { isCallNode, targetNameOf } from "./call-shape.js";
import { staticKeyOf } from "./op-ast.js";
import {
  bindingKeyOf,
  constantOf,
  constantValue,
  definitelyNonNullish,
  definitelyNullish,
  ensureContext,
  evaluateClassEffects,
  freshSymbol,
  invalidateCallState,
  invalidateObjectRoot,
  isSafeSymbolicObject,
  knownTruthiness as sharedKnownTruthiness,
  noteCoercionEffect,
  recordImplicitEffect,
  recordObservation,
  splitNode,
  stableSymbol,
  symbolicPathValue,
  symbolicPathValues,
  typeofOfSymbolic,
  unknownValue,
} from "./symbolic-shared.js";
import type {
  SymbolicContext,
  SymbolicObject,
  SymbolicOperator,
  SymbolicPathLike,
  SymbolicValue,
} from "./symbolic-shared.js";

export { knownTruthiness } from "./symbolic-shared.js";

/** 符号 truthiness 三态。 */
export type SymbolicTruthiness = "true" | "false" | "unknown";

type EvaluateNode = (
  ast: t.Node | null | undefined,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) => SymbolicValue;

type SymbolicProperties = NonNullable<SymbolicObject["properties"]>;

function setOwnProperty(
  properties: SymbolicProperties,
  key: string,
  value: SymbolicValue
) {
  Object.defineProperty(properties, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * 对表达式做符号求值。赋值 / 声明 / 更新会产生新符号 id（SSA 版本）。
 *
 * 纯读取：不修改 AST；赋值只更新传入的 `state`。无法建模的节点返回
 * `{ kind: "unknown", reason }`；调用返回 `reason: "call"` 并记录观测。
 */
export function evaluateSymbolic(
  node: t.Node | SymbolicPathLike,
  state: Map<string, SymbolicValue> | null | undefined,
  context: Partial<SymbolicContext> | null | undefined
) {
  const ctx = ensureContext(context);
  const bindings =
    state instanceof Map ? state : new Map<string, SymbolicValue>();
  const { path, ast } = splitNode(node);
  return evaluateNode(ast, path, bindings, ctx);
}

const evaluateNode: EvaluateNode = (ast, path, state, ctx) => {
  if (!ast) {
    return unknownValue("missing-node");
  }
  if (t.isExpression(ast)) {
    const folded = evaluateConstant(ast);
    if (folded.ok) {
      return constantValue(folded.value);
    }
  }
  if (t.isExpressionStatement(ast)) {
    return evaluateNode(
      ast.expression,
      symbolicPathValue(path, "expression"),
      state,
      ctx
    );
  }
  if (isCallNode(ast)) {
    return evaluateCall(ast, path, state, ctx);
  }
  if (t.isIdentifier(ast)) {
    return evaluateIdentifier(ast, path, state, ctx);
  }
  if (t.isParenthesizedExpression(ast)) {
    return evaluateNode(
      ast.expression,
      symbolicPathValue(path, "expression"),
      state,
      ctx
    );
  }
  if (t.isThisExpression(ast)) {
    return unknownValue("this");
  }
  if (t.isSuper(ast)) {
    return objectSymbol("super");
  }
  if (t.isRegExpLiteral(ast)) {
    return objectSymbol("regexp");
  }
  if (t.isArrayExpression(ast)) {
    return evaluateArray(ast, path, state, ctx);
  }
  if (t.isObjectExpression(ast)) {
    return evaluateObject(ast, path, state, ctx);
  }
  if (t.isFunctionExpression(ast) || t.isArrowFunctionExpression(ast)) {
    return objectSymbol("function");
  }
  if (t.isClassExpression(ast) || t.isClassDeclaration(ast)) {
    evaluateClassEffects(ast, path, state, ctx, evaluateNode);
    return objectSymbol("class");
  }
  if (t.isSpreadElement(ast)) {
    evaluateNode(ast.argument, symbolicPathValue(path, "argument"), state, ctx);
    recordImplicitEffect(state, ctx);
    return unknownValue("spread");
  }
  if (t.isImportExpression(ast)) {
    evaluateNode(ast.source, symbolicPathValue(path, "source"), state, ctx);
    recordImplicitEffect(state, ctx);
    return unknownValue("import");
  }
  if (t.isUnaryExpression(ast)) {
    return evaluateUnary(ast, path, state, ctx);
  }
  if (t.isBinaryExpression(ast)) {
    return evaluateBinary(ast, path, state, ctx);
  }
  if (t.isLogicalExpression(ast)) {
    return evaluateLogical(ast, path, state, ctx);
  }
  if (t.isConditionalExpression(ast)) {
    return evaluateConditional(ast, path, state, ctx);
  }
  if (t.isTemplateLiteral(ast)) {
    return evaluateTemplate(ast, path, state, ctx);
  }
  if (t.isSequenceExpression(ast)) {
    return evaluateSequence(ast, path, state, ctx);
  }
  if (t.isMemberExpression(ast) || t.isOptionalMemberExpression(ast)) {
    return evaluateMember(ast, path, state, ctx);
  }
  if (t.isTaggedTemplateExpression(ast)) {
    return evaluateTagged(ast, path, state, ctx);
  }
  if (t.isAssignmentExpression(ast)) {
    return evaluateAssignment(ast, path, state, ctx);
  }
  if (t.isUpdateExpression(ast)) {
    return evaluateUpdate(ast, path, state, ctx);
  }
  if (t.isAwaitExpression(ast)) {
    evaluateNode(ast.argument, symbolicPathValue(path, "argument"), state, ctx);
    recordImplicitEffect(state, ctx);
    return unknownValue("await");
  }
  if (t.isYieldExpression(ast)) {
    if (ast.argument) {
      evaluateNode(
        ast.argument,
        symbolicPathValue(path, "argument"),
        state,
        ctx
      );
    }
    recordImplicitEffect(state, ctx);
    return unknownValue("yield");
  }
  return unknownValue(`unsupported:${ast.type}`);
};

function evaluateIdentifier(
  ast: t.Identifier,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const key = bindingKeyOf(path, ast.name, ctx);
  const stored = state.get(key);
  if (stored) {
    return stored;
  }
  if (ast.name === "undefined" && key.startsWith("global:")) {
    return constantValue(undefined);
  }
  if (ast.name === "NaN" && key.startsWith("global:")) {
    return constantValue(Number.NaN);
  }
  if (ast.name === "Infinity" && key.startsWith("global:")) {
    return constantValue(Number.POSITIVE_INFINITY);
  }
  if (ast.name === "arguments" && key.startsWith("global:")) {
    return objectSymbol("arguments");
  }
  return stableSymbol(ast.name, key, ctx);
}

function evaluateUnary(
  ast: t.UnaryExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const argument = evaluateNode(
    ast.argument,
    symbolicPathValue(path, "argument"),
    state,
    ctx
  );
  if (
    ast.operator === "delete" &&
    (t.isMemberExpression(ast.argument) ||
      t.isOptionalMemberExpression(ast.argument))
  ) {
    invalidateObjectRoot(
      symbolicPathValue(symbolicPathValue(path, "argument"), "object"),
      state,
      ctx
    );
    recordImplicitEffect(state, ctx);
  }
  if (ast.operator === "void") {
    return constantValue(undefined);
  }
  const folded = foldUnary(ast.operator, argument);
  if (folded) {
    return folded;
  }
  if (ast.operator === "!") {
    const truth = sharedKnownTruthiness(argument);
    return truth === "unknown"
      ? operatorSymbol("!", [argument])
      : constantValue(truth === "false");
  }
  if (ast.operator === "typeof") {
    const typeName = typeofOfSymbolic(argument);
    if (typeName) {
      return constantValue(typeName);
    }
  }
  if (ast.operator === "+" || ast.operator === "-" || ast.operator === "~") {
    noteCoercionEffect(argument, state, ctx);
  }
  return operatorSymbol(ast.operator, [argument]);
}

function evaluateBinary(
  ast: t.BinaryExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const left = evaluateNode(
    ast.left,
    symbolicPathValue(path, "left"),
    state,
    ctx
  );
  const right = evaluateNode(
    ast.right,
    symbolicPathValue(path, "right"),
    state,
    ctx
  );
  const folded = foldBinary(ast.operator, left, right);
  if (folded) {
    return folded;
  }
  if (ast.operator === "in" || ast.operator === "instanceof") {
    recordImplicitEffect(state, ctx);
  } else if (ast.operator !== "===" && ast.operator !== "!==") {
    noteCoercionEffect(left, state, ctx);
    noteCoercionEffect(right, state, ctx);
  }
  return operatorSymbol(ast.operator, [left, right]);
}

function evaluateLogical(
  ast: t.LogicalExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const left = evaluateNode(
    ast.left,
    symbolicPathValue(path, "left"),
    state,
    ctx
  );
  const constant = constantOf(left);
  const rightPath = symbolicPathValue(path, "right");
  if (constant.ok) {
    if (ast.operator === "&&") {
      return constant.value
        ? evaluateNode(ast.right, rightPath, state, ctx)
        : left;
    }
    if (ast.operator === "||") {
      return constant.value
        ? left
        : evaluateNode(ast.right, rightPath, state, ctx);
    }
    if (ast.operator === "??") {
      return constant.value == null
        ? evaluateNode(ast.right, rightPath, state, ctx)
        : left;
    }
  }
  const truth = sharedKnownTruthiness(left);
  if (ast.operator === "&&") {
    if (truth === "false") return left;
    if (truth === "true") return evaluateNode(ast.right, rightPath, state, ctx);
  }
  if (ast.operator === "||") {
    if (truth === "true") return left;
    if (truth === "false")
      return evaluateNode(ast.right, rightPath, state, ctx);
  }
  if (ast.operator === "??") {
    if (definitelyNullish(left)) {
      return evaluateNode(ast.right, rightPath, state, ctx);
    }
    if (definitelyNonNullish(left)) return left;
  }
  const right = evaluateNode(ast.right, rightPath, state, ctx);
  return operatorSymbol(ast.operator, [left, right]);
}

function evaluateConditional(
  ast: t.ConditionalExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const test = evaluateNode(
    ast.test,
    symbolicPathValue(path, "test"),
    state,
    ctx
  );
  const truth = sharedKnownTruthiness(test);
  if (truth === "true") {
    return evaluateNode(
      ast.consequent,
      symbolicPathValue(path, "consequent"),
      state,
      ctx
    );
  }
  if (truth === "false") {
    return evaluateNode(
      ast.alternate,
      symbolicPathValue(path, "alternate"),
      state,
      ctx
    );
  }
  const consequent = evaluateNode(
    ast.consequent,
    symbolicPathValue(path, "consequent"),
    state,
    ctx
  );
  const alternate = evaluateNode(
    ast.alternate,
    symbolicPathValue(path, "alternate"),
    state,
    ctx
  );
  return operatorSymbol("conditional", [test, consequent, alternate]);
}

function evaluateTemplate(
  ast: t.TemplateLiteral,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const expressionPaths = symbolicPathValues(path, "expressions");
  const args = ast.expressions.map((expression, index) => {
    const value = evaluateNode(
      expression,
      expressionPaths[index] ?? null,
      state,
      ctx
    );
    noteCoercionEffect(value, state, ctx);
    return value;
  });
  const quasis = ast.quasis.map(
    (quasi) => quasi.value.cooked ?? quasi.value.raw
  );
  return operatorSymbol("template", args, quasis);
}

function evaluateSequence(
  ast: t.SequenceExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const expressionPaths = symbolicPathValues(path, "expressions");
  let value: SymbolicValue = unknownValue("empty-sequence");
  ast.expressions.forEach((expression, index) => {
    value = evaluateNode(
      expression,
      expressionPaths[index] ?? null,
      state,
      ctx
    );
  });
  return value;
}

function evaluateArray(
  ast: t.ArrayExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const elementPaths = symbolicPathValues(path, "elements");
  const properties: SymbolicProperties = {};
  let hasSpread = false;
  ast.elements.forEach((element, index) => {
    if (!element) {
      return;
    }
    if (t.isSpreadElement(element)) {
      evaluateNode(
        element.argument,
        symbolicPathValue(elementPaths[index] ?? null, "argument"),
        state,
        ctx
      );
      recordImplicitEffect(state, ctx);
      hasSpread = true;
      return;
    }
    setOwnProperty(
      properties,
      String(index),
      evaluateNode(element, elementPaths[index] ?? null, state, ctx)
    );
  });
  return hasSpread ? objectSymbol("array") : objectSymbol("array", properties);
}

function evaluateObject(
  ast: t.ObjectExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const propertyPaths = symbolicPathValues(path, "properties");
  const properties: SymbolicProperties = {};
  let unsafe = false;
  let hasSpread = false;
  ast.properties.forEach((property, index) => {
    const propertyPath = propertyPaths[index] ?? null;
    if (t.isSpreadElement(property)) {
      evaluateNode(
        property.argument,
        symbolicPathValue(propertyPath, "argument"),
        state,
        ctx
      );
      recordImplicitEffect(state, ctx);
      hasSpread = true;
      unsafe = true;
      return;
    }
    if (property.computed) {
      const keyValue = evaluateNode(
        property.key,
        symbolicPathValue(propertyPath, "key"),
        state,
        ctx
      );
      noteCoercionEffect(keyValue, state, ctx);
    }
    const name = staticKeyOf(property.key, property.computed, "object-key");
    if (name == null) {
      unsafe = true;
    }
    if (t.isObjectMethod(property)) {
      if (property.kind === "get" || property.kind === "set") {
        if (name != null) {
          Reflect.deleteProperty(properties, name);
        }
        unsafe = true;
        return;
      }
      if (name != null) {
        setOwnProperty(properties, name, objectSymbol("function"));
      }
      return;
    }
    const value = evaluateNode(
      property.value,
      symbolicPathValue(propertyPath, "value"),
      state,
      ctx
    );
    if (name == null || hasSpread) {
      return;
    }
    if (name === "__proto__" && !property.computed && !property.shorthand) {
      unsafe = true;
      return;
    }
    setOwnProperty(properties, name, value);
  });
  if (hasSpread) {
    return objectSymbol("object", undefined, unsafe);
  }
  return unsafe
    ? objectSymbol("object", properties, true)
    : objectSymbol("object", properties);
}

function evaluateMember(
  ast: t.MemberExpression | t.OptionalMemberExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  return evaluateMemberDetailed(ast, path, state, ctx).value;
}

interface MemberEvaluation {
  value: SymbolicValue;
  shortCircuited: boolean;
}
type EvaluateMemberDetailed = (
  ast: t.MemberExpression | t.OptionalMemberExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) => MemberEvaluation;

const evaluateMemberDetailed: EvaluateMemberDetailed = (
  ast,
  path,
  state,
  ctx
) => {
  const objectPath = symbolicPathValue(path, "object");
  const objectResult =
    t.isMemberExpression(ast.object) || t.isOptionalMemberExpression(ast.object)
      ? evaluateMemberDetailed(ast.object, objectPath, state, ctx)
      : {
          value: evaluateNode(ast.object, objectPath, state, ctx),
          shortCircuited: false,
        };
  if (objectResult.shortCircuited && ast.type === "OptionalMemberExpression") {
    return { value: constantValue(undefined), shortCircuited: true };
  }
  const object = objectResult.value;
  if (
    ast.type === "OptionalMemberExpression" &&
    ast.optional &&
    definitelyNullish(object)
  ) {
    return { value: constantValue(undefined), shortCircuited: true };
  }
  if (ast.computed) {
    const keyValue = evaluateNode(
      ast.property,
      symbolicPathValue(path, "property"),
      state,
      ctx
    );
    noteCoercionEffect(keyValue, state, ctx);
  }
  const name = staticKeyOf(ast.property, ast.computed, "reference");
  if (
    isSafeSymbolicObject(object) &&
    name != null &&
    Object.hasOwn(object.properties, name)
  ) {
    return {
      value: object.properties[name] ?? unknownValue("member-access"),
      shortCircuited: false,
    };
  }
  recordImplicitEffect(state, ctx);
  return { value: unknownValue("member-access"), shortCircuited: false };
};

function evaluateCall(
  ast: CallNode,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const calleePath = symbolicPathValue(path, "callee");
  const calleeResult =
    t.isMemberExpression(ast.callee) || t.isOptionalMemberExpression(ast.callee)
      ? evaluateMemberDetailed(ast.callee, calleePath, state, ctx)
      : {
          value: evaluateNode(ast.callee, calleePath, state, ctx),
          shortCircuited: false,
        };
  const calleeValue = calleeResult.value;
  if (
    ast.type === "OptionalCallExpression" &&
    (calleeResult.shortCircuited ||
      (ast.optional === true && definitelyNullish(calleeValue)))
  ) {
    return constantValue(undefined);
  }
  const argumentPaths = symbolicPathValues(path, "arguments");
  ast.arguments.forEach((argument, index) => {
    const argumentPath = argumentPaths[index] ?? null;
    if (t.isSpreadElement(argument)) {
      evaluateNode(
        argument.argument,
        symbolicPathValue(argumentPath, "argument"),
        state,
        ctx
      );
      recordImplicitEffect(state, ctx);
      return;
    }
    evaluateNode(argument, argumentPath, state, ctx);
  });
  recordObservation(ctx, {
    kind: "call",
    nodeId: ctx.nodeId,
    target: targetNameOf(ast.callee),
  });
  ctx.sawCall = true;
  // 闭包写入的外层绑定 / 未绑定全局可能在调用中改变：换成新的符号，
  // 防止调用前证明的常量继续影响调用后的分支。
  invalidateCallState(state, ctx);
  if (isDynamicCodeCallee(ast.callee)) {
    recordImplicitEffect(state, ctx, true);
  }
  return unknownValue("call");
}

function isDynamicCodeCallee(callee: t.Node | null | undefined) {
  if (!callee) return false;
  if (t.isIdentifier(callee)) {
    return callee.name === "eval" || callee.name === "Function";
  }
  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    return isDynamicCodeCallee(callee.property);
  }
  if (t.isSequenceExpression(callee)) {
    return isDynamicCodeCallee(callee.expressions.at(-1));
  }
  if (t.isParenthesizedExpression(callee)) {
    return isDynamicCodeCallee(callee.expression);
  }
  return false;
}

function evaluateTagged(
  ast: t.TaggedTemplateExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  evaluateNode(ast.tag, symbolicPathValue(path, "tag"), state, ctx);
  const expressionPaths = symbolicPathValues(
    symbolicPathValue(path, "quasi"),
    "expressions"
  );
  ast.quasi.expressions.forEach((expression, index) => {
    evaluateNode(expression, expressionPaths[index] ?? null, state, ctx);
  });
  recordObservation(ctx, {
    kind: "call",
    nodeId: ctx.nodeId,
    target: targetNameOf(ast.tag),
  });
  ctx.sawCall = true;
  invalidateCallState(state, ctx);
  return unknownValue("call");
}

function evaluateAssignment(
  ast: t.AssignmentExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const leftPath = symbolicPathValue(path, "left");
  const rightPath = symbolicPathValue(path, "right");
  if (t.isIdentifier(ast.left)) {
    const key = bindingKeyOf(leftPath, ast.left.name, ctx);
    const previous = evaluateIdentifier(ast.left, leftPath, state, ctx);
    if (isLogicalAssignment(ast.operator)) {
      const decision = logicalDecision(ast.operator, previous);
      if (decision === "skip") {
        return previous;
      }
      const right = evaluateNode(ast.right, rightPath, state, ctx);
      const symbol = freshSymbol(ast.left.name, key, ctx);
      state.set(key, symbol);
      recordObservation(ctx, {
        kind: "write",
        nodeId: ctx.nodeId,
        target: key,
      });
      return decision === "maybe" ? symbol : right;
    }
    const right = evaluateNode(ast.right, rightPath, state, ctx);
    if (ast.operator !== "=") {
      noteCoercionEffect(previous, state, ctx);
      noteCoercionEffect(right, state, ctx);
    }
    const symbol = freshSymbol(ast.left.name, key, ctx);
    state.set(key, symbol);
    recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: key });
    return symbol;
  }
  if (
    t.isMemberExpression(ast.left) ||
    t.isOptionalMemberExpression(ast.left)
  ) {
    const objectPath = symbolicPathValue(leftPath, "object");
    // JS 先求值赋值目标的引用（对象与计算键），再求值 RHS。
    const objectValue = evaluateNode(ast.left.object, objectPath, state, ctx);
    if (ast.left.computed) {
      const keyValue = evaluateNode(
        ast.left.property,
        symbolicPathValue(leftPath, "property"),
        state,
        ctx
      );
      noteCoercionEffect(keyValue, state, ctx);
    }
    const keyName = staticKeyOf(
      ast.left.property,
      ast.left.computed,
      "reference"
    );
    const safeMember =
      isSafeSymbolicObject(objectValue) &&
      keyName != null &&
      Object.hasOwn(objectValue.properties, keyName);
    const previous = safeMember
      ? (objectValue.properties[keyName] ?? unknownValue("member-access"))
      : unknownValue("member-read");
    const isLogical = isLogicalAssignment(ast.operator);
    if (isLogical) {
      const decision = safeMember
        ? logicalDecision(ast.operator, previous)
        : "maybe";
      if (decision === "skip") {
        return previous;
      }
      if (!safeMember) {
        recordImplicitEffect(state, ctx);
      }
      const right = evaluateNode(ast.right, rightPath, state, ctx);
      invalidateObjectRoot(objectPath, state, ctx);
      recordObservation(ctx, {
        kind: "write",
        nodeId: ctx.nodeId,
        target: targetNameOf(ast.left),
      });
      return decision === "take" ? right : unknownValue("assignment");
    }
    if (ast.operator !== "=") {
      if (!safeMember) {
        recordImplicitEffect(state, ctx);
      }
      const right = evaluateNode(ast.right, rightPath, state, ctx);
      noteCoercionEffect(previous, state, ctx);
      noteCoercionEffect(right, state, ctx);
      invalidateObjectRoot(objectPath, state, ctx);
      recordObservation(ctx, {
        kind: "write",
        nodeId: ctx.nodeId,
        target: targetNameOf(ast.left),
      });
      return unknownValue("assignment");
    }
    const right = evaluateNode(ast.right, rightPath, state, ctx);
    if (!safeMember) {
      recordImplicitEffect(state, ctx);
    }
    // 字段写入可能改写任何别名指向的同一对象；保留字面量属性会变成错误常量。
    invalidateObjectRoot(objectPath, state, ctx);
    recordObservation(ctx, {
      kind: "write",
      nodeId: ctx.nodeId,
      target: targetNameOf(ast.left),
    });
    return right;
  }
  // 解构赋值：先求值 RHS，再按模式从左到右写入 / 作废目标绑定。
  const right = evaluateNode(ast.right, rightPath, state, ctx);
  recordImplicitEffect(state, ctx);
  bindAssignmentTarget(ast.left, leftPath, state, ctx);
  return right;
}

function isLogicalAssignment(operator: string) {
  return operator === "&&=" || operator === "||=" || operator === "??=";
}

function logicalDecision(operator: string, value: SymbolicValue) {
  if (operator === "??=") {
    if (definitelyNullish(value)) return "take";
    if (definitelyNonNullish(value)) return "skip";
    return "maybe";
  }
  const truth = sharedKnownTruthiness(value);
  if (operator === "&&=") {
    return truth === "false" ? "skip" : truth === "true" ? "take" : "maybe";
  }
  return truth === "true" ? "skip" : truth === "false" ? "take" : "maybe";
}

/** 解构赋值目标：每个标识符换成新 SSA 符号，成员目标作废根对象。 */
function bindAssignmentTarget(
  target: t.Node | null | undefined,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  if (!target) {
    return;
  }
  if (t.isIdentifier(target)) {
    const key = bindingKeyOf(path, target.name, ctx);
    const symbol = freshSymbol(target.name, key, ctx);
    state.set(key, symbol);
    recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: key });
    return;
  }
  if (t.isAssignmentPattern(target)) {
    const rightPath = symbolicPathValue(path, "right");
    if (rightPath?.node) {
      evaluateNode(rightPath.node, rightPath, state, ctx);
    } else if (target.right) {
      evaluateNode(target.right, null, state, ctx);
    }
    bindAssignmentTarget(
      target.left,
      symbolicPathValue(path, "left"),
      state,
      ctx
    );
    return;
  }
  if (t.isRestElement(target)) {
    bindAssignmentTarget(
      target.argument,
      symbolicPathValue(path, "argument"),
      state,
      ctx
    );
    return;
  }
  if (t.isArrayPattern(target)) {
    const elementPaths = symbolicPathValues(path, "elements");
    target.elements.forEach((element, index) => {
      if (element) {
        bindAssignmentTarget(element, elementPaths[index] ?? null, state, ctx);
      }
    });
    return;
  }
  if (t.isObjectPattern(target)) {
    const propertyPaths = symbolicPathValues(path, "properties");
    target.properties.forEach((property, index) => {
      const propertyPath = propertyPaths[index] ?? null;
      if (t.isRestElement(property)) {
        bindAssignmentTarget(
          property.argument,
          symbolicPathValue(propertyPath, "argument"),
          state,
          ctx
        );
        return;
      }
      if (!t.isObjectProperty(property)) {
        return;
      }
      if (property.computed) {
        evaluateNode(
          property.key,
          symbolicPathValue(propertyPath, "key"),
          state,
          ctx
        );
      }
      bindAssignmentTarget(
        property.value,
        symbolicPathValue(propertyPath, "value"),
        state,
        ctx
      );
    });
    return;
  }
  if (t.isMemberExpression(target) || t.isOptionalMemberExpression(target)) {
    const objectPath = symbolicPathValue(path, "object");
    evaluateNode(target.object, objectPath, state, ctx);
    if (target.computed) {
      evaluateNode(
        target.property,
        symbolicPathValue(path, "property"),
        state,
        ctx
      );
    }
    invalidateObjectRoot(objectPath, state, ctx);
    recordObservation(ctx, {
      kind: "write",
      nodeId: ctx.nodeId,
      target: targetNameOf(target),
    });
    return;
  }
  recordObservation(ctx, {
    kind: "write",
    nodeId: ctx.nodeId,
    target: targetNameOf(target),
  });
}

function evaluateUpdate(
  ast: t.UpdateExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const argumentPath = symbolicPathValue(path, "argument");
  const previous = evaluateNode(ast.argument, argumentPath, state, ctx);
  if (t.isIdentifier(ast.argument)) {
    const key = bindingKeyOf(argumentPath, ast.argument.name, ctx);
    noteCoercionEffect(previous, state, ctx);
    const symbol = freshSymbol(ast.argument.name, key, ctx);
    state.set(key, symbol);
    recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: key });
    if (ast.prefix) {
      return symbol;
    }
    return postfixResult(previous);
  }
  if (
    t.isMemberExpression(ast.argument) ||
    t.isOptionalMemberExpression(ast.argument)
  ) {
    noteCoercionEffect(previous, state, ctx);
    recordImplicitEffect(state, ctx);
    invalidateObjectRoot(symbolicPathValue(argumentPath, "object"), state, ctx);
  }
  recordObservation(ctx, {
    kind: "write",
    nodeId: ctx.nodeId,
    target: targetNameOf(ast.argument),
  });
  return unknownValue("update");
}

function postfixResult(previous: SymbolicValue) {
  if (previous.kind !== "constant") {
    return unknownValue("update");
  }
  if (
    typeof previous.value === "number" ||
    typeof previous.value === "bigint"
  ) {
    return previous;
  }
  try {
    return constantValue(applyUnaryOperator("+", previous.value));
  } catch {
    return unknownValue("update");
  }
}

function foldUnary(operator: string, argument: SymbolicValue) {
  const constant = constantOf(argument);
  if (!constant.ok) {
    return null;
  }
  try {
    return constantValue(applyUnaryOperator(operator, constant.value));
  } catch {
    return null;
  }
}

function foldBinary(
  operator: string,
  left: SymbolicValue,
  right: SymbolicValue
) {
  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);
  if (!leftConstant.ok || !rightConstant.ok) {
    return null;
  }
  try {
    return constantValue(
      applyBinaryOperator(operator, leftConstant.value, rightConstant.value)
    );
  } catch {
    return null;
  }
}

type ObjectSymbol = (
  objectKind: string,
  properties?: SymbolicProperties,
  unsafe?: boolean
) => SymbolicObject;

const objectSymbol: ObjectSymbol = (objectKind, properties, unsafe) => {
  if (properties === undefined && !unsafe) {
    return { kind: "object", objectKind };
  }
  return {
    kind: "object",
    objectKind,
    ...(properties === undefined ? {} : { properties }),
    ...(unsafe ? { unsafe: true } : {}),
  };
};

type OperatorSymbol = (
  operator: string,
  args: SymbolicValue[],
  quasis?: readonly string[]
) => SymbolicOperator;

const operatorSymbol: OperatorSymbol = (operator, args, quasis) => ({
  kind: "operator",
  operator,
  args,
  ...(quasis ? { quasis } : {}),
});
