import type { Binding } from "@babel/traverse";
import * as t from "@babel/types";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import type { FunctionCFG } from "./cfg.js";

/**
 * 符号执行内部共享原语：符号值、绑定 key、上下文与稳定序列化。
 *
 * 这些原语只被 `symbolic*.js` 使用，不构成公共 API；拆分出来是为了让
 * `symbolic.js` 保持在文件大小预算内。
 *
 */

/** 具体常量符号值。 */
export interface SymbolicConstant {
  readonly kind: "constant";
  readonly value: PrimitiveConstant;
}

/** SSA 或稳定绑定对应的符号。 */
export interface SymbolicSymbol {
  readonly kind: "symbol";
  readonly id: string;
  readonly name: string;
  readonly bindingKey: string;
}

/** 纯算子节点。 */
export interface SymbolicOperator {
  readonly kind: "operator";
  readonly operator: string;
  readonly args: SymbolicValue[];
  readonly quasis?: readonly string[];
}

/** 不透明对象摘要。 */
export interface SymbolicObject {
  readonly kind: "object";
  readonly objectKind: string;
  readonly properties?: Record<string, SymbolicValue>;
  readonly unsafe?: boolean;
}

/** 无法继续证明的符号值。 */
export interface SymbolicUnknown {
  readonly kind: "unknown";
  readonly reason: string;
}

/** 符号执行值代数。 */
export type SymbolicValue =
  | SymbolicConstant
  | SymbolicSymbol
  | SymbolicOperator
  | SymbolicObject
  | SymbolicUnknown;

/** 调用 / 写入 / 抛出观测。 */
export interface SymbolicObservation {
  readonly kind: "call" | "write" | "throw";
  readonly nodeId: number;
  readonly target: string | null;
}

/** 符号求值接受的最小 NodePath 投影。 */
export interface SymbolicPathLike {
  readonly node: t.Node | null;
  readonly scope: {
    readonly getBinding: (name: string) => Binding | null | undefined;
  };
}

/** 一轮符号执行的可变共享上下文。 */
export interface SymbolicContext {
  bindingKeys: WeakMap<Binding, string>;
  bindingCount: number;
  symbolCount: number;
  constraintCount: number;
  stableSymbols: Map<string, SymbolicSymbol>;
  capturedKeys: Set<string>;
  nodeId: number;
  observations: SymbolicObservation[];
  sawCall: boolean;
  sawImplicitEffect: boolean;
  includeObservations: boolean;
}

/** 构造具体常量符号值。 */
export function constantValue(value: SymbolicConstant["value"]) {
  return { kind: "constant", value } satisfies SymbolicConstant;
}

/** 构造未知符号值。 */
export function unknownValue(reason: string) {
  return { kind: "unknown", reason } satisfies SymbolicUnknown;
}

/** @param {SymbolicValue} value */
export function constantOf(value: SymbolicValue | null | undefined) {
  if (value?.kind === "constant") {
    return { ok: true, value: value.value };
  }

  return { ok: false, value: undefined };
}

/** @param {SymbolicValue} value */
export function isStringConstant(value: SymbolicValue | null | undefined) {
  const constant = constantOf(value);

  return constant.ok && typeof constant.value === "string";
}

/** @param {SymbolicValue} value */
export function isTypeofOperator(value: SymbolicValue | null | undefined) {
  return Boolean(
    value?.kind === "operator" &&
    value.operator === "typeof" &&
    value.args?.length === 1
  );
}

/**
 * 可参与约束的纯算子。未列出的算子（如任意 `f(x)`）视为不透明，
 * 相关约束只能给出 `unknown`，不能被当作可证明的项。
 */
const PURE_OPERATORS = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "<<",
  ">>",
  ">>>",
  "&",
  "|",
  "^",
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
  "!",
  "~",
  "void",
  "typeof",
  "&&",
  "||",
  "??",
  "conditional",
  "template",
]);

/** @param {SymbolicValue} value */
export function isConstraintTerm(value: SymbolicValue | null | undefined) {
  if (!value) {
    return false;
  }

  if (value.kind === "symbol" || value.kind === "constant") {
    return true;
  }

  if (value.kind === "operator" && PURE_OPERATORS.has(value.operator)) {
    return (value.args ?? []).every(isConstraintTerm);
  }

  return false;
}

/**
 * 结构化的项 key；只有 symbol / operator 才有稳定身份。
 * @param {SymbolicValue} value
 */
type TermKey = (value: SymbolicValue | null | undefined) => string;

/** 生成结构化项 key。 */
export const termKey: TermKey = (value) => {
  if (!value) {
    return "?";
  }

  if (value.kind === "symbol") {
    return `s:${value.id}:${value.bindingKey}`;
  }

  if (value.kind === "operator") {
    const base = `o:${value.operator}(${(value.args ?? []).map(termKey).join(",")})`;

    return value.quasis && value.quasis.length > 0
      ? `${base}|q:${JSON.stringify(value.quasis)}`
      : base;
  }

  if (value.kind === "constant") {
    return `c:${typeof value.value}:${stableScalar(value.value)}`;
  }

  return "?";
};

/** 生成可稳定比较的标量文本。 */
export function stableScalar(value: SymbolicConstant["value"]) {
  if (typeof value === "bigint") {
    return `${value}n`;
  }

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }

    if (Object.is(value, -0)) {
      return "-0";
    }

    if (value === Infinity) {
      return "Infinity";
    }

    if (value === -Infinity) {
      return "-Infinity";
    }
  }

  if (value === undefined) {
    return "undefined";
  }

  const json = JSON.stringify(value);

  return json === undefined ? String(value) : json;
}

/**
 * 生成用于路径去重的结构化指纹：必须保留 SSA 符号 id、对象属性与 unknown 原因，
 * 否则同名符号或不同对象字面量会被错误合并。
 */
export function symbolicFingerprint(
  value: SymbolicValue | null | undefined
): string {
  if (!value) {
    return "?";
  }

  switch (value.kind) {
    case "constant": {
      return `c:${typeof value.value}:${stableScalar(value.value)}`;
    }

    case "symbol": {
      return `s:${value.id}:${value.bindingKey}`;
    }

    case "operator": {
      const args = (value.args ?? []).map(symbolicFingerprint).join(",");
      const quasis =
        value.quasis && value.quasis.length > 0
          ? `|q:${JSON.stringify(value.quasis)}`
          : "";

      return `o:${value.operator}(${args})${quasis}`;
    }

    case "object": {
      const properties = value.properties ?? {};
      const entries = Object.keys(properties)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${symbolicFingerprint(properties[key])}`
        );

      return `obj:${value.objectKind}${value.unsafe ? "!" : ""}{${entries.join(",")}}`;
    }

    case "unknown": {
      return `u:${value.reason}`;
    }

    default: {
      return "?";
    }
  }
}

/** @param {SymbolicValue} value */
type DescribeSymbolic = (value: SymbolicValue | null | undefined) => string;

/** 生成用于 evidence / 错误信息的符号可读文本。 */
export const describeSymbolic: DescribeSymbolic = (value) => {
  if (!value) {
    return "?";
  }

  switch (value.kind) {
    case "constant": {
      return stableScalar(value.value);
    }

    case "symbol": {
      return value.name;
    }

    case "operator": {
      return `${value.operator}(${(value.args ?? []).map(describeSymbolic).join(", ")})`;
    }

    case "object": {
      return `<${value.objectKind}>`;
    }

    default: {
      return "?";
    }
  }
};

/**
 * 惰性初始化共享上下文（允许外部传入普通对象）。
 * @param {object | null | undefined} context
 */
export function ensureContext(
  context: Partial<SymbolicContext> | null | undefined
) {
  // SAFETY: ensureContext() fills every required field before returning.
  const ctx = (context ?? {}) as Partial<SymbolicContext>;
  ctx.bindingKeys ??= new WeakMap();

  if (!Number.isInteger(ctx.bindingCount)) {
    ctx.bindingCount = 0;
  }

  if (!Number.isInteger(ctx.symbolCount)) {
    ctx.symbolCount = 0;
  }

  if (!Number.isInteger(ctx.constraintCount)) {
    ctx.constraintCount = 0;
  }

  if (!(ctx.stableSymbols instanceof Map)) {
    ctx.stableSymbols = new Map();
  }

  if (!(ctx.capturedKeys instanceof Set)) {
    ctx.capturedKeys = new Set();
  }

  if (typeof ctx.nodeId !== "number") {
    ctx.nodeId = -1;
  }

  if (!Array.isArray(ctx.observations)) {
    ctx.observations = [];
  }

  if (typeof ctx.sawCall !== "boolean") {
    ctx.sawCall = false;
  }

  if (typeof ctx.sawImplicitEffect !== "boolean") {
    ctx.sawImplicitEffect = false;
  }

  if (typeof ctx.includeObservations !== "boolean") {
    ctx.includeObservations = true;
  }

  // SAFETY: all required fields were normalized by the guards above.
  return ctx as SymbolicContext;
}

/** 可同时容纳 Babel AST 节点与 NodePath 的输入。 */
type NodeOrPath = t.Node | SymbolicPathLike;

/** 接受 NodePath 或裸 AST 节点。 */
export function splitNode(node?: NodeOrPath | null) {
  if (!node) {
    return { path: null, ast: null };
  }

  const pathNode: unknown = Reflect.get(node, "node");
  const scope: unknown = Reflect.get(node, "scope");

  if (
    (pathNode === null || t.isNode(pathNode)) &&
    scope &&
    typeof scope === "object"
  ) {
    // SAFETY: the runtime node/scope probe identifies a NodePath-compatible object.
    return { path: node as SymbolicPathLike, ast: pathNode };
  }

  // SAFETY: a non-path object in this union is a Babel AST node.
  return { path: null, ast: node as t.Node };
}

/** 绑定身份：局部绑定 `name#bN`，自由变量 `global:name`。 */
export function bindingKeyOf(
  path: SymbolicPathLike | null | undefined,
  name: string,
  ctx: SymbolicContext
) {
  const binding = path?.scope.getBinding(name) ?? null;

  if (!binding) {
    return `global:${name}`;
  }

  let key = ctx.bindingKeys.get(binding);

  if (!key) {
    key = `b${ctx.bindingCount++}`;
    ctx.bindingKeys.set(binding, key);
  }

  return `${name}#${key}`;
}

/** 分配 SSA 版本符号。 */
export function freshSymbol(
  name: string,
  bindingKey: string,
  ctx: SymbolicContext
) {
  return {
    kind: "symbol",
    id: `s${ctx.symbolCount++}`,
    name,
    bindingKey,
  } satisfies SymbolicSymbol;
}

/** 同一绑定的稳定符号（自由变量 / 参数）。 */
export function stableSymbol(
  name: string,
  bindingKey: string,
  ctx: SymbolicContext
) {
  const existing = ctx.stableSymbols.get(bindingKey);

  if (existing) {
    return existing;
  }

  const symbol = freshSymbol(name, bindingKey, ctx);
  ctx.stableSymbols.set(bindingKey, symbol);

  return symbol;
}

/** 记录可观测事件（调用 / 写入 / 抛出）。 */
export function recordObservation(
  ctx: SymbolicContext,
  observation: SymbolicObservation
) {
  if (!ctx.includeObservations) {
    return;
  }

  ctx.observations.push(observation);
}

/** 读取单个子 NodePath；非 NodePath 返回 null。 */
export function symbolicPathValue(
  path: SymbolicPathLike | null,
  field: string
) {
  if (!path) {
    return null;
  }

  const getter: unknown = Reflect.get(path, "get");

  if (typeof getter !== "function") {
    return null;
  }

  // SAFETY: the function check above establishes NodePath#get.
  const getPath = getter as (
    this: SymbolicPathLike,
    field: string
  ) => SymbolicPathLike | SymbolicPathLike[] | null;
  const value = getPath.call(path, field);

  return Array.isArray(value) ? null : value;
}

/**
 * Coercing this symbolic value may run user code (ToPrimitive/valueOf/toString,
 * getters, proxies, or tainted prototypes). Only provably primitive results are safe.
 */
export function mayRunUserCodeOnCoercion(
  value: SymbolicValue | null | undefined
): boolean {
  if (!value) {
    return true;
  }

  if (
    value.kind === "constant" ||
    value.kind === "symbol" ||
    value.kind === "unknown"
  ) {
    return false;
  }

  if (value.kind === "object") {
    return true;
  }

  if (value.kind !== "operator") {
    return true;
  }

  switch (value.operator) {
    case "conditional": {
      return (
        (value.args?.length ?? 0) !== 3 ||
        mayRunUserCodeOnCoercion(value.args[1]) ||
        mayRunUserCodeOnCoercion(value.args[2])
      );
    }

    case "&&":
    case "||":
    case "??": {
      return (value.args ?? []).some((arg) => mayRunUserCodeOnCoercion(arg));
    }

    case "+":
    case "-":
    case "*":
    case "/":
    case "%":
    case "**":
    case "<<":
    case ">>":
    case ">>>":
    case "&":
    case "|":
    case "^":
    case "<":
    case "<=":
    case ">":
    case ">=":
    case "==":
    case "!=":
    case "===":
    case "!==":
    case "!":
    case "~":
    case "void":
    case "typeof":
    case "template": {
      return false;
    }

    default: {
      return true;
    }
  }
}

/** Object literal summary known to contain only own data properties. */
export function isSafeSymbolicObject(
  value: SymbolicValue | null | undefined
): value is SymbolicObject & { properties: Record<string, SymbolicValue> } {
  return Boolean(
    value?.kind === "object" &&
    !value.unsafe &&
    value.properties &&
    (value.objectKind === "object" || value.objectKind === "array")
  );
}

/** 抽象 truthiness：`"true"` / `"false"` / `"unknown"`。 */
export function knownTruthiness(value: SymbolicValue | null | undefined) {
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
}

/** 判断符号值是否一定为 null / undefined。 */
export function definitelyNullish(value: SymbolicValue) {
  return (
    value.kind === "constant" &&
    (value.value === null || value.value === undefined)
  );
}

/** 判断符号值是否一定非 nullish。 */
export function definitelyNonNullish(value: SymbolicValue) {
  if (value.kind === "constant") {
    return value.value !== null && value.value !== undefined;
  }

  if (value.kind === "object") {
    return true;
  }

  if (value.kind !== "operator") {
    return false;
  }

  return !(
    value.operator === "&&" ||
    value.operator === "||" ||
    value.operator === "??" ||
    value.operator === "conditional" ||
    value.operator === "void"
  );
}

/** typeof 的已知结果（仅对可证明值返回）。 */
export function typeofOfSymbolic(value: SymbolicValue) {
  if (value.kind === "operator" && value.operator === "typeof") {
    return "string";
  }

  if (value.kind !== "object") {
    return null;
  }

  if (value.objectKind === "function" || value.objectKind === "class") {
    return "function";
  }

  if (
    value.objectKind === "object" ||
    value.objectKind === "array" ||
    value.objectKind === "regexp" ||
    value.objectKind === "arguments"
  ) {
    return "object";
  }

  return null;
}

function nameOfBindingKey(key: string) {
  if (key.startsWith("global:")) {
    return key.slice("global:".length);
  }

  const hash = key.indexOf("#");

  return hash === -1 ? key : key.slice(0, hash);
}

function isMutableObjectValue(value: SymbolicValue | undefined) {
  return Boolean(value?.kind === "object" && value.properties != null);
}

/** 调用边界之后刷新可能被闭包 / 未知代码改写的绑定。 */
export function invalidateCallState(
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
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
export function invalidateObjectRoot(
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

/** 刷新全部绑定的 SSA 符号（用于 catch / with / eval 等失败关闭边界）。 */
export function invalidateAllState(
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  const keys = [...state.keys()].sort();

  for (const key of keys) {
    state.set(key, freshSymbol(nameOfBindingKey(key), key, ctx));
  }
}

/** 隐式用户代码边界（getter / proxy / 迭代器 / 强制转换 / eval）：刷新状态并降级。 */
export function recordImplicitEffect(
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext,
  all = false
) {
  ctx.sawImplicitEffect = true;

  if (all) {
    invalidateAllState(state, ctx);

    return;
  }

  invalidateCallState(state, ctx);
}

/** 若强制转换可能执行用户代码则登记隐式效果并刷新状态。 */
export function noteCoercionEffect(
  value: SymbolicValue,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) {
  if (!mayRunUserCodeOnCoercion(value)) {
    return false;
  }

  recordImplicitEffect(state, ctx);

  return true;
}

type EvaluateSymbolicNode = (
  ast: t.Node | null | undefined,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) => SymbolicValue;

function classHasDecorators(node: t.ClassDeclaration | t.ClassExpression) {
  const decorators = Reflect.get(node, "decorators");

  if (Array.isArray(decorators) && decorators.length > 0) {
    return true;
  }

  return node.body.body.some((element) => {
    const elementDecorators = Reflect.get(element, "decorators");

    return Array.isArray(elementDecorators) && elementDecorators.length > 0;
  });
}

function classElementKey(element: t.ClassBody["body"][number]) {
  if (
    t.isClassMethod(element) ||
    t.isClassProperty(element) ||
    t.isClassAccessorProperty(element)
  ) {
    return element.computed ? element.key : null;
  }

  return null;
}

function classStaticInitializer(element: t.ClassBody["body"][number]) {
  if (
    t.isClassProperty(element) ||
    t.isClassPrivateProperty(element) ||
    t.isClassAccessorProperty(element)
  ) {
    return element.static ? (element.value ?? null) : null;
  }

  return null;
}

function evaluateStaticStatement(
  node: t.Node | null | undefined,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext,
  evaluate: EvaluateSymbolicNode
) {
  if (!node) return;

  if (t.isBlockStatement(node)) {
    const body = symbolicPathValues(path, "body");

    node.body.forEach((statement, index) => {
      evaluateStaticStatement(
        statement,
        body[index] ?? null,
        state,
        ctx,
        evaluate
      );
    });

    return;
  }

  if (t.isExpressionStatement(node)) {
    evaluate(
      node.expression,
      symbolicPathValue(path, "expression"),
      state,
      ctx
    );

    return;
  }

  if (t.isVariableDeclaration(node)) {
    const declarations = symbolicPathValues(path, "declarations");

    node.declarations.forEach((declarator, index) => {
      if (declarator.init) {
        evaluate(
          declarator.init,
          symbolicPathValue(declarations[index] ?? null, "init"),
          state,
          ctx
        );
      }
    });

    return;
  }

  if (t.isClassDeclaration(node)) {
    evaluateClassEffects(node, path, state, ctx, evaluate);

    return;
  }

  if (
    t.isFunctionDeclaration(node) ||
    t.isEmptyStatement(node) ||
    t.isDebuggerStatement(node)
  ) {
    return;
  }

  if (t.isIfStatement(node)) {
    const value = evaluate(
      node.test,
      symbolicPathValue(path, "test"),
      state,
      ctx
    );
    const truth = knownTruthiness(value);

    if (truth === "unknown") {
      recordImplicitEffect(state, ctx, true);

      return;
    }

    const branch = truth === "true" ? node.consequent : node.alternate;

    if (branch) {
      evaluateStaticStatement(
        branch,
        symbolicPathValue(path, truth === "true" ? "consequent" : "alternate"),
        state,
        ctx,
        evaluate
      );
    }

    return;
  }

  recordImplicitEffect(state, ctx, true);
}

/** 类定义求值副作用：heritage、计算键、静态字段与 static block。 */
export function evaluateClassEffects(
  ast: t.ClassDeclaration | t.ClassExpression,
  path: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext,
  evaluate: EvaluateSymbolicNode
) {
  if (classHasDecorators(ast)) {
    recordImplicitEffect(state, ctx, true);

    return;
  }

  if (ast.superClass) {
    const value = evaluate(
      ast.superClass,
      symbolicPathValue(path, "superClass"),
      state,
      ctx
    );

    if (!definitelyNullish(value)) {
      recordImplicitEffect(state, ctx);
    }
  }

  const bodyPath = symbolicPathValue(path, "body");
  const elementPaths = symbolicPathValues(bodyPath, "body");

  ast.body.body.forEach((element, index) => {
    const elementPath = elementPaths[index] ?? null;
    const key = classElementKey(element);

    if (key) {
      const keyValue = evaluate(
        key,
        symbolicPathValue(elementPath, "key"),
        state,
        ctx
      );
      noteCoercionEffect(keyValue, state, ctx);
    }
  });

  ast.body.body.forEach((element, index) => {
    const elementPath = elementPaths[index] ?? null;

    if (t.isStaticBlock(element)) {
      const statementPaths = symbolicPathValues(elementPath, "body");

      element.body.forEach((statement, statementIndex) => {
        evaluateStaticStatement(
          statement,
          statementPaths[statementIndex] ?? null,
          state,
          ctx,
          evaluate
        );
      });

      return;
    }

    const initializer = classStaticInitializer(element);

    if (initializer) {
      evaluate(
        initializer,
        symbolicPathValue(elementPath, "value"),
        state,
        ctx
      );
    }
  });
}

/** 运行时观察注入的 seed。 */
export interface SymbolicSeed {
  readonly args?: readonly DynamicValue[];
  readonly globals?: Readonly<{ [key: string]: DynamicValue }>;
}

type SeedContext = SymbolicContext & {
  readonly seed?: SymbolicSeed | null;
};

type SeedEvaluator = (
  node: t.Node | SymbolicPathLike,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext
) => SymbolicValue;

function seedConstantOf(value: DynamicValue | undefined) {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return { ok: true, value } satisfies {
      readonly ok: true;
      readonly value: PrimitiveConstant;
    };
  }

  return { ok: false } satisfies { readonly ok: false };
}

function seedPattern(
  patternPath: SymbolicPathLike | null,
  state: Map<string, SymbolicValue>,
  ctx: SymbolicContext,
  value: SymbolicValue | null,
  evaluate: SeedEvaluator
) {
  if (!patternPath?.node) {
    return;
  }

  const pattern = patternPath.node;

  if (t.isIdentifier(pattern)) {
    const key = bindingKeyOf(patternPath, pattern.name, ctx);
    state.set(key, value ?? stableSymbol(pattern.name, key, ctx));

    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    let next = value;

    if (
      next == null ||
      (next.kind === "constant" && next.value === undefined)
    ) {
      const right = symbolicPathValue(patternPath, "right");

      if (right?.node) {
        next = evaluate(right, state, ctx);
      }
    }

    seedPattern(
      symbolicPathValue(patternPath, "left"),
      state,
      ctx,
      next,
      evaluate
    );

    return;
  }

  if (t.isRestElement(pattern)) {
    seedPattern(
      symbolicPathValue(patternPath, "argument"),
      state,
      ctx,
      null,
      evaluate
    );

    return;
  }

  if (t.isArrayPattern(pattern)) {
    const properties = isSafeSymbolicObject(value) ? value.properties : null;
    symbolicPathValues(patternPath, "elements").forEach((element, index) => {
      seedPattern(
        element,
        state,
        ctx,
        properties?.[String(index)] ?? null,
        evaluate
      );
    });

    return;
  }

  if (t.isObjectPattern(pattern)) {
    const properties = isSafeSymbolicObject(value) ? value.properties : null;
    for (const propertyPath of symbolicPathValues(patternPath, "properties")) {
      const property = propertyPath.node;

      if (!property) {
        continue;
      }

      if (t.isRestElement(property)) {
        seedPattern(
          symbolicPathValue(propertyPath, "argument"),
          state,
          ctx,
          null,
          evaluate
        );
      } else if (t.isObjectProperty(property)) {
        const name = staticSeedKey(property);
        seedPattern(
          symbolicPathValue(propertyPath, "value"),
          state,
          ctx,
          name != null && properties && Object.hasOwn(properties, name)
            ? (properties[name] ?? null)
            : null,
          evaluate
        );
      }
    }
  }
}

function staticSeedKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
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

function seedGlobals(
  cfg: FunctionCFG,
  state: Map<string, SymbolicValue>,
  ctx: SeedContext
) {
  const globals = ctx.seed?.globals;

  if (!globals) {
    return;
  }

  for (const name of Object.keys(globals).sort()) {
    if (name === "undefined" || name === "NaN" || name === "Infinity") {
      continue;
    }

    const binding = cfg.path?.scope.getBinding(name) ?? null;
    const isGlobal = binding
      ? cfg.kind === "program" || binding.scope.path?.isProgram?.() === true
      : true;

    if (!isGlobal) {
      continue;
    }

    const key = binding
      ? bindingKeyOf(binding.path ?? cfg.path, name, ctx)
      : `global:${name}`;
    const seed = seedConstantOf(globals[name]);

    if (seed.ok && !state.has(key)) {
      state.set(key, constantValue(seed.value));
    }
  }
}

/** 以运行时具体输入初始化符号状态；缺失形参按 JS 语义绑定 undefined。 */
export function seedSymbolicState(
  cfg: FunctionCFG,
  ctx: SeedContext,
  evaluate: SeedEvaluator
) {
  const state = new Map<string, SymbolicValue>();
  const path: SymbolicPathLike | null = cfg.path;

  if (cfg.kind !== "function" || !path) {
    seedGlobals(cfg, state, ctx);

    return state;
  }

  const parameters = symbolicPathValues(path, "params");
  const args = ctx.seed?.args ?? [];

  if (ctx.seed != null) {
    parameters.forEach((parameter, index) => {
      if (index < args.length) {
        const seed = seedConstantOf(args[index]);

        if (seed.ok) {
          seedPattern(
            parameter,
            state,
            ctx,
            constantValue(seed.value),
            evaluate
          );

          return;
        }

        seedPattern(parameter, state, ctx, null, evaluate);

        return;
      }

      seedPattern(parameter, state, ctx, constantValue(undefined), evaluate);
    });
  }
  seedGlobals(cfg, state, ctx);

  return state;
}

/** 读取多个子 NodePath；非 NodePath 或非数组返回空列表。 */
export function symbolicPathValues(
  path: SymbolicPathLike | null,
  field: string
) {
  if (!path) {
    return [];
  }

  const getter: unknown = Reflect.get(path, "get");

  if (typeof getter !== "function") {
    return [];
  }

  // SAFETY: the function check above establishes NodePath#get.
  const getPath = getter as (
    this: SymbolicPathLike,
    field: string
  ) => SymbolicPathLike | SymbolicPathLike[];
  const value = getPath.call(path, field);

  return Array.isArray(value) ? [...value] : [];
}
