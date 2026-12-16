import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_ARROW,
  applySafely,
  candidateFromPath,
  fail,
  hasDuplicateParameterNames,
  recordVerdict,
  staticMemberName,
} from "./shared.js";
import type { Es6Context } from "./shared.js";

/**
 * (b) 函数表达式 → 箭头函数。
 *
 * 只接受 IIFE，或仅被直接调用的局部不可变绑定。任何 `this` / `arguments` /
 * `new.target` / `super` / `yield` 依赖、`new` 调用、`prototype` / `name` /
 * `length` 读取或身份逃逸都拒绝。
 */
export function runArrows(context: Es6Context) {
  const candidates: NodePath<t.FunctionExpression>[] = [];

  context.programPath.traverse({
    FunctionExpression(path) {
      candidates.push(path);
    },
  });

  for (const path of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);
    let result: ReturnType<typeof analyzeArrow>;

    try {
      result = analyzeArrow(path);
    } catch {
      result = fail(GUARD_ANALYSIS, CODE_ANALYSIS_THREW);
    }

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: KIND_ARROW,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    const replacement = t.arrowFunctionExpression(
      path.node.params,
      path.node.body,
      false
    );
    replacement.expression = false;

    if (
      !applySafely(() => {
        path.replaceWith(replacement);
      })
    ) {
      recordVerdict(context, candidate, {
        kind: KIND_ARROW,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: KIND_ARROW,
      verdict: "accept",
      check: "lexical-this-safe",
      code: result.code,
    });
  }
}

function analyzeArrow(path: NodePath<t.FunctionExpression>) {
  const node = path.node;

  if (node.generator) {
    return fail("supported-shape", "generator");
  }

  if (node.async) {
    return fail("supported-shape", "async");
  }

  if (node.id) {
    return fail("identity", "named-function");
  }

  if (hasDuplicateParameterNames(node.params)) {
    return fail("supported-shape", "duplicate-parameter");
  }

  const contextual = contextualParameterReason(path);

  if (contextual) {
    return fail("lexical-this", contextual);
  }

  const lexical = lexicalSensitivity(node);

  if (lexical) {
    return fail("lexical-this", lexical);
  }

  const parent = path.parentPath;

  // 立即调用：`(function () { ... })()` → `(() => { ... })()`。
  if (parent?.isCallExpression() && parent.node.callee === node) {
    return { ok: true as const, code: "iife" };
  }

  // 局部绑定：只允许它被直接调用。任何属性读取 / 传参 / return 都视为
  // 身份逃逸（可能观察 name / length / prototype，或被 new 调用）。
  if (
    parent?.isVariableDeclarator() &&
    parent.node.init === node &&
    t.isIdentifier(parent.node.id)
  ) {
    return analyzeArrowBinding(parent);
  }

  return fail("identity", "identity-escape");
}

function analyzeArrowBinding(declaratorPath: NodePath<t.VariableDeclarator>) {
  if (!t.isIdentifier(declaratorPath.node.id)) {
    return fail("identity", "identity-escape");
  }

  const name = declaratorPath.node.id.name;
  const binding = declaratorPath.scope.getBinding(name);

  if (!binding || binding.path?.node !== declaratorPath.node) {
    return fail("supported-shape", "missing-binding");
  }

  if (binding.scope.path.isProgram()) {
    return fail("hoisting", "program-scope");
  }

  if (!binding.constant) {
    return fail("identity", "mutable-binding");
  }

  for (const reference of binding.referencePaths) {
    if (!isAlive(reference)) {
      continue;
    }

    const referenceParent = reference.parentPath;

    if (!referenceParent?.node) {
      return fail("identity", "identity-escape");
    }

    if (
      referenceParent.isCallExpression() &&
      referenceParent.node.callee === reference.node
    ) {
      continue;
    }

    if (
      referenceParent.isNewExpression() &&
      referenceParent.node.callee === reference.node
    ) {
      return fail("constructibility", "new-call");
    }

    if (
      referenceParent.isMemberExpression() &&
      referenceParent.node.object === reference.node
    ) {
      const property = staticMemberName(referenceParent.node);

      if (property === "prototype") {
        return fail("constructibility", "prototype-read");
      }

      if (property === "name" || property === "length") {
        return fail("identity", "name-length-read");
      }

      return fail("identity", "identity-escape");
    }

    if (
      referenceParent.isTaggedTemplateExpression() &&
      referenceParent.node.tag === reference.node
    ) {
      return fail("identity", "tagged-call");
    }

    return fail("identity", "identity-escape");
  }

  return { ok: true as const, code: "local-call" };
}

/** 外层生成器 / async 上下文是否会把参数中的 yield / await 解析为关键字。 */
function contextualParameterReason(path: NodePath<t.FunctionExpression>) {
  const enclosing = path.findParent((parent) => parent.isFunction());
  const enclosingNode = enclosing?.node;

  if (!enclosingNode) {
    return null;
  }

  const hasYield = Reflect.get(enclosingNode, "generator") === true;
  const hasAwait = Reflect.get(enclosingNode, "async") === true;

  if (!hasYield && !hasAwait) {
    return null;
  }

  let reason: string | null = null;

  for (const param of path.node.params) {
    t.traverseFast(param, (child) => {
      if (reason || child.type !== "Identifier") {
        return;
      }

      if (hasYield && child.name === "yield") {
        reason = "yield";
      } else if (hasAwait && child.name === "await") {
        reason = "await";
      }
    });

    if (reason) {
      break;
    }
  }

  return reason;
}

/** 函数体与参数默认值是否依赖箭头函数不具备的绑定。 */
function lexicalSensitivity(node: t.Node | null) {
  let reason: string | null = null;

  t.traverseFast(node, (child) => {
    if (reason) {
      return;
    }

    switch (child.type) {
      case "ThisExpression": {
        reason = "this";
        return;
      }

      case "Super": {
        reason = "super";
        return;
      }

      case "MetaProperty": {
        if (child.meta?.name === "new" && child.property?.name === "target") {
          reason = "new-target";
        }
        return;
      }

      case "YieldExpression": {
        reason = "yield";
        return;
      }

      case "Identifier": {
        if (child.name === "arguments") {
          reason = "arguments";
        }
        return;
      }

      default: {
        return;
      }
    }
  });

  return reason;
}
