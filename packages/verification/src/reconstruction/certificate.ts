import * as t from "@babel/types";
import type { BinaryExpression, Expression, PrivateName } from "@babel/types";
import { init, killThreads } from "z3-solver";
import type { Context } from "z3-solver";

import { stableStringify } from "../vv/harness/stable.js";
import {
  normalizeExpression,
  numberNode,
  parseCoreExpression,
  proveExpressionEquivalence,
  toSource,
} from "./expression-core.js";
import type { NormalizedExpression } from "./expression-core.js";
import { childEntries } from "./generator.js";

/**
 * 证明携带的重写（proof-carrying rewrite）。
 *
 * 每条规则只产生**候选**；候选必须通过 Z3 的翻译验证（对整数语义、给定
 * 变量界证明 `before = after`）才会被接受。证书保存 before/after 的源码与
 * 规范化树；校验器独立重解析、重证明，不信任重写器的内部树。
 */
export const CERTIFICATE_SCHEMA_VERSION = 1;

const ASSUMPTION_SEMANTICS = "integer-arithmetic";
const ASSUMPTION_ENVIRONMENT = "predefined-primitive-identifiers";
const ASSUMPTION_PURITY = "no-calls-no-members-no-writes";
const EVIDENCE_SOLVER = "z3";
const EVIDENCE_RESULT = "unsat";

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

/** 证书中的规范化树 / 源码对。 */
interface CertificateSide {
  source: string;
  normalized: NormalizedExpression;
}

/** 翻译验证证书。 */
export interface Certificate {
  schemaVersion: number;
  rule: string;
  before: CertificateSide;
  after: CertificateSide;
  assumptions: {
    semantics: string;
    bound: number;
    environment: string;
    purity: string;
  };
  evidence: {
    solver: string;
    result: string;
    sort: "int" | "bool" | null;
    variables: string[];
  };
}

/** 一条候选重写规则。 */
interface RewriteRule {
  id: string;
  matches: (node: Expression) => boolean;
  rewrite: (node: Expression) => Expression;
}

/** 规则按确定性顺序排列；每一步只应用第一个可证明的候选。 */
export const RULES: readonly RewriteRule[] = Object.freeze([
  {
    id: "fold-numeric-binary",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      ["+", "-", "*"].includes(node.operator) &&
      isSafeNumericLiteral(node.left) &&
      isSafeNumericLiteral(node.right) &&
      foldNumericBinary(node) !== null,
    rewrite: (node) => {
      if (node.type !== "BinaryExpression") {
        return node;
      }

      const value = foldNumericBinary(node);

      if (value === null) {
        throw new Error("numeric fold exceeds safe integer range");
      }

      return numberNode(value);
    },
  },
  {
    id: "fold-numeric-comparison",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      COMPARISON_OPERATORS.has(node.operator) &&
      isSafeNumericLiteral(node.left) &&
      isSafeNumericLiteral(node.right),
    rewrite: (node) =>
      t.booleanLiteral(
        node.type === "BinaryExpression" ? compareNumbers(node) : false
      ),
  },
  {
    id: "fold-logical-literal",
    matches: (node) =>
      node.type === "LogicalExpression" &&
      (node.operator === "&&" || node.operator === "||") &&
      isLiteral(node.left),
    rewrite: (node) => {
      if (node.type !== "LogicalExpression") {
        return node;
      }

      const truthy = Boolean(literalValue(node.left));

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
    rewrite: (node) =>
      node.type === "BinaryExpression"
        ? isZero(node.right)
          ? leftOperand(node)
          : node.right
        : node,
  },
  {
    id: "sub-zero",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "-" &&
      isZero(node.right),
    rewrite: (node) =>
      node.type === "BinaryExpression" ? leftOperand(node) : node,
  },
  {
    id: "mul-one",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "*" &&
      (isOne(node.right) || isOne(node.left)),
    rewrite: (node) =>
      node.type === "BinaryExpression"
        ? isOne(node.right)
          ? leftOperand(node)
          : node.right
        : node,
  },
  {
    id: "double-negative",
    matches: (node) =>
      node.type === "UnaryExpression" &&
      node.operator === "-" &&
      node.argument.type === "UnaryExpression" &&
      node.argument.operator === "-",
    rewrite: (node) =>
      node.type === "UnaryExpression" &&
      node.argument.type === "UnaryExpression"
        ? node.argument.argument
        : node,
  },
  {
    id: "sub-negative",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "-" &&
      node.right.type === "UnaryExpression" &&
      node.right.operator === "-",
    rewrite: (node) => {
      if (
        node.type !== "BinaryExpression" ||
        node.right.type !== "UnaryExpression"
      ) {
        return node;
      }

      return t.binaryExpression("+", leftOperand(node), node.right.argument);
    },
  },
  {
    id: "dead-conditional",
    matches: (node) =>
      node.type === "ConditionalExpression" && isLiteral(node.test),
    rewrite: (node) =>
      node.type === "ConditionalExpression"
        ? literalValue(node.test)
          ? node.consequent
          : node.alternate
        : node,
  },
  {
    id: "same-branches",
    matches: (node) =>
      node.type === "ConditionalExpression" &&
      sameExpression(node.consequent, node.alternate),
    rewrite: (node) =>
      node.type === "ConditionalExpression" ? node.consequent : node,
  },
  {
    id: "sequence-literal-prefix",
    matches: (node) =>
      node.type === "SequenceExpression" &&
      node.expressions.length >= 2 &&
      node.expressions
        .slice(0, -1)
        .every((expression) => isLiteral(expression)),
    rewrite: (node) => {
      if (node.type !== "SequenceExpression") {
        return node;
      }

      const last = node.expressions.at(-1);

      if (!last) {
        throw new Error("sequence expression has no expressions");
      }

      return last;
    },
  },
  {
    id: "normalize-add-associativity",
    matches: (node) =>
      node.type === "BinaryExpression" &&
      node.operator === "+" &&
      node.right.type === "BinaryExpression" &&
      node.right.operator === "+",
    rewrite: (node) => {
      if (
        node.type !== "BinaryExpression" ||
        node.right.type !== "BinaryExpression"
      ) {
        return node;
      }

      return t.binaryExpression(
        "+",
        t.binaryExpression("+", leftOperand(node), leftOperand(node.right)),
        node.right.right
      );
    },
  },
]);

function compareNumbers(node: BinaryExpression) {
  const left = numericLiteralValue(node.left);
  const right = numericLiteralValue(node.right);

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

function isSafeNumericLiteral(node: Expression | PrivateName) {
  return node.type === "NumericLiteral" && Number.isSafeInteger(node.value);
}

function foldNumericBinary(node: BinaryExpression) {
  const left = numericLiteralValue(node.left);
  const right = numericLiteralValue(node.right);

  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) {
    return null;
  }

  const value =
    node.operator === "+"
      ? left + right
      : node.operator === "-"
        ? left - right
        : node.operator === "*"
          ? left * right
          : null;

  return value !== null && Number.isSafeInteger(value) ? value : null;
}

function isLiteral(node: Expression | null | undefined) {
  return node?.type === "NumericLiteral" || node?.type === "BooleanLiteral";
}

function isZero(node: Expression | PrivateName) {
  return node.type === "NumericLiteral" && node.value === 0;
}

function isOne(node: Expression | PrivateName) {
  return node.type === "NumericLiteral" && node.value === 1;
}

function sameExpression(left: Expression, right: Expression) {
  return (
    stableStringify(normalizeExpression(left)) ===
    stableStringify(normalizeExpression(right))
  );
}

/**
 * 取二元表达式的左操作数。`in` 的左侧允许 `PrivateName`，但 CJ-Core 与所有
 * 规则都不接受 `in`；剩余分支的类型即可保证为 `Expression`。
 */
function leftOperand(node: BinaryExpression) {
  if (node.operator === "in") {
    throw new Error("unsupported `in` left operand");
  }

  return node.left;
}

function numericLiteralValue(node: Expression | PrivateName) {
  if (node.type === "NumericLiteral") {
    return node.value;
  }

  throw new Error("expected a numeric literal");
}

function literalValue(node: Expression) {
  if (node.type === "NumericLiteral" || node.type === "BooleanLiteral") {
    return node.value;
  }

  throw new Error("expected a literal");
}

/** 创建 Z3 证明上下文；调用方负责 `disposeProofContext()`。 */
export async function createProofContext(name = "cj-reconstruction") {
  const api = await init();
  // SAFETY: z3's `Name` type parameter only labels the context; the runtime
  // context is identical regardless of the name used to construct it.
  const context = new api.Context(name) as Context<"main">;

  return {
    api,
    context,
    async dispose() {
      await killThreads(api.em).catch(() => {});
    },
  };
}

/** 可释放的证明上下文句柄。 */
interface DisposableProofContext {
  dispose?: () => Promise<void>;
}

/** 释放证明上下文（若存在）。 */
export async function disposeProofContext(
  proofContext?: DisposableProofContext | null
) {
  await proofContext?.dispose?.();
}

/**
 * 对一个候选重写做整表达式的翻译验证。
 *
 * 证书证明的是**整个表达式** before = after，而不只是局部规则；因此
 * 规则实现出错也会被 Z3 拒绝，而不是被“规则名字”掩盖。
 */
export async function proveRewrite(
  rule: RewriteRule,
  beforeAst: Expression,
  afterAst: Expression,
  options: { context?: Context; bound?: number } = {}
) {
  const bound = options.bound ?? 1_048_576;
  const context = options.context;

  if (!context) {
    throw new Error("proveRewrite() requires a z3 context");
  }

  let proof: Awaited<ReturnType<typeof proveExpressionEquivalence>>;

  try {
    proof = await proveExpressionEquivalence(context, beforeAst, afterAst, {
      bound,
    });
  } catch (error) {
    const proofSubset =
      error instanceof Error &&
      (error.name === "ProofSubsetError" ||
        Reflect.get(error, "code") === "ProofSubsetError");

    if (proofSubset) {
      // Tested-only operators and values (strings, null, bitwise, division)
      // have no integer-encoding; reject the candidate instead of aborting
      // the whole reconstruction run.
      return {
        ok: false as const,
        reason: "proof-subset",
        proof: null,
      };
    }

    throw error;
  }

  if (proof.status !== "proved") {
    return {
      ok: false as const,
      reason: proof.status,
      proof,
    };
  }

  return {
    ok: true as const,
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
        semantics: ASSUMPTION_SEMANTICS,
        bound,
        environment: ASSUMPTION_ENVIRONMENT,
        purity: ASSUMPTION_PURITY,
      },
      evidence: {
        solver: EVIDENCE_SOLVER,
        result: EVIDENCE_RESULT,
        sort: proof.sort,
        variables: proof.variables,
      },
    } satisfies Certificate,
  };
}

const RULE_IDS = new Set(RULES.map((rule) => rule.id));

/** 独立校验证书：重解析、重规范化、重证明。 */
export async function checkCertificate(
  certificate: Certificate | null | undefined,
  options: { context?: Context; bound?: number } = {}
) {
  if (
    !certificate ||
    typeof certificate !== "object" ||
    certificate.schemaVersion !== CERTIFICATE_SCHEMA_VERSION
  ) {
    return { ok: false, reason: "schema-version" };
  }

  if (
    !isCertificateSide(certificate.before) ||
    !isCertificateSide(certificate.after)
  ) {
    return { ok: false, reason: "invalid-certificate" };
  }

  const assumptions = certificate.assumptions;

  if (
    !assumptions ||
    typeof assumptions !== "object" ||
    Array.isArray(assumptions) ||
    assumptions.semantics !== ASSUMPTION_SEMANTICS ||
    assumptions.environment !== ASSUMPTION_ENVIRONMENT ||
    assumptions.purity !== ASSUMPTION_PURITY
  ) {
    return { ok: false, reason: "invalid-assumptions" };
  }

  const certificateBound = assumptions.bound;

  if (!Number.isSafeInteger(certificateBound) || certificateBound <= 0) {
    return { ok: false, reason: "invalid-bound" };
  }

  if (
    options.bound !== undefined &&
    (!Number.isSafeInteger(options.bound) || options.bound <= 0)
  ) {
    return { ok: false, reason: "invalid-bound" };
  }

  if (options.bound !== undefined && certificateBound > options.bound) {
    return { ok: false, reason: "invalid-bound" };
  }

  let before: Expression;
  let after: Expression;
  let beforeKey: string;
  let afterKey: string;
  let claimedBeforeKey: string;
  let claimedAfterKey: string;

  try {
    before = parseCoreExpression(certificate.before.source);
    after = parseCoreExpression(certificate.after.source);
    beforeKey = stableStringify(normalizeExpression(before));
    afterKey = stableStringify(normalizeExpression(after));
    claimedBeforeKey = stableStringify(certificate.before.normalized);
    claimedAfterKey = stableStringify(certificate.after.normalized);
  } catch {
    return { ok: false, reason: "invalid-certificate" };
  }

  if (beforeKey !== claimedBeforeKey) {
    return { ok: false, reason: "before-normalized-mismatch" };
  }

  if (afterKey !== claimedAfterKey) {
    return { ok: false, reason: "after-normalized-mismatch" };
  }

  const context = options.context;

  if (!context) {
    throw new Error("checkCertificate() requires a z3 context");
  }

  const evidence = certificate.evidence;

  if (
    !evidence ||
    typeof evidence !== "object" ||
    Array.isArray(evidence) ||
    typeof evidence.solver !== "string" ||
    typeof evidence.result !== "string" ||
    (evidence.sort !== null &&
      evidence.sort !== "int" &&
      evidence.sort !== "bool") ||
    !isStringArray(evidence.variables)
  ) {
    return { ok: false, reason: "invalid-evidence" };
  }

  let proof: Awaited<ReturnType<typeof proveExpressionEquivalence>>;

  try {
    proof = await proveExpressionEquivalence(context, before, after, {
      bound: certificateBound,
    });
  } catch {
    return { ok: false, reason: "invalid-certificate" };
  }

  if (proof.status !== "proved") {
    return { ok: false, reason: "proof-failed", proof };
  }

  if (typeof certificate.rule !== "string" || !RULE_IDS.has(certificate.rule)) {
    return { ok: false, reason: "invalid-rule" };
  }

  if (
    evidence.solver !== EVIDENCE_SOLVER ||
    evidence.result !== EVIDENCE_RESULT ||
    evidence.sort !== proof.sort ||
    !sameVariables(evidence.variables, proof.variables)
  ) {
    return { ok: false, reason: "invalid-evidence" };
  }

  return { ok: true, reason: null, proof };
}

function isCertificateSide(value: CertificateSide | null | undefined) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.source === "string" &&
    isNormalizedExpression(value.normalized)
  );
}

const isNormalizedExpression: (
  value: NormalizedExpression | null | undefined
) => boolean = (value) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  switch (value.type) {
    case "number":
    case "string": {
      return typeof value.value === "string";
    }

    case "boolean": {
      return typeof value.value === "boolean";
    }

    case "null": {
      return true;
    }

    case "identifier": {
      return typeof value.name === "string";
    }

    case "unary": {
      return (
        typeof value.operator === "string" &&
        isNormalizedExpression(value.argument)
      );
    }

    case "binary": {
      return (
        typeof value.operator === "string" &&
        isNormalizedExpression(value.left) &&
        isNormalizedExpression(value.right)
      );
    }

    case "conditional": {
      return (
        isNormalizedExpression(value.test) &&
        isNormalizedExpression(value.consequent) &&
        isNormalizedExpression(value.alternate)
      );
    }

    case "sequence": {
      return (
        Array.isArray(value.expressions) &&
        value.expressions.length > 0 &&
        value.expressions.every((entry) => isNormalizedExpression(entry))
      );
    }

    default: {
      return false;
    }
  }
};

function isStringArray(value: readonly string[] | null | undefined) {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function sameVariables(
  value: readonly string[] | null | undefined,
  expected: readonly string[]
) {
  if (!isStringArray(value)) {
    return false;
  }

  return (
    value.length === expected.length &&
    value.every((entry, index) => entry === expected[index])
  );
}

/**
 * 在证明门禁下把表达式重建到固定点。
 *
 * 每一步都重新证明整个表达式；没有证书的变化不会发生。返回的
 * `certificates` 可被 `checkCertificate()` 独立复核。
 */
export async function reconstructExpression(
  code: string,
  options: { context?: Context; bound?: number; maxRounds?: number } = {}
) {
  const context = options.context;

  if (!context) {
    throw new Error("reconstructExpression() requires a z3 context");
  }

  const bound = options.bound ?? 1_048_576;
  const maxRounds = options.maxRounds ?? 64;

  if (!Number.isSafeInteger(bound) || bound <= 0) {
    throw new Error(
      "reconstructExpression() bound must be a positive integer and safe integer"
    );
  }

  if (!Number.isSafeInteger(maxRounds) || maxRounds < 0) {
    throw new Error(
      "reconstructExpression() maxRounds must be a non-negative integer and safe integer"
    );
  }

  let current: Expression = parseCoreExpression(code);
  const certificates: Certificate[] = [];
  const rejections: { rule: string; reason: string | null }[] = [];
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

function applyRuleOnce(ast: Expression, rule: RewriteRule) {
  const clone = t.cloneNode(ast, true);
  const replaced = replaceFirst(clone, rule);

  return replaced ? replaced.node : null;
}

function replaceFirst(node: Expression, rule: RewriteRule) {
  if (rule.matches(node)) {
    const rewritten = rule.rewrite(node);

    return rewritten ? { node: rewritten } : null;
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

function setChild(
  parent: Expression,
  entry: ReturnType<typeof childEntries>[number],
  replacement: Expression
) {
  const slot = Reflect.get(parent, entry.key);

  if (entry.index != null && Array.isArray(slot)) {
    Reflect.set(slot, entry.index, replacement);
  } else {
    Reflect.set(parent, entry.key, replacement);
  }
}
