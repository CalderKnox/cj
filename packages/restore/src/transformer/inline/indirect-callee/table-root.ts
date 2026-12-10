import type { Binding, NodePath } from "@babel/traverse";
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
import type { IndirectFacts } from "./facts.js";

type TableInitPath = NodePath<t.ArrayExpression | t.ObjectExpression>;
type TableInitNode = t.ArrayExpression | t.ObjectExpression;

interface TableFailure {
  readonly ok: false;
  readonly reason: string;
  readonly stage: string;
  readonly code: string;
  readonly evidence?: TableFailureEvidence;
}

interface TableFailureEvidence {
  readonly bindingKey: string | null;
}

interface TableSuccess {
  readonly ok: true;
  readonly rootBinding: Binding;
  readonly initPath: TableInitPath;
  readonly initNode: TableInitNode;
  readonly directObject: boolean;
  readonly factoryBinding?: Binding;
  readonly chain: Binding[];
}

interface FactoryFailure {
  readonly ok: false;
  readonly code: string;
}

interface FactorySuccess {
  readonly ok: true;
  readonly initNode: TableInitNode;
  readonly initPath: TableInitPath;
  readonly binding: Binding;
}

/** 表根解析的接受 / 拒绝代数结果。 */
export type TableRootResult = TableFailure | TableSuccess;

/** 本地工厂表解析的接受 / 拒绝代数结果。 */
export type FactoryTableResult = FactoryFailure | FactorySuccess;

function tableFailure(
  reason: string,
  stage: string,
  code: string,
  evidence?: TableFailureEvidence
) {
  return {
    ok: false,
    reason,
    stage,
    code,
    ...(evidence ? { evidence } : {}),
  } satisfies TableFailure;
}

function tableSuccess(
  rootBinding: Binding,
  initPath: TableInitPath,
  chain: Binding[],
  factoryBinding?: Binding
) {
  return {
    ok: true,
    rootBinding,
    initPath,
    initNode: initPath.node,
    directObject: !factoryBinding && initPath.isObjectExpression(),
    ...(factoryBinding ? { factoryBinding } : {}),
    chain,
  } satisfies TableSuccess;
}

function factoryFailure(code: string) {
  return { ok: false, code } satisfies FactoryFailure;
}

/**
 * 沿别名链解析根表，返回 `{ rootBinding, initPath, initNode, chain }`。
 * 支持的根形态：数组 / 对象字面量、无参纯工厂、`const U = T` 别名。
 */
export function resolveTableRoot(
  containerBinding: Binding | null | undefined,
  facts: IndirectFacts
) {
  const chain: Binding[] = [];
  const seen = new Set<Binding>();
  let binding = containerBinding;

  while (binding) {
    if (seen.has(binding)) {
      return tableFailure(
        INDIRECT_REASONS.MULTIPLE_REACHING_DEFINITIONS,
        "table",
        "alias-cycle"
      );
    }

    seen.add(binding);

    if (!binding.constant) {
      return tableFailure(
        INDIRECT_REASONS.MUTABLE_BINDING,
        "table",
        "table-reassigned",
        { bindingKey: bindingKeyOf(binding) }
      );
    }

    if (isScriptGlobalAliasWritten(binding, facts.memberWrites)) {
      return tableFailure(
        INDIRECT_REASONS.MUTABLE_BINDING,
        "table",
        "global-alias-write",
        { bindingKey: bindingKeyOf(binding) }
      );
    }

    const declarator = findDeclarator(binding);

    if (!declarator) {
      return tableFailure(
        INDIRECT_REASONS.NON_FUNCTION,
        "table",
        "not-a-table",
        { bindingKey: bindingKeyOf(binding) }
      );
    }

    const initPath = declarator.get("init");

    if (!initPath.node) {
      return tableFailure(
        INDIRECT_REASONS.NON_FUNCTION,
        "table",
        "not-a-table",
        { bindingKey: bindingKeyOf(binding) }
      );
    }

    chain.push(binding);

    if (isProxyExpression(initPath.node)) {
      return tableFailure(INDIRECT_REASONS.GETTER_OR_PROXY, "table", "proxy", {
        bindingKey: bindingKeyOf(binding),
      });
    }

    if (initPath.isArrayExpression()) {
      return tableSuccess(binding, initPath, chain);
    }

    if (initPath.isObjectExpression()) {
      return tableSuccess(binding, initPath, chain);
    }

    if (initPath.isCallExpression()) {
      const factory = factoryTableInit(initPath, declarator, facts);

      if (!factory.ok) {
        return tableFailure(
          INDIRECT_REASONS.UNSUPPORTED_CALLEE,
          "table",
          factory.code,
          { bindingKey: bindingKeyOf(binding) }
        );
      }

      return tableSuccess(binding, factory.initPath, chain, factory.binding);
    }

    if (initPath.isIdentifier()) {
      if (chain.length > facts.budgets.maxAliasDepth) {
        return tableFailure(INDIRECT_REASONS.BUDGET, "table", "alias-depth", {
          bindingKey: bindingKeyOf(binding),
        });
      }

      const root = initPath.scope.getBinding(initPath.node.name);

      if (!root) {
        return tableFailure(
          INDIRECT_REASONS.NON_FUNCTION,
          "table",
          "not-a-table",
          { bindingKey: bindingKeyOf(binding) }
        );
      }

      if (!isInitializedBeforeRead(root, initPath)) {
        return tableFailure(
          INDIRECT_REASONS.UNINITIALIZED,
          "initialization",
          "tdz",
          { bindingKey: bindingKeyOf(root) }
        );
      }

      binding = root;
      continue;
    }

    return tableFailure(
      INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      "table",
      "unsupported-table",
      { bindingKey: bindingKeyOf(binding) }
    );
  }

  return tableFailure(INDIRECT_REASONS.NON_FUNCTION, "table", "not-a-table");
}

/** `const T = make()`：无参、常量、单 return 的本地工厂，返回字面量表。 */
export function factoryTableInit(
  callPath: NodePath<t.CallExpression>,
  declaratorPath: NodePath<t.VariableDeclarator>,
  facts: IndirectFacts
) {
  const call = callPath.node;

  if (call.arguments.length !== 0 || !t.isIdentifier(call.callee)) {
    return factoryFailure("unsupported-factory");
  }

  const binding = callPath.scope.getBinding(call.callee.name);

  if (!binding || !binding.constant) {
    return factoryFailure("mutable-factory");
  }

  if (isScriptGlobalAliasWritten(binding, facts.memberWrites)) {
    return factoryFailure("global-alias-write");
  }

  if (!isBindingInitializedBeforeUse(binding, declaratorPath)) {
    return factoryFailure("tdz");
  }

  const target = functionOfBinding(binding);

  if (!target) {
    return factoryFailure("unsupported-factory");
  }

  const { node } = target;

  if (node.async || node.generator || node.params.length > 0) {
    return factoryFailure("unsupported-factory");
  }

  let literalPath: TableInitPath | null = null;
  const bodyPath = target.path.get("body");

  if (t.isArrowFunctionExpression(node) && !t.isBlockStatement(node.body)) {
    if (bodyPath.isArrayExpression() || bodyPath.isObjectExpression()) {
      literalPath = bodyPath;
    }
  } else if (bodyPath.isBlockStatement() && bodyPath.node.body.length === 1) {
    const [returnPath] = bodyPath.get("body");

    if (returnPath?.isReturnStatement()) {
      const argumentPath = returnPath.get("argument");

      if (
        argumentPath.isArrayExpression() ||
        argumentPath.isObjectExpression()
      ) {
        literalPath = argumentPath;
      }
    }
  }

  if (!literalPath) {
    return factoryFailure("unsupported-factory");
  }

  // 工厂字面量是每次调用新建的对象；这里只读取 T 持有的那一份。
  return {
    ok: true,
    initNode: literalPath.node,
    initPath: literalPath,
    binding,
  } satisfies FactorySuccess;
}
