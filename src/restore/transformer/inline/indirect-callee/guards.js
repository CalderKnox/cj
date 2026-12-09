import * as t from "@babel/types";

import { isGlobalObjectAliasRisk } from "../../../../utils/globals.js";
import { FACT_RESULTS } from "../../analysis/facts.js";
import { evaluateConstant } from "../../expression/evaluator.js";
import { isInDirectivePrologue } from "../../statement/directive.js";
import { isBindingInitializedBeforeUse } from "../binding-initialization.js";
import { isPureSmallExpression } from "../expression-purity.js";
import {
  isIdentityCallThrough,
  isPureCallThrough,
} from "../identity-call-through.js";
import { getReturnExpressionPath } from "../return-expression.js";
import { countNodes, isNodeInside } from "./evidence.js";

/**
 * 目标函数 / 实参 / directive 守卫。
 *
 * 所有函数都是只读判定：不修改 AST，只返回稳定的 `{ ok, reason, stage,
 * code }` 形状（`checkFunctionTarget` accept 时额外返回 returnPath）。
 */

export function checkFunctionTarget({
  functionNode,
  functionPath,
  facts,
  chainBindings,
  kind,
}) {
  if (functionNode.async || functionNode.generator) {
    return {
      ok: false,
      reason: "unsupported-shape",
      stage: "target",
      code: "async-or-generator",
    };
  }

  const params = functionNode.params;

  if (!params.every((param) => t.isIdentifier(param))) {
    const code = params.some((param) => t.isRestElement(param))
      ? "rest-parameter"
      : "default-parameter";

    return {
      ok: false,
      reason: "unsupported-shape",
      stage: "target",
      code,
    };
  }

  if (params.length > facts.budgets.maxArguments) {
    return {
      ok: false,
      reason: "budget",
      stage: "budget",
      code: "too-many-parameters",
    };
  }

  // C6：`this` / `super` / `new.target` 会让内联改变接收者语义。
  const sensitivity = scanThisSensitivity(functionNode);

  if (sensitivity) {
    return {
      ok: false,
      reason:
        sensitivity === "arguments" ? "unsupported-shape" : "this-sensitive",
      stage: "target",
      code: sensitivity,
    };
  }

  // C8：递归。函数体引用自身 / 别名链 / 表绑定都拒绝。
  if (referencesInside(functionNode, chainBindings)) {
    return {
      ok: false,
      reason: "budget",
      stage: "budget",
      code: "recursive",
    };
  }

  if (
    functionNode.id &&
    identifierInside(functionNode.body, functionNode.id.name)
  ) {
    return {
      ok: false,
      reason: "budget",
      stage: "budget",
      code: "recursive",
    };
  }

  // C14：单一 return / 箭头表达式体。
  const returnPath = getReturnExpressionPath(functionPath, functionNode);

  if (!returnPath) {
    return {
      ok: false,
      reason: "unsupported-shape",
      stage: "target",
      code: "multi-statement-body",
    };
  }

  // C8：体积预算先于纯度，保证超限稳定返回 `budget`。
  if (countNodes(returnPath.node) > facts.budgets.maxExpressionNodes) {
    return {
      ok: false,
      reason: "budget",
      stage: "budget",
      code: "budget-exhausted",
    };
  }

  const identityCallThrough = isIdentityCallThrough(returnPath, params);
  const pureCallThrough =
    !identityCallThrough && isPureCallThrough(returnPath, params);

  if (
    !identityCallThrough &&
    !pureCallThrough &&
    !isPureSmallExpression(returnPath)
  ) {
    return {
      ok: false,
      reason: "unsupported-shape",
      stage: "target",
      code: "impure-return-expression",
    };
  }

  return {
    ok: true,
    returnPath,
    identityCallThrough,
    pureCallThrough,
    kind,
  };
}

/** 扫描函数体是否使用 this / super / new.target / arguments。 */
export function scanThisSensitivity(functionNode) {
  let sensitivity = null;

  t.traverseFast(functionNode, (node) => {
    if (sensitivity) {
      return;
    }

    if (t.isIdentifier(node, { name: "arguments" })) {
      sensitivity = "arguments";

      return;
    }

    if (t.isThisExpression(node)) {
      sensitivity = "this";

      return;
    }

    if (t.isSuper(node)) {
      sensitivity = "super";

      return;
    }

    if (t.isMetaProperty(node)) {
      sensitivity = "new-target";
    }
  });

  return sensitivity;
}

/** 收集函数体内对给定绑定的引用。 */
export function referencesInside(functionNode, bindings) {
  if (!bindings?.length) {
    return false;
  }

  return bindings.some((binding) =>
    (binding.referencePaths ?? []).some((reference) =>
      isNodeInside(reference.node, functionNode)
    )
  );
}

/** 判断子树中是否存在指定名字的标识符。 */
export function identifierInside(node, name) {
  let found = false;

  t.traverseFast(node, (child) => {
    if (!found && t.isIdentifier(child, { name })) {
      found = true;
    }
  });

  return found;
}

/** 校验调用点实参个数、spread 与常量性。 */
export function checkCallArguments(callPath, params, facts, kind) {
  const args = callPath.get("arguments");

  if (args.some((argumentPath) => argumentPath.isSpreadElement())) {
    return {
      ok: false,
      reason: "unsupported-shape",
      stage: "arguments",
      code: "spread",
    };
  }

  if (args.length !== params.length) {
    return {
      ok: false,
      reason: "unsupported-shape",
      stage: "arguments",
      code: "arity-mismatch",
    };
  }

  if (args.length > facts.budgets.maxArguments) {
    return {
      ok: false,
      reason: "budget",
      stage: "budget",
      code: "too-many-arguments",
    };
  }

  for (const argumentPath of args) {
    if (!argumentPath?.node) {
      return {
        ok: false,
        reason: "unsupported-shape",
        stage: "arguments",
        code: "missing-argument",
      };
    }

    const direct = evaluateConstant(argumentPath.node);

    if (direct.ok) {
      continue;
    }

    if (argumentPath.isIdentifier()) {
      if (isGlobalObjectAliasRisk(argumentPath, facts.memberWrites)) {
        return {
          ok: false,
          reason: "impure-argument",
          stage: "arguments",
          code: "global-alias-write",
        };
      }

      const binding = argumentPath.scope.getBinding(argumentPath.node.name);

      if (!binding) {
        return {
          ok: false,
          reason: "impure-argument",
          stage: "arguments",
          code: "non-constant",
        };
      }

      if (!isBindingInitializedBeforeUse(binding, callPath)) {
        return {
          ok: false,
          reason: "uninitialized",
          stage: "arguments",
          code: "tdz",
        };
      }

      // 标识符实参沿用现有 inline 的算术体策略：读取无副作用，改写由
      // 调用方的自由引用校验负责。
      continue;
    }

    const fact = facts.constants.queryConstant(argumentPath);

    if (fact.result === FACT_RESULTS.PROVEN) {
      continue;
    }

    return {
      ok: false,
      reason: "impure-argument",
      stage: "arguments",
      code:
        argumentPath.isCallExpression() || argumentPath.isNewExpression()
          ? "call-argument"
          : "non-constant",
      kind,
    };
  }

  return { ok: true };
}

/**
 * C15：directive 位置。解析器不生成替换表达式，因此只在“替换后可能成为
 * 字符串字面量”时保守拒绝；最终仍由 P2-E 的 `canReplaceWithStringLiteral`
 * 裁定。
 */
export function checkDirectivePosition(callPath, returnPath, params) {
  if (!isInDirectivePrologue(callPath)) {
    return { ok: true };
  }

  const argsByParam = parameterArguments(callPath, params);

  if (mayProduceStringLiteral(returnPath.node, argsByParam)) {
    return { ok: false };
  }

  return { ok: true };
}

/** 把实参与形参安全配对，拒绝 spread / arity 不匹配。 */
export function parameterArguments(callPath, params) {
  const args = callPath.get("arguments");
  const map = new Map();

  params.forEach((param, index) => {
    if (t.isIdentifier(param)) {
      map.set(param.name, args[index] ?? null);
    }
  });

  return map;
}

/** 判断返回表达式是否可能产生字符串字面量（directive 位置守卫）。 */
export function mayProduceStringLiteral(node, argsByParam) {
  let may = false;

  t.traverseFast(node, (child) => {
    if (may) {
      return;
    }

    if (t.isStringLiteral(child) || t.isTemplateLiteral(child)) {
      may = true;

      return;
    }

    if (t.isIdentifier(child)) {
      const argumentPath = argsByParam.get(child.name);

      if (argumentPath?.node) {
        const value = evaluateConstant(argumentPath.node);

        if (value.ok && typeof value.value === "string") {
          may = true;
        }
      }
    }
  });

  return may;
}
