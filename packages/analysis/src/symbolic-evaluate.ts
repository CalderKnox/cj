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
  ensureContext,
  freshSymbol,
  recordObservation,
  splitNode,
  stableSymbol,
  symbolicPathValue,
  symbolicPathValues,
  unknownValue,
} from "./symbolic-shared.js";
import type {
  SymbolicContext,
  SymbolicObject,
  SymbolicOperator,
  SymbolicPathLike,
  SymbolicValue,
} from "./symbolic-shared.js";

/** 符号 truthiness 三态。 */
export type SymbolicTruthiness = "true" | "false" | "unknown";

type EvaluateNode = (
  ast: t.Node | null | undefined,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) => SymbolicValue;

type SymbolicProperties = NonNullable<SymbolicObject["properties"]>;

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
    return objectSymbol("this");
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

  if (t.isClassExpression(ast)) {
    return objectSymbol("class");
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
    return unknownValue("await");
  }

  if (t.isYieldExpression(ast)) {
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
  }

  return (
    foldUnary(ast.operator, argument) ??
    operatorSymbol(ast.operator, [argument])
  );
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

  return (
    foldBinary(ast.operator, left, right) ??
    operatorSymbol(ast.operator, [left, right])
  );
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
  const truth = knownTruthiness(test);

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
  const args = ast.expressions.map((expression, index) =>
    evaluateNode(expression, expressionPaths[index] ?? null, state, ctx)
  );

  return operatorSymbol("template", args);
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

      return;
    }

    properties[String(index)] = evaluateNode(
      element,
      elementPaths[index] ?? null,
      state,
      ctx
    );
  });

  return objectSymbol("array", properties);
}

function evaluateObject(
  ast: t.ObjectExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const propertyPaths = symbolicPathValues(path, "properties");
  const properties: SymbolicProperties = {};

  ast.properties.forEach((property, index) => {
    const propertyPath = propertyPaths[index] ?? null;

    if (t.isSpreadElement(property)) {
      evaluateNode(
        property.argument,
        symbolicPathValue(propertyPath, "argument"),
        state,
        ctx
      );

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

    const name = staticKeyOf(property.key, property.computed, "object-key");

    if (name == null) {
      return;
    }

    if (t.isObjectMethod(property)) {
      // getter / setter 不是普通属性值：读取会执行用户代码，不能当作常量。
      if (property.kind === "get" || property.kind === "set") {
        return;
      }

      properties[name] = objectSymbol("function");

      return;
    }

    properties[name] = evaluateNode(
      property.value,
      symbolicPathValue(propertyPath, "value"),
      state,
      ctx
    );
  });

  return objectSymbol("object", properties);
}

function evaluateMember(
  ast: t.MemberExpression | t.OptionalMemberExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const object = evaluateNode(
    ast.object,
    symbolicPathValue(path, "object"),
    state,
    ctx
  );

  if (ast.computed) {
    evaluateNode(ast.property, symbolicPathValue(path, "property"), state, ctx);
  }

  const name = staticKeyOf(ast.property, ast.computed, "reference");

  if (object.kind === "object" && name != null && object.properties) {
    const value = object.properties[name];

    if (value) {
      return value;
    }
  }

  return unknownValue("member-access");
}

function evaluateCall(
  ast: CallNode,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  evaluateNode(ast.callee, symbolicPathValue(path, "callee"), state, ctx);
  const argumentPaths = symbolicPathValues(path, "arguments");

  ast.arguments.forEach((argument, index) => {
    evaluateNode(argument, argumentPaths[index] ?? null, state, ctx);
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

  return unknownValue("call");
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

/** 调用边界之后刷新可能被闭包 / 未知代码改写的绑定。 */
function invalidateCallState(
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  // 对象 / 数组字面量可能通过实参或闭包逃逸，调用后不再保留其属性常量。
  const keys = [...state.keys()]
    .filter(
      (key) =>
        ctx.capturedKeys.has(key) ||
        key.startsWith("global:") ||
        isMutableObjectValue(state.get(key))
    )
    .sort();

  for (const key of keys) {
    state.set(key, freshSymbol(nameOfBindingKey(key), key, ctx));
  }
}

/** 字段写入 / 删除之后作废根绑定（以及共享同一对象值的所有别名）。 */
function invalidateObjectRoot(
  objectPath: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  if (!objectPath?.node) {
    return;
  }

  let current: SymbolicPathLike | null = objectPath;

  while (current?.node) {
    if (
      !t.isMemberExpression(current.node) &&
      !t.isOptionalMemberExpression(current.node)
    ) {
      break;
    }

    current = symbolicPathValue(current, "object");
  }

  if (!current?.node || !t.isIdentifier(current.node)) {
    return;
  }

  const key = bindingKeyOf(current, current.node.name, ctx);
  const value = state.get(key);
  const targets =
    value?.kind === "object" && value.properties != null
      ? [...state.keys()].filter((candidate) => state.get(candidate) === value)
      : [key];

  for (const target of targets.sort()) {
    state.set(target, freshSymbol(nameOfBindingKey(target), target, ctx));
  }
}

function isMutableObjectValue(value: SymbolicValue | undefined) {
  if (!value || value.kind !== "object") {
    return false;
  }

  return value.properties != null;
}

function nameOfBindingKey(key: string) {
  if (key.startsWith("global:")) {
    return key.slice("global:".length);
  }

  const hash = key.indexOf("#");

  return hash === -1 ? key : key.slice(0, hash);
}

function evaluateAssignment(
  ast: t.AssignmentExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const leftPath = symbolicPathValue(path, "left");

  if (t.isIdentifier(ast.left)) {
    evaluateNode(ast.right, symbolicPathValue(path, "right"), state, ctx);
    const key = bindingKeyOf(leftPath, ast.left.name, ctx);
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
    evaluateNode(ast.left.object, objectPath, state, ctx);

    if (ast.left.computed) {
      evaluateNode(
        ast.left.property,
        symbolicPathValue(leftPath, "property"),
        state,
        ctx
      );
    }

    const right = evaluateNode(
      ast.right,
      symbolicPathValue(path, "right"),
      state,
      ctx
    );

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
  const right = evaluateNode(
    ast.right,
    symbolicPathValue(path, "right"),
    state,
    ctx
  );

  bindAssignmentTarget(ast.left, leftPath, state, ctx);

  return right;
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

  evaluateNode(ast.argument, argumentPath, state, ctx);

  if (t.isIdentifier(ast.argument)) {
    const key = bindingKeyOf(argumentPath, ast.argument.name, ctx);
    const symbol = freshSymbol(ast.argument.name, key, ctx);

    state.set(key, symbol);
    recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: key });

    return symbol;
  }

  if (
    t.isMemberExpression(ast.argument) ||
    t.isOptionalMemberExpression(ast.argument)
  ) {
    invalidateObjectRoot(symbolicPathValue(argumentPath, "object"), state, ctx);
  }

  recordObservation(ctx, {
    kind: "write",
    nodeId: ctx.nodeId,
    target: targetNameOf(ast.argument),
  });

  return unknownValue("update");
}

type KnownTruthiness = (
  value: SymbolicValue | null | undefined
) => SymbolicTruthiness;

/** 抽象 truthiness：`"true"` / `"false"` / `"unknown"`。 */
export const knownTruthiness: KnownTruthiness = (value) => {
  if (!value) {
    return "unknown";
  }

  const constant = constantOf(value);

  if (constant.ok) {
    return constant.value ? "true" : "false";
  }

  if (value.kind === "object") {
    return "true";
  }

  if (value.kind === "operator" && value.operator === "typeof") {
    return "true";
  }

  return "unknown";
};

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
  properties?: SymbolicProperties
) => SymbolicObject;

const objectSymbol: ObjectSymbol = (objectKind, properties) => {
  if (properties === undefined) {
    return { kind: "object", objectKind };
  }

  return { kind: "object", objectKind, properties };
};

type OperatorSymbol = (
  operator: string,
  args: SymbolicValue[]
) => SymbolicOperator;

const operatorSymbol: OperatorSymbol = (operator, args) => ({
  kind: "operator",
  operator,
  args,
});
