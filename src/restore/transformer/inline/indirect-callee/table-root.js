import * as t from "@babel/types";

import { isScriptGlobalAliasWritten } from "../../analysis/indirect-shared.js";
import {
  isBindingInitializedBeforeUse,
  isInitializedBeforeRead,
} from "../binding-initialization.js";
import { INDIRECT_REASONS } from "./constants.js";
import {
  bindingKeyOf,
  findDeclarator,
  functionOfBinding,
  isProxyExpression,
} from "./evidence.js";

/**
 * 沿别名链解析根表，返回 `{ rootBinding, initPath, initNode, chain }`。
 * 支持的根形态：数组 / 对象字面量、无参纯工厂、`const U = T` 别名。
 */
export function resolveTableRoot(containerBinding, facts) {
  const chain = [];
  const seen = new Set();
  let binding = containerBinding;

  while (binding) {
    if (seen.has(binding)) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.MULTIPLE_REACHING_DEFINITIONS,
        stage: "table",
        code: "alias-cycle",
      };
    }

    seen.add(binding);

    if (!binding.constant) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.MUTABLE_BINDING,
        stage: "table",
        code: "table-reassigned",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (isScriptGlobalAliasWritten(binding, facts.memberWrites)) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.MUTABLE_BINDING,
        stage: "table",
        code: "global-alias-write",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    const declarator = findDeclarator(binding);

    if (!declarator) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "table",
        code: "not-a-table",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    const initPath = declarator.get("init");

    if (!initPath?.node) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "table",
        code: "not-a-table",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    chain.push(binding);

    if (isProxyExpression(initPath.node)) {
      return {
        ok: false,
        reason: INDIRECT_REASONS.GETTER_OR_PROXY,
        stage: "table",
        code: "proxy",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (initPath.isArrayExpression() || initPath.isObjectExpression()) {
      return {
        ok: true,
        rootBinding: binding,
        initPath,
        initNode: initPath.node,
        directObject: initPath.isObjectExpression(),
        chain,
      };
    }

    if (initPath.isCallExpression()) {
      const factory = factoryTableInit(initPath, declarator, facts);

      if (!factory.ok) {
        return {
          ok: false,
          reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
          stage: "table",
          code: factory.code,
          evidence: { bindingKey: bindingKeyOf(binding) },
        };
      }

      return {
        ok: true,
        rootBinding: binding,
        initPath: factory.initPath,
        initNode: factory.initNode,
        directObject: false,
        factoryBinding: factory.binding,
        chain,
      };
    }

    if (initPath.isIdentifier()) {
      if (chain.length > facts.budgets.maxAliasDepth) {
        return {
          ok: false,
          reason: INDIRECT_REASONS.BUDGET,
          stage: "table",
          code: "alias-depth",
          evidence: { bindingKey: bindingKeyOf(binding) },
        };
      }

      const root = initPath.scope.getBinding(initPath.node.name);

      if (!root) {
        return {
          ok: false,
          reason: INDIRECT_REASONS.NON_FUNCTION,
          stage: "table",
          code: "not-a-table",
          evidence: { bindingKey: bindingKeyOf(binding) },
        };
      }

      if (!isInitializedBeforeRead(root, initPath)) {
        return {
          ok: false,
          reason: INDIRECT_REASONS.UNINITIALIZED,
          stage: "initialization",
          code: "tdz",
          evidence: { bindingKey: bindingKeyOf(root) },
        };
      }

      binding = root;
      continue;
    }

    return {
      ok: false,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      stage: "table",
      code: "unsupported-table",
      evidence: { bindingKey: bindingKeyOf(binding) },
    };
  }

  return {
    ok: false,
    reason: INDIRECT_REASONS.NON_FUNCTION,
    stage: "table",
    code: "not-a-table",
  };
}

/** `const T = make()`：无参、常量、单 return 的本地工厂，返回字面量表。 */
export function factoryTableInit(callPath, declaratorPath, facts) {
  const call = callPath.node;

  if (call.arguments.length !== 0 || !t.isIdentifier(call.callee)) {
    return { ok: false, code: "unsupported-factory" };
  }

  const binding = callPath.scope.getBinding(call.callee.name);

  if (!binding || !binding.constant) {
    return { ok: false, code: "mutable-factory" };
  }

  if (isScriptGlobalAliasWritten(binding, facts.memberWrites)) {
    return { ok: false, code: "global-alias-write" };
  }

  if (!isBindingInitializedBeforeUse(binding, declaratorPath)) {
    return { ok: false, code: "tdz" };
  }

  const target = functionOfBinding(binding);

  if (!target) {
    return { ok: false, code: "unsupported-factory" };
  }

  const { node } = target;

  if (node.async || node.generator || node.params.length > 0) {
    return { ok: false, code: "unsupported-factory" };
  }

  let literalPath = null;

  if (t.isArrowFunctionExpression(node) && !t.isBlockStatement(node.body)) {
    literalPath = isLiteralTableNode(node.body)
      ? target.path.get("body")
      : null;
  } else if (t.isBlockStatement(node.body) && node.body.body.length === 1) {
    const statement = node.body.body[0];

    if (
      t.isReturnStatement(statement) &&
      statement.argument &&
      isLiteralTableNode(statement.argument)
    ) {
      literalPath = target.path.get("body").get("body")[0].get("argument");
    }
  }

  if (!literalPath) {
    return { ok: false, code: "unsupported-factory" };
  }

  // 工厂字面量是每次调用新建的对象；这里只读取 T 持有的那一份。
  return {
    ok: true,
    initNode: literalPath.node,
    initPath: literalPath,
    binding,
  };
}

function isLiteralTableNode(node) {
  return t.isArrayExpression(node) || t.isObjectExpression(node);
}
