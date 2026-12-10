import * as t from "@babel/types";
import { init, killThreads } from "z3-solver";

import { stableStringify } from "../vv/harness/stable.js";
import {
  normalizeExpression,
  numberNode,
  parseCoreExpression,
  proveExpressionEquivalence,
  toSource,
} from "./expression-core.js";
import { childEntries } from "./generator.js";

/**
 * 证明携带的重写（proof-carrying rewrite）。
 *
 * 每条规则只产生**候选**；候选必须通过 Z3 的翻译验证（对整数语义、给定
 * 变量界证明 `before = after`）才会被接受。证书保存 before/after 的源码与
 * 规范化树；校验器独立重解析、重证明，不信任重写器的内部树。
 */
export const CERTIFICATE_SCHEMA_VERSION = 1;

const COMPARISON_OPERATORS = new Set([
  "===",
  "!==",
  "==",
  "!=",
  "<",
  ">",
  "<=",
  ">=",
]);

/** 规则按确定性顺序排列；每一步只应用第一个可证明的候选。 */
export const RULES = Object.freeze([
  {
    id: "fold-numeric-binary",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      ["+", "-", "*"].includes(node.operator) &&
      node.left.type === "NumericLiteral" &&
      node.right.type === "NumericLiteral",
    rewrite: (node) => {
      const left = node.left.value;
      const right = node.right.value;
      const value =
        node.operator === "+"
          ? left + right
          : node.operator === "-"
            ? left - right
            : left * right;

      return numberNode(value);
    },
  },
  {
    id: "fold-numeric-comparison",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      COMPARISON_OPERATORS.has(node.operator) &&
      node.left.type === "NumericLiteral" &&
      node.right.type === "NumericLiteral",
    rewrite: (node) => t.booleanLiteral(compareNumbers(node)),
  },
  {
    id: "fold-logical-literal",
    matches: (node) =>
      node.type === "LogicalExpression" &&
      (node.operator === "&&" || node.operator === "||") &&
      isLiteral(node.left),
    rewrite: (node) => {
      const truthy = Boolean(node.left.value);

      if (node.operator === "&&") {
        return truthy ? node.right : node.left;
      }

      return truthy ? node.left : node.right;
    },
  },
  {
    id: "add-zero",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "+" &&
      (isZero(node.right) || isZero(node.left)),
    rewrite: (node) => (isZero(node.right) ? node.left : node.right),
  },
  {
    id: "sub-zero",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "-" &&
      isZero(node.right),
    rewrite: (node) => node.left,
  },
  {
    id: "mul-one",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "*" &&
      (isOne(node.right) || isOne(node.left)),
    rewrite: (node) => (isOne(node.right) ? node.left : node.right),
  },
  {
    id: "double-negative",
    matches: (node) =>
      node.type === "UnaryExpression" &&
      node.operator === "-" &&
      node.argument.type === "UnaryExpression" &&
      node.argument.operator === "-",
    rewrite: (node) => node.argument.argument,
  },
  {
    id: "sub-negative",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "-" &&
      node.right.type === "UnaryExpression" &&
      node.right.operator === "-",
    rewrite: (node) => t.binaryExpression("+", node.left, node.right.argument),
  },
  {
    id: "dead-conditional",
    matches: (node) =>
      node.type === "ConditionalExpression" && isLiteral(node.test),
    rewrite: (node) => (node.test.value ? node.consequent : node.alternate),
  },
  {
    id: "same-branches",
    matches: (node) =>
      node.type === "ConditionalExpression" &&
      sameExpression(node.consequent, node.alternate),
    rewrite: (node) => node.consequent,
  },
  {
    id: "sequence-literal-prefix",
    matches: (node) =>
      node.type === "SequenceExpression" &&
      node.expressions.length >= 2 &&
      node.expressions
        .slice(0, -1)
        .every((expression) => isLiteral(expression)),
    rewrite: (node) => node.expressions.at(-1),
  },
  {
    id: "normalize-add-associativity",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "+" &&
      node.right.type === "BinaryExpression" &&
      node.right.operator === "+",
    rewrite: (node) =>
      t.binaryExpression(
        "+",
        t.binaryExpression("+", node.left, node.right.left),
        node.right.right
      ),
  },
]);

function compareNumbers(node) {
  const left = node.left.value;
  const right = node.right.value;

  switch (node.operator) {
    case "===":
    case "==": {
      return left === right;
    }

    case "!==":
    case "!=": {
      return left !== right;
    }

    case "<": {
      return left < right;
    }

    case ">": {
      return left > right;
    }

    case "<=": {
      return left <= right;
    }

    case ">=": {
      return left >= right;
    }

    default: {
      return false;
    }
  }
}

function isLiteral(node) {
  return node?.type === "NumericLiteral" || node?.type === "BooleanLiteral";
}

function isZero(node) {
  return node?.type === "NumericLiteral" && node.value === 0;
}

function isOne(node) {
  return node?.type === "NumericLiteral" && node.value === 1;
}

function sameExpression(left, right) {
  return (
    stableStringify(normalizeExpression(left)) ===
    stableStringify(normalizeExpression(right))
  );
}

/** 创建 Z3 证明上下文；调用方负责 `disposeProofContext()`。 */
export async function createProofContext(name = "cj-reconstruction") {
  const api = await init();
  const context = new api.Context(name);

  return {
    api,
    context,
    async dispose() {
      await killThreads(api.em).catch(() => {});
    },
  };
}

export async function disposeProofContext(proofContext) {
  await proofContext?.dispose?.();
}

/**
 * 对一个候选重写做整表达式的翻译验证。
 *
 * 证书证明的是**整个表达式** before = after，而不只是局部规则；因此
 * 规则实现出错也会被 Z3 拒绝，而不是被“规则名字”掩盖。
 */
export async function proveRewrite(rule, beforeAst, afterAst, options = {}) {
  const bound = options.bound ?? 1_048_576;
  const proof = await proveExpressionEquivalence(
    options.context,
    beforeAst,
    afterAst,
    { bound }
  );

  if (proof.status !== "proved") {
    return {
      ok: false,
      reason: proof.status,
      proof,
    };
  }

  return {
    ok: true,
    reason: null,
    proof,
    certificate: {
      schemaVersion: CERTIFICATE_SCHEMA_VERSION,
      rule: rule.id,
      before: {
        source: toSource(beforeAst),
        normalized: normalizeExpression(beforeAst),
      },
      after: {
        source: toSource(afterAst),
        normalized: normalizeExpression(afterAst),
      },
      assumptions: {
        semantics: "integer-arithmetic",
        bound,
        environment: "predefined-primitive-identifiers",
        purity: "no-calls-no-members-no-writes",
      },
      evidence: {
        solver: "z3",
        result: "unsat",
        sort: proof.sort,
        variables: proof.variables,
      },
    },
  };
}

/** 独立校验证书：重解析、重规范化、重证明。 */
export async function checkCertificate(certificate, options = {}) {
  if (
    !certificate ||
    certificate.schemaVersion !== CERTIFICATE_SCHEMA_VERSION
  ) {
    return { ok: false, reason: "schema-version" };
  }

  let before;
  let after;

  try {
    before = parseCoreExpression(certificate.before?.source);
    after = parseCoreExpression(certificate.after?.source);
  } catch (error) {
    return { ok: false, reason: error?.message ?? "parse-error" };
  }

  if (
    stableStringify(normalizeExpression(before)) !==
    stableStringify(certificate.before.normalized)
  ) {
    return { ok: false, reason: "before-normalized-mismatch" };
  }

  if (
    stableStringify(normalizeExpression(after)) !==
    stableStringify(certificate.after.normalized)
  ) {
    return { ok: false, reason: "after-normalized-mismatch" };
  }

  const proof = await proveExpressionEquivalence(
    options.context,
    before,
    after,
    { bound: certificate.assumptions?.bound ?? options.bound ?? 1_048_576 }
  );

  if (proof.status !== "proved") {
    return { ok: false, reason: "proof-failed", proof };
  }

  return { ok: true, reason: null, proof };
}

/**
 * 在证明门禁下把表达式重建到固定点。
 *
 * 每一步都重新证明整个表达式；没有证书的变化不会发生。返回的
 * `certificates` 可被 `checkCertificate()` 独立复核。
 */
export async function reconstructExpression(code, options = {}) {
  const context = options.context;

  if (!context) {
    throw new Error("reconstructExpression() requires a z3 context");
  }

  const bound = options.bound ?? 1_048_576;
  const maxRounds = options.maxRounds ?? 64;
  let current = parseCoreExpression(code);
  const certificates = [];
  const rejections = [];
  const seen = new Set([stableStringify(normalizeExpression(current))]);
  let rounds = 0;
  let changed = true;

  while (changed && rounds < maxRounds) {
    changed = false;
    rounds += 1;

    for (const rule of RULES) {
      const candidate = applyRuleOnce(current, rule);

      if (!candidate) {
        continue;
      }

      const key = stableStringify(normalizeExpression(candidate));

      if (seen.has(key)) {
        rejections.push({ rule: rule.id, reason: "cycle" });
        continue;
      }

      const result = await proveRewrite(rule, current, candidate, {
        context,
        bound,
      });

      if (!result.ok) {
        rejections.push({ rule: rule.id, reason: result.reason });
        continue;
      }

      current = candidate;
      seen.add(key);
      certificates.push(result.certificate);
      changed = true;
      break;
    }
  }

  return {
    code: toSource(current),
    expression: current,
    certificates,
    rejections,
    rounds,
    converged: !changed,
  };
}

function applyRuleOnce(ast, rule) {
  const clone = t.cloneNode(ast, true);
  const replaced = replaceFirst(clone, rule);

  return replaced ? replaced.node : null;
}

function replaceFirst(node, rule) {
  if (rule.matches(node)) {
    return { node: rule.rewrite(node) };
  }

  for (const entry of childEntries(node)) {
    const result = replaceFirst(entry.node, rule);

    if (result) {
      setChild(node, entry, result.node);

      return { node };
    }
  }

  return null;
}

function setChild(parent, entry, replacement) {
  if (entry.index != null && Array.isArray(parent[entry.key])) {
    parent[entry.key][entry.index] = replacement;

    return;
  }

  parent[entry.key] = replacement;
}
