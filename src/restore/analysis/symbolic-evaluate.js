import * as t from "@babel/types";

import {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
} from "../transformer/expression/evaluator.js";

import {
  bindingKeyOf,
  constantOf,
  constantValue,
  ensureContext,
  freshSymbol,
  recordObservation,
  splitNode,
  stableSymbol,
  unknownValue,
} from "./symbolic-shared.js";

/**
 * 对表达式做符号求值。赋值 / 声明 / 更新会产生新符号 id（SSA 版本）。
 *
 * 纯读取：不修改 AST；赋值只更新传入的 `state`。无法建模的节点返回
 * `{ kind: "unknown", reason }`；调用返回 `reason: "call"` 并记录观测。
 *
 * @param {import("@babel/traverse").NodePath | import("@babel/types").Node} node
 * @param {Map<string, import("./symbolic-shared.js").SymbolicValue>} state
 * @param {object} [context]
 * @returns {import("./symbolic-shared.js").SymbolicValue}
 */
export function evaluateSymbolic(node, state, context) {
  const ctx = ensureContext(context);
  const bindings = state instanceof Map ? state : new Map();
  const { path, ast } = splitNode(node);
  return evaluateNode(ast, path, bindings, ctx);
}

function evaluateNode(ast, path, state, ctx) {
  if (!ast || typeof ast.type !== "string") return unknownValue("missing-node");
  if (t.isExpression(ast)) {
    const folded = evaluateConstant(ast);
    if (folded.ok) return constantValue(folded.value);
  }
  if (t.isExpressionStatement(ast)) {
    return evaluateNode(ast.expression, path?.get?.("expression") ?? null, state, ctx);
  }
  switch (ast.type) {
    case "Identifier":
      return evaluateIdentifier(ast, path, state, ctx);
    case "ParenthesizedExpression":
      return evaluateNode(ast.expression, path?.get?.("expression") ?? null, state, ctx);
    case "ThisExpression":
      return { kind: "object", objectKind: "this" };
    case "Super":
      return { kind: "object", objectKind: "super" };
    case "RegExpLiteral":
      return { kind: "object", objectKind: "regexp" };
    case "ArrayExpression":
      return evaluateArray(ast, path, state, ctx);
    case "ObjectExpression":
      return evaluateObject(ast, path, state, ctx);
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return { kind: "object", objectKind: "function" };
    case "ClassExpression":
      return { kind: "object", objectKind: "class" };
    case "UnaryExpression":
      return evaluateUnary(ast, path, state, ctx);
    case "BinaryExpression":
      return evaluateBinary(ast, path, state, ctx);
    case "LogicalExpression":
      return evaluateLogical(ast, path, state, ctx);
    case "ConditionalExpression":
      return evaluateConditional(ast, path, state, ctx);
    case "TemplateLiteral":
      return evaluateTemplate(ast, path, state, ctx);
    case "SequenceExpression":
      return evaluateSequence(ast, path, state, ctx);
    case "MemberExpression":
    case "OptionalMemberExpression":
      return evaluateMember(ast, path, state, ctx);
    case "CallExpression":
    case "OptionalCallExpression":
    case "NewExpression":
      return evaluateCall(ast, path, state, ctx);
    case "TaggedTemplateExpression":
      return evaluateTagged(ast, path, state, ctx);
    case "AssignmentExpression":
      return evaluateAssignment(ast, path, state, ctx);
    case "UpdateExpression":
      return evaluateUpdate(ast, path, state, ctx);
    case "AwaitExpression":
      return unknownValue("await");
    case "YieldExpression":
      return unknownValue("yield");
    default:
      return unknownValue(`unsupported:${ast.type}`);
  }
}

function evaluateIdentifier(ast, path, state, ctx) {
  const key = bindingKeyOf(path, ast.name, ctx);
  if (state.has(key)) return state.get(key);
  if (ast.name === "undefined" && key.startsWith("global:")) return constantValue(undefined);
  if (ast.name === "arguments" && key.startsWith("global:")) {
    return { kind: "object", objectKind: "arguments" };
  }
  return stableSymbol(ast.name, key, ctx);
}

function evaluateUnary(ast, path, state, ctx) {
  const argument = evaluateNode(ast.argument, path?.get?.("argument") ?? null, state, ctx);
  const folded = foldUnary(ast.operator, argument);
  return folded ?? { kind: "operator", operator: ast.operator, args: [argument] };
}

function evaluateBinary(ast, path, state, ctx) {
  const left = evaluateNode(ast.left, path?.get?.("left") ?? null, state, ctx);
  const right = evaluateNode(ast.right, path?.get?.("right") ?? null, state, ctx);
  const folded = foldBinary(ast.operator, left, right);
  return folded ?? { kind: "operator", operator: ast.operator, args: [left, right] };
}

function evaluateLogical(ast, path, state, ctx) {
  const left = evaluateNode(ast.left, path?.get?.("left") ?? null, state, ctx);
  const constant = constantOf(left);
  const rightPath = path?.get?.("right") ?? null;
  if (constant.ok) {
    if (ast.operator === "&&")
      return constant.value ? evaluateNode(ast.right, rightPath, state, ctx) : left;
    if (ast.operator === "||")
      return constant.value ? left : evaluateNode(ast.right, rightPath, state, ctx);
    if (ast.operator === "??")
      return constant.value != null ? left : evaluateNode(ast.right, rightPath, state, ctx);
  }
  const right = evaluateNode(ast.right, rightPath, state, ctx);
  return { kind: "operator", operator: ast.operator, args: [left, right] };
}

function evaluateConditional(ast, path, state, ctx) {
  const test = evaluateNode(ast.test, path?.get?.("test") ?? null, state, ctx);
  const truth = knownTruthiness(test);
  if (truth === "true")
    return evaluateNode(ast.consequent, path?.get?.("consequent") ?? null, state, ctx);
  if (truth === "false")
    return evaluateNode(ast.alternate, path?.get?.("alternate") ?? null, state, ctx);
  const consequent = evaluateNode(ast.consequent, path?.get?.("consequent") ?? null, state, ctx);
  const alternate = evaluateNode(ast.alternate, path?.get?.("alternate") ?? null, state, ctx);
  return { kind: "operator", operator: "conditional", args: [test, consequent, alternate] };
}

function evaluateTemplate(ast, path, state, ctx) {
  const expressionPaths = path?.get?.("expressions") ?? null;
  const args = ast.expressions.map((expression, index) =>
    evaluateNode(expression, expressionPaths?.[index] ?? null, state, ctx),
  );
  return { kind: "operator", operator: "template", args };
}

function evaluateSequence(ast, path, state, ctx) {
  const expressionPaths = path?.get?.("expressions") ?? null;
  let value = unknownValue("empty-sequence");
  ast.expressions.forEach((expression, index) => {
    value = evaluateNode(expression, expressionPaths?.[index] ?? null, state, ctx);
  });
  return value;
}

function evaluateArray(ast, path, state, ctx) {
  const elementPaths = path?.get?.("elements") ?? null;
  const properties = {};
  ast.elements.forEach((element, index) => {
    if (!element) return;
    if (t.isSpreadElement(element)) {
      evaluateNode(element.argument, elementPaths?.[index]?.get?.("argument") ?? null, state, ctx);
      return;
    }
    properties[String(index)] = evaluateNode(element, elementPaths?.[index] ?? null, state, ctx);
  });
  return { kind: "object", objectKind: "array", properties };
}

function evaluateObject(ast, path, state, ctx) {
  const propertyPaths = path?.get?.("properties") ?? null;
  const properties = {};
  ast.properties.forEach((property, index) => {
    const propertyPath = propertyPaths?.[index] ?? null;
    if (t.isSpreadElement(property)) {
      evaluateNode(property.argument, propertyPath?.get?.("argument") ?? null, state, ctx);
      return;
    }
    if (property.computed)
      evaluateNode(property.key, propertyPath?.get?.("key") ?? null, state, ctx);
    const name = staticKeyName(property.key, property.computed);
    if (name == null) return;
    if (t.isObjectMethod(property)) {
      properties[name] = { kind: "object", objectKind: "function" };
      return;
    }
    properties[name] = evaluateNode(
      property.value,
      propertyPath?.get?.("value") ?? null,
      state,
      ctx,
    );
  });
  return { kind: "object", objectKind: "object", properties };
}

function evaluateMember(ast, path, state, ctx) {
  const object = evaluateNode(ast.object, path?.get?.("object") ?? null, state, ctx);
  if (ast.computed) evaluateNode(ast.property, path?.get?.("property") ?? null, state, ctx);
  const name = staticKeyName(ast.property, ast.computed);
  if (object.kind === "object" && name != null && object.properties) {
    if (Object.hasOwn(object.properties, name)) return object.properties[name];
  }
  return unknownValue("member-access");
}

function evaluateCall(ast, path, state, ctx) {
  evaluateNode(ast.callee, path?.get?.("callee") ?? null, state, ctx);
  const argumentPaths = path?.get?.("arguments") ?? null;
  (ast.arguments ?? []).forEach((argument, index) => {
    evaluateNode(argument, argumentPaths?.[index] ?? null, state, ctx);
  });
  recordObservation(ctx, {
    kind: "call",
    nodeId: ctx.nodeId,
    target: staticCalleeName(ast.callee),
  });
  ctx.sawCall = true;
  return unknownValue("call");
}

function evaluateTagged(ast, path, state, ctx) {
  evaluateNode(ast.tag, path?.get?.("tag") ?? null, state, ctx);
  const expressionPaths = path?.get?.("quasi.expressions") ?? null;
  (ast.quasi?.expressions ?? []).forEach((expression, index) => {
    evaluateNode(expression, expressionPaths?.[index] ?? null, state, ctx);
  });
  recordObservation(ctx, { kind: "call", nodeId: ctx.nodeId, target: staticCalleeName(ast.tag) });
  ctx.sawCall = true;
  return unknownValue("call");
}

function evaluateAssignment(ast, path, state, ctx) {
  const right = evaluateNode(ast.right, path?.get?.("right") ?? null, state, ctx);
  const leftPath = path?.get?.("left") ?? null;
  if (t.isIdentifier(ast.left)) {
    const key = bindingKeyOf(leftPath, ast.left.name, ctx);
    const symbol = freshSymbol(ast.left.name, key, ctx);
    state.set(key, symbol);
    recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: key });
    return symbol;
  }
  if (t.isMemberExpression(ast.left) || t.isOptionalMemberExpression(ast.left)) {
    evaluateNode(ast.left.object, leftPath?.get?.("object") ?? null, state, ctx);
    if (ast.left.computed) {
      evaluateNode(ast.left.property, leftPath?.get?.("property") ?? null, state, ctx);
    }
  }
  recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: accessNameOf(ast.left) });
  return right;
}

function evaluateUpdate(ast, path, state, ctx) {
  const argumentPath = path?.get?.("argument") ?? null;
  evaluateNode(ast.argument, argumentPath, state, ctx);
  if (t.isIdentifier(ast.argument)) {
    const key = bindingKeyOf(argumentPath, ast.argument.name, ctx);
    const symbol = freshSymbol(ast.argument.name, key, ctx);
    state.set(key, symbol);
    recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: key });
    return symbol;
  }
  recordObservation(ctx, { kind: "write", nodeId: ctx.nodeId, target: accessNameOf(ast.argument) });
  return unknownValue("update");
}

/** 抽象 truthiness：`"true"` / `"false"` / `"unknown"`。 */
export function knownTruthiness(value) {
  if (!value) return "unknown";
  const constant = constantOf(value);
  if (constant.ok) return constant.value ? "true" : "false";
  if (value.kind === "object") return "true";
  if (value.kind === "operator" && value.operator === "typeof") return "true";
  return "unknown";
}

/** 静态属性名（非计算标识符 / 字符串 / 数字 / 私有名）。 */
function staticKeyName(key, computed) {
  if (!key) return null;
  if (!computed && t.isIdentifier(key)) return key.name;
  if (!computed && t.isPrivateName(key)) return `#${key.id.name}`;
  if (t.isStringLiteral(key)) return key.value;
  if (t.isNumericLiteral(key)) return String(key.value);
  return null;
}

/** 静态 callee 名，仅用于观测 target，不解析绑定。 */
function staticCalleeName(callee) {
  if (!callee) return null;
  if (t.isIdentifier(callee)) return callee.name;
  if (t.isSuper(callee)) return "super";
  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const base = staticCalleeName(callee.object);
    const property = staticKeyName(callee.property, callee.computed);
    if (property == null) return base;
    return base ? `${base}.${property}` : property;
  }
  if (t.isCallExpression(callee)) return staticCalleeName(callee.callee);
  return null;
}

/** 静态访问路径，仅用于观测 target。 */
function accessNameOf(node) {
  if (!node) return null;
  if (t.isIdentifier(node)) return node.name;
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const base = accessNameOf(node.object);
    const property = staticKeyName(node.property, node.computed);
    if (property == null) return base;
    return base ? `${base}.${property}` : property;
  }
  return null;
}

function foldUnary(operator, argument) {
  const constant = constantOf(argument);
  if (!constant.ok) return null;
  try {
    return constantValue(applyUnaryOperator(operator, constant.value));
  } catch {
    return null;
  }
}

function foldBinary(operator, left, right) {
  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);
  if (!leftConstant.ok || !rightConstant.ok) return null;
  try {
    return constantValue(applyBinaryOperator(operator, leftConstant.value, rightConstant.value));
  } catch {
    return null;
  }
}
