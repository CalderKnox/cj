import { parse } from "@babel/parser";
import traverse from "@babel/traverse";

import { stableStringify } from "../vv/harness/stable.js";
import { collectObfuscationMarkers } from "../vv/scoreboard.js";
import { normalizeExpression, parseCoreExpression } from "./expression-core.js";

/**
 * 重建忠实度指标。
 *
 * 三个互补维度：
 * 1. `ast`：规范化 AST 的精确恢复与有序树编辑距离；
 * 2. `tokens`：词法序列的 Levenshtein 距离（对纯格式差异不敏感）；
 * 3. `controlFlow`：控制流节点计数距离（CFF 的粗粒度代理）。
 *
 * 另附 `residue`：与 scoreboard 相同的语义标记计数，但这里把它当作
 * “残余混淆”的**辅助**指标，而不是主指标。
 */
export function measureReconstruction(
  original: string,
  reconstructed: string,
  options: { kind?: "expression" | "program" } = {}
) {
  const kind = options.kind ?? "expression";

  if (kind !== "expression" && kind !== "program") {
    throw new TypeError(
      'measureReconstruction() kind must be "expression" or "program"'
    );
  }

  try {
    const before = normalizeSource(original, kind);
    const after = normalizeSource(reconstructed, kind);
    const astDistance = treeDistance(before.tree, after.tree);
    const astSize = Math.max(treeSize(before.tree), treeSize(after.tree));

    const tokenBefore = tokenize(original);
    const tokenAfter = tokenize(reconstructed);
    const tokenDistance = levenshtein(tokenBefore, tokenAfter);
    const tokenSize = Math.max(tokenBefore.length, tokenAfter.length);

    const flowBefore = countControlFlow(original);
    const flowAfter = countControlFlow(reconstructed);

    return {
      kind,
      ok: true as const,
      error: null,
      exact:
        stableStringify(before.tree) === stableStringify(after.tree) &&
        astSize > 0,
      ast: {
        distance: astDistance,
        size: astSize,
        recovery: ratio(astDistance, astSize),
        equal: astDistance === 0,
      },
      tokens: {
        distance: tokenDistance,
        size: tokenSize,
        recovery: ratio(tokenDistance, tokenSize),
        before: tokenBefore.length,
        after: tokenAfter.length,
      },
      controlFlow: {
        before: flowBefore,
        after: flowAfter,
        distance: flowDistance(flowBefore, flowAfter),
      },
      residue: {
        before: markerResidue(original),
        after: markerResidue(reconstructed),
      },
    };
  } catch (error) {
    return failClosedMetrics(kind, errorMessage(error));
  }
}

function emptyControlFlow() {
  return Object.fromEntries(CONTROL_FLOW_TYPES.map((type) => [type, 0]));
}

function failClosedMetrics(kind: "expression" | "program", error: string) {
  return {
    kind,
    ok: false as const,
    error,
    exact: false,
    ast: {
      distance: 1,
      size: 0,
      recovery: 0,
      equal: false,
    },
    tokens: {
      distance: 1,
      size: 0,
      recovery: 0,
      before: 0,
      after: 0,
    },
    controlFlow: {
      before: emptyControlFlow(),
      after: emptyControlFlow(),
      distance: 1,
    },
    residue: {
      before: null,
      after: null,
    },
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- formats caught errors
function errorMessage(error: unknown) {
  if (error instanceof Error && error.message.length > 0) {
    return `${error.name}: ${error.message}`;
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    const message = Reflect.get(error, "message");

    if (typeof message === "string" && message.length > 0) {
      const name = Reflect.get(error, "name");

      return typeof name === "string" && name.length > 0
        ? `${name}: ${message}`
        : message;
    }
  }

  return String(error);
}

/** 规范化源码 → 可比树。表达式与程序分别使用不同的规范化口径。 */
export function normalizeSource(
  code: string,
  kind: "expression" | "program" = "expression"
) {
  requireString(code, "normalizeSource()");

  if (kind !== "expression" && kind !== "program") {
    throw new TypeError(
      'normalizeSource() kind must be "expression" or "program"'
    );
  }

  if (kind === "expression") {
    const ast = parseCoreExpression(code);

    return { ast, tree: normalizeExpression(ast) };
  }

  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    attachComment: false,
  });

  return { ast, tree: normalizeProgram(ast.program) };
}

function requireString<T>(value: T, label: string) {
  if (typeof value !== "string") {
    throw new TypeError(`${label} code must be a string`);
  }
}

/** 规范化后的 JSON 形状。 */
interface NormalizedRecord {
  [key: string]: NormalizedValue;
}

/** 规范化树中的原始值。 */
type PrimitiveValue = string | number | boolean | null | undefined;

/** 规范化树中的任意值。 */
type NormalizedValue =
  | PrimitiveValue
  | bigint
  | NormalizedRecord
  | NormalizedValue[];

/** 通用 AST 规范化：剥离位置 / 原始文本 / 注释，只保留结构与规范值。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- normalizes arbitrary Babel AST value shapes
const normalizeProgram: (node: unknown) => NormalizedValue = (node) => {
  if (Array.isArray(node)) {
    return node.map((entry) => normalizeProgram(entry));
  }

  if (!node || typeof node !== "object") {
    // SAFETY: Babel AST leaves are JSON primitives; non-object values are
    // returned verbatim, matching the untyped implementation.
    return node as NormalizedValue;
  }

  const output: NormalizedRecord = {};

  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key)) {
      continue;
    }

    if (key === "type") {
      output.type = value;
      continue;
    }

    if (key === "sourceType") {
      output.sourceType = value;
      continue;
    }

    output[key] = normalizeProgram(value);
  }

  return output;
};

const SKIPPED_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "comments",
  "tokens",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "errors",
]);

/** 有序树编辑距离：类型 / 键 / 值不同即整棵子树替换。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- compares arbitrary normalized AST values
export function treeDistance(left: unknown, right: unknown): number {
  if (left === right) {
    return 0;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return 1 + treeSize(left) + treeSize(right);
    }

    return arrayDistance(left, right);
  }

  if (isPrimitive(left) || isPrimitive(right)) {
    return Object.is(left, right) ? 0 : 1;
  }

  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return 1 + treeSize(left) + treeSize(right);
  }

  if (Reflect.get(left, "type") !== Reflect.get(right, "type")) {
    return 1 + treeSize(left) + treeSize(right);
  }

  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  let distance = 0;

  for (const key of keys) {
    if (key === "type") {
      continue;
    }

    distance += treeDistance(Reflect.get(left, key), Reflect.get(right, key));
  }

  return distance;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- compares arbitrary normalized AST values
function arrayDistance(a: readonly unknown[], b: readonly unknown[]) {
  const shared = Math.min(a.length, b.length);
  let distance = 0;

  for (let index = 0; index < shared; index++) {
    distance += treeDistance(a[index], b[index]);
  }

  for (let index = shared; index < a.length; index++) {
    distance += Math.max(1, treeSize(a[index]));
  }

  for (let index = shared; index < b.length; index++) {
    distance += Math.max(1, treeSize(b[index]));
  }

  return distance;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- measures arbitrary normalized AST values
const treeSize: (node: unknown) => number = (node) => {
  if (node == null) {
    return 0;
  }

  if (Array.isArray(node)) {
    return node.reduce((total, entry) => total + treeSize(entry), 0);
  }

  if (isPrimitive(node)) {
    return 1;
  }

  if (typeof node !== "object") {
    return 1;
  }

  let size = 1;

  for (const [key, value] of Object.entries(node)) {
    if (key === "type") {
      continue;
    }

    size += treeSize(value);
  }

  return size;
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- classifies arbitrary normalized AST values
const isPrimitive: (value: unknown) => value is PrimitiveValue = (value) =>
  value == null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

/** 词法序列；数字与字符串使用规范值，避免格式差异。 */
export function tokenize(code: string) {
  requireString(code, "tokenize()");

  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    attachComment: false,
    tokens: true,
  });

  return (ast.tokens ?? []).map((token) => {
    const label = token.type.label;
    const raw = code.slice(token.start, token.end);

    switch (label) {
      case "num": {
        return `num:${canonicalNumberLiteral(raw, token.value)}`;
      }

      case "string": {
        const value = typeof token.value === "string" ? token.value : raw;

        return `string:${JSON.stringify(value)}`;
      }

      case "name": {
        const value = typeof token.value === "string" ? token.value : raw;

        return `name:${value}`;
      }

      case "regexp": {
        return `regexp:${formatRegexp(token.value, raw)}`;
      }

      case "bigint": {
        const value = typeof token.value === "string" ? token.value : raw;

        return `bigint:${value}`;
      }

      default: {
        return `${label}:${describeTokenValue(token.value, raw)}`;
      }
    }
  });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Babel token values are untyped parser payloads
function describeTokenValue(value: unknown, raw: string) {
  if (value === undefined || value === null) {
    return "";
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }

  if (isRecord(value) || Array.isArray(value)) {
    return stableStringify(value);
  }

  return raw;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Babel token payloads are untyped records
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Babel token values are untyped parser payloads
function formatRegexp(value: unknown, raw: string) {
  if (
    isRecord(value) &&
    typeof value.pattern === "string" &&
    typeof value.flags === "string"
  ) {
    return `/${value.pattern}/${value.flags}`;
  }

  return raw;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Babel token values are untyped parser payloads
function canonicalNumberLiteral(raw: string, value: unknown) {
  const exact = parseExactDecimal(raw);
  const numeric = typeof value === "number" ? value : Number(raw);

  if (Number.isFinite(numeric)) {
    const numericText = String(numeric);
    const rounded = parseExactDecimal(numericText);

    if (!exact || (rounded !== null && rounded.key === exact.key)) {
      return numericText;
    }

    return exact.text;
  }

  if (exact) {
    return exact.text;
  }

  return typeof value === "number" ? String(value) : raw;
}

function parseExactDecimal(raw: string) {
  const cleaned = raw.replaceAll("_", "");

  if (cleaned.length === 0) {
    return null;
  }

  if (/^0[xX][0-9a-fA-F]+$/.test(cleaned)) {
    return decimalFromBigInt(BigInt(cleaned));
  }

  if (/^0[bB][01]+$/.test(cleaned)) {
    return decimalFromBigInt(BigInt(cleaned));
  }

  if (/^0[oO][0-7]+$/.test(cleaned)) {
    return decimalFromBigInt(BigInt(cleaned));
  }

  if (/^0[0-7]+$/.test(cleaned) && cleaned.length > 1) {
    return decimalFromBigInt(BigInt(`0o${cleaned.slice(1)}`));
  }

  const decimal = /^(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(cleaned);

  if (decimal) {
    return decimalFromParts(
      decimal[1] ?? "0",
      decimal[2] ?? "",
      decimal[3] ?? "0"
    );
  }

  const leadingDot = /^\.(\d+)(?:[eE]([+-]?\d+))?$/.exec(cleaned);

  if (leadingDot) {
    return decimalFromParts("0", leadingDot[1] ?? "", leadingDot[2] ?? "0");
  }

  return null;
}

function decimalFromBigInt(value: bigint) {
  return normalizeExactDecimal(value, 0n);
}

function decimalFromParts(
  integerPart: string,
  fractionPart: string,
  exponentPart: string
) {
  const digits = BigInt(`${integerPart}${fractionPart}`);
  const exponent = BigInt(exponentPart) - BigInt(fractionPart.length);

  return normalizeExactDecimal(digits, exponent);
}

function normalizeExactDecimal(digits: bigint, exponent: bigint) {
  if (digits === 0n) {
    return { key: "0e0", text: "0" };
  }

  let text = digits.toString();
  let adjusted = exponent;

  while (text.endsWith("0")) {
    text = text.slice(0, -1);
    adjusted += 1n;
  }

  return {
    key: `${text}e${adjusted}`,
    text: formatExactDecimal(text, adjusted),
  };
}

function formatExactDecimal(digits: string, exponent: bigint) {
  if (exponent >= 0n) {
    if (exponent > 100n) {
      return `${digits}e${exponent}`;
    }

    return digits + "0".repeat(Number(exponent));
  }

  const fractional = -exponent;
  const length = BigInt(digits.length);

  if (fractional > 100n + length) {
    return `${digits}e${exponent}`;
  }

  if (fractional < length) {
    const point = digits.length - Number(fractional);

    return `${digits.slice(0, point)}.${digits.slice(point)}`;
  }

  return `0.${"0".repeat(Number(fractional) - digits.length)}${digits}`;
}

/** Levenshtein 距离（插入 / 删除 / 替换代价均为 1）。 */
export function levenshtein(
  left: string | readonly string[],
  right: string | readonly string[]
) {
  const a: readonly string[] = Array.isArray(left) ? left : [...left];
  const b: readonly string[] = Array.isArray(right) ? right : [...right];
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);

  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0] ?? 0;
    previous[0] = i;

    for (let j = 1; j <= b.length; j++) {
      const saved = previous[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;

      previous[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + 1,
        diagonal + cost
      );
      diagonal = saved;
    }
  }

  return previous[b.length] ?? 0;
}

const CONTROL_FLOW_TYPES = Object.freeze([
  "IfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "SwitchCase",
  "TryStatement",
  "CatchClause",
  "BreakStatement",
  "ContinueStatement",
  "ReturnStatement",
  "ThrowStatement",
  "LabeledStatement",
]);

/** 控制流节点计数（粗粒度 CFG 代理，用于衡量 CFF 还原程度）。 */
export function countControlFlow(code: string) {
  requireString(code, "countControlFlow()");

  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    attachComment: false,
  });
  const counts: Record<string, number> = Object.fromEntries(
    CONTROL_FLOW_TYPES.map((type) => [type, 0])
  );

  traverse(ast, {
    enter(path) {
      if (Object.hasOwn(counts, path.node.type)) {
        counts[path.node.type] = (counts[path.node.type] ?? 0) + 1;
      }
    },
  });

  return counts;
}

/** 控制流计数之间的距离（归一化到 0..1）。 */
export function flowDistance(
  left: Record<string, number>,
  right: Record<string, number>
) {
  let distance = 0;
  let total = 0;

  for (const type of CONTROL_FLOW_TYPES) {
    const a = left[type] ?? 0;
    const b = right[type] ?? 0;
    distance += Math.abs(a - b);
    total += Math.max(a, b);
  }

  return total === 0 ? 0 : distance / total;
}

function markerResidue(code: string) {
  return collectObfuscationMarkers(code).residue;
}

/** 恢复率：距离为 0 且规模非零时为 1；空规模失败关闭为 0。 */
export function ratio(distance: number, size: number) {
  if (
    !Number.isFinite(distance) ||
    !Number.isFinite(size) ||
    distance < 0 ||
    size <= 0
  ) {
    return 0;
  }

  return Math.min(1, Math.max(0, 1 - distance / size));
}
