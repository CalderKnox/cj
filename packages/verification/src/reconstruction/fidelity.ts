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
}

/** 规范化源码 → 可比树。表达式与程序分别使用不同的规范化口径。 */
export function normalizeSource(
  code: string,
  kind: "expression" | "program" = "expression"
) {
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
const treeDistance: (left: unknown, right: unknown) => number = (
  left,
  right
) => {
  if (left === right) {
    return 0;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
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
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- compares arbitrary normalized AST values
function arrayDistance(left: unknown, right: unknown) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  const shared = Math.min(a.length, b.length);
  let distance = 0;

  for (let index = 0; index < shared; index++) {
    distance += treeDistance(a[index], b[index]);
  }

  for (let index = shared; index < a.length; index++) {
    distance += treeSize(a[index]);
  }

  for (let index = shared; index < b.length; index++) {
    distance += treeSize(b[index]);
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
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    attachComment: false,
    tokens: true,
  });

  return (ast.tokens ?? []).map((token) => {
    if (token.type.label === "num") {
      return `num:${Number(token.value)}`;
    }

    if (token.type.label === "string") {
      return `string:${JSON.stringify(token.value)}`;
    }

    if (token.type.label === "name") {
      return `name:${token.value}`;
    }

    return `${token.type.label}:${token.value ?? ""}`;
  });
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
  try {
    return collectObfuscationMarkers(code).residue;
  } catch {
    return null;
  }
}

function ratio(distance: number, size: number) {
  return size === 0 ? 1 : Math.max(0, 1 - distance / size);
}
