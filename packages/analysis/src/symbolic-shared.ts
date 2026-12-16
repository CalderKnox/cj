import type { Binding } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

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
}

/** 不透明对象摘要。 */
export interface SymbolicObject {
  readonly kind: "object";
  readonly objectKind: string;
  readonly properties?: Record<string, SymbolicValue>;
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
    return `s:${value.id}`;
  }

  if (value.kind === "operator") {
    return `o:${value.operator}(${(value.args ?? []).map(termKey).join(",")})`;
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

      return `o:${value.operator}(${args})`;
    }

    case "object": {
      const properties = value.properties ?? {};
      const entries = Object.keys(properties)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${symbolicFingerprint(properties[key])}`
        );

      return `obj:${value.objectKind}{${entries.join(",")}}`;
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
