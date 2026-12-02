/**
 * 符号执行内部共享原语：符号值、绑定 key、上下文与稳定序列化。
 *
 * 这些原语只被 `symbolic*.js` 使用，不构成公共 API；拆分出来是为了让
 * `symbolic.js` 保持在文件大小预算内。
 *
 * @typedef {(
 *   | { kind: "constant", value: unknown }
 *   | { kind: "symbol", id: string, name: string, bindingKey: string }
 *   | { kind: "operator", operator: string, args: SymbolicValue[] }
 *   | { kind: "object", objectKind: string, properties?: Record<string, SymbolicValue> }
 *   | { kind: "unknown", reason: string }
 * )} SymbolicValue
 */

/** @param {unknown} value */
export function constantValue(value) {
  return { kind: "constant", value };
}

/** @param {string} reason */
export function unknownValue(reason) {
  return { kind: "unknown", reason };
}

/** @param {SymbolicValue} value */
export function constantOf(value) {
  if (value?.kind === "constant") {
    return { ok: true, value: value.value };
  }

  return { ok: false, value: undefined };
}

/** @param {SymbolicValue} value */
export function isStringConstant(value) {
  const constant = constantOf(value);

  return constant.ok && typeof constant.value === "string";
}

/** @param {SymbolicValue} value */
export function isTypeofOperator(value) {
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
export function isConstraintTerm(value) {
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
export function termKey(value) {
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
}

/** @param {SymbolicValue} left @param {SymbolicValue} right */
export function isSameTerm(left, right) {
  if (!isConstraintTerm(left) || !isConstraintTerm(right)) {
    return false;
  }

  return termKey(left) === termKey(right);
}

/** @param {unknown} value */
export function stableScalar(value) {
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

/** @param {SymbolicValue} value */
export function describeSymbolic(value) {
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
}

/**
 * 惰性初始化共享上下文（允许外部传入普通对象）。
 * @param {object | null | undefined} context
 */
export function ensureContext(context) {
  const ctx = context ?? {};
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

  return ctx;
}

/** 接受 NodePath 或裸 AST 节点。 */
export function splitNode(node) {
  if (
    node &&
    typeof node === "object" &&
    typeof node.get === "function" &&
    node.node
  ) {
    return { path: node, ast: node.node };
  }

  return { path: null, ast: node ?? null };
}

/** 绑定身份：局部绑定 `name#bN`，自由变量 `global:name`。 */
export function bindingKeyOf(path, name, ctx) {
  const binding = path?.scope?.getBinding?.(name) ?? null;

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
export function freshSymbol(name, bindingKey, ctx) {
  return { kind: "symbol", id: `s${ctx.symbolCount++}`, name, bindingKey };
}

/** 同一绑定的稳定符号（自由变量 / 参数）。 */
export function stableSymbol(name, bindingKey, ctx) {
  const existing = ctx.stableSymbols.get(bindingKey);

  if (existing) {
    return existing;
  }

  const symbol = freshSymbol(name, bindingKey, ctx);
  ctx.stableSymbols.set(bindingKey, symbol);

  return symbol;
}

/** 记录可观测事件（调用 / 写入 / 抛出）。 */
export function recordObservation(ctx, observation) {
  if (!ctx.includeObservations) {
    return;
  }

  ctx.observations.push(observation);
}
