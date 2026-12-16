import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { isScriptGlobalAliasWritten } from "../../analysis/indirect-shared.js";
import {
  isBindingInitializedBeforeUse,
  isInitializedBeforeRead,
} from "../binding-initialization.js";
import { isInsideWith } from "../with-scope.js";
import {
  CALL_LIKE_METHODS,
  EQUALITY_OPERATORS,
  IDENTITY_PROPERTIES,
  INDIRECT_REASONS,
} from "./constants.js";
import {
  bindingKeyOf,
  fail,
  functionOfBinding,
  isProxyExpression,
  rejectReference,
  spanOf,
  staticKeyOfMember,
  successfulChecks,
  unsupportedFunctionCode,
} from "./evidence.js";
import type { IndirectCalleeResult } from "./evidence.js";
import type { IndirectFacts } from "./facts.js";
import {
  checkCallArguments,
  checkDirectivePosition,
  checkFunctionTarget,
} from "./guards.js";
import { resolveMemberCallee } from "./member-resolution.js";

/**
 * 间接 callee 解析入口。
 *
 * 目标：给定一个 `CallExpression` 的 callee NodePath，判断它是否唯一地指向
 * 一个可内联的本地函数，并返回目标函数路径 + 纯 JSON 证据 + 稳定拒绝原因。
 * 本模块只做判定与目标定位，不执行 `replaceWith`；接线由 P2-E 负责。
 *
 * 范围（fail-closed）：
 * - 单一 `return` 体或 call-through 体；
 * - 直接标识符（含函数别名链）、常量/事实键成员、数组表、工厂表、别名表；
 * - `this` / `super` / `new.target` / `arguments`、`.call/.apply/.bind`、
 *   getter/Proxy、身份逃逸、动态作用域、预算、初始化顺序、实参纯度、
 *   directive 位置全部拒绝。
 */

/** 复用 resolver 的引用拒绝结果，并固定 `ok` 字面量以保持可判别。 */
function directReject(reason: string, code: string) {
  return { ...rejectReference(reason, code), ok: false as const };
}

/** 解析 callee 是否唯一指向可内联的本地函数，返回目标 + 纯 JSON 证据。 */
export const resolveIndirectCallee: (
  path: NodePath<t.CallExpression["callee"]>,
  facts: IndirectFacts
) => IndirectCalleeResult = (path, facts) => {
  if (!facts || typeof facts.queryKey !== "function") {
    throw new TypeError(
      "resolveIndirectCallee() expects facts from createIndirectFacts()"
    );
  }

  const snapshotId = facts.snapshotId;

  if (!path?.node) {
    return fail(facts, INDIRECT_REASONS.UNSUPPORTED_CALLEE, "shape", {
      code: "missing-callee",
    });
  }

  // C1：调用形态。`new f()` / tagged template / 可选调用都不是可直接内联的
  // 普通调用；它们分别映射到身份 / call-apply-bind / 形态拒绝。
  const callSite = callSiteOf(path);

  if (!callSite.ok) {
    return fail(
      facts,
      callSite.reason,
      "shape",
      { code: callSite.code, nodeType: path.node.type },
      "calleeKind" in callSite ? callSite.calleeKind : null
    );
  }

  const { callPath } = callSite;

  // C9：动态作用域优先拒绝；`with` / 直接 eval / Function 都会让绑定解析
  // 失去意义。
  const dynamic = dynamicScopeReason(facts, callPath);

  if (dynamic) {
    return fail(facts, INDIRECT_REASONS.DYNAMIC_SCOPE, "dynamic-scope", {
      code: dynamic,
      nodeType: path.node.type,
    });
  }

  return path.isIdentifier()
    ? resolveIdentifierCallee(path, callPath, facts, snapshotId)
    : resolveMemberCallee(path, callPath, facts, snapshotId);
};

function callSiteOf(path: NodePath<t.CallExpression["callee"]>) {
  const parent = path.parentPath;

  if (!parent?.node) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "detached-callee",
    };
  }

  if (parent.isCallExpression()) {
    if (parent.node.callee !== path.node) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        code: "not-a-callee",
      };
    }

    return { ok: true as const, callPath: parent };
  }

  if (parent.isOptionalCallExpression()) {
    if (parent.node.callee !== path.node) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        code: "not-a-callee",
      };
    }

    return {
      ok: false as const,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "optional-callee",
      calleeKind: "optional",
    };
  }

  if (parent.isNewExpression()) {
    if (parent.node.callee !== path.node) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        code: "not-a-callee",
      };
    }

    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "new-callee",
      calleeKind: "new",
    };
  }

  if (parent.isTaggedTemplateExpression()) {
    if (parent.node.tag !== path.node) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        code: "not-a-callee",
      };
    }

    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "tagged-template",
      calleeKind: "tagged-template",
    };
  }

  return {
    ok: false as const,
    reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
    code: "unsupported-call-site",
  };
}

function dynamicScopeReason(
  facts: IndirectFacts,
  callPath: NodePath<t.CallExpression>
) {
  const { taint } = facts;

  if (taint.hasDirectEval) {
    return "direct-eval";
  }

  if (taint.hasDynamicCode) {
    return "function-constructor";
  }

  if (taint.hasWith || isInsideWith(callPath)) {
    return "with-statement";
  }

  return null;
}

// ---------------------------------------------------------------------------
// 直接标识符：本地函数 / 函数别名链
// ---------------------------------------------------------------------------

function resolveIdentifierCallee(
  calleePath: NodePath<t.Identifier>,
  callPath: NodePath<t.CallExpression>,
  facts: IndirectFacts,
  snapshotId: string
) {
  const name = calleePath.node.name;
  const binding = calleePath.scope.getBinding(name);

  if (!binding) {
    return fail(facts, INDIRECT_REASONS.UNSUPPORTED_CALLEE, "shape", {
      code: "unbound-identifier",
      calleeKind: "identifier",
      detail: name,
    });
  }

  const chain = resolveDirectChain(binding, facts);

  if (!chain.ok) {
    return fail(
      facts,
      chain.reason,
      chain.stage,
      {
        code: chain.code,
        calleeKind: "identifier",
        ...("evidence" in chain ? chain.evidence : {}),
      },
      "identifier"
    );
  }

  const { target, chainBindings } = chain;

  // C5/C7：目标函数（以及别名链上的每个绑定）只允许直接调用，不能被
  // `.call/.apply/.bind`、`new`、tagged template、参数 / 返回值 / 比较 /
  // 属性访问等方式观测或逃逸。
  const references = classifyDirectReferences(chainBindings, calleePath);

  if (!references.ok) {
    return fail(
      facts,
      references.reason,
      "references",
      {
        code: references.code,
        calleeKind: "identifier",
        bindingKey: bindingKeyOf(target.binding),
      },
      "identifier"
    );
  }

  const checks = checkFunctionTarget({
    functionNode: target.node,
    functionPath: target.path,
    facts,
    chainBindings,
    callPath,
    kind: "identifier",
  });

  if (!checks.ok) {
    return fail(
      facts,
      checks.reason,
      checks.stage,
      {
        code: checks.code,
        calleeKind: "identifier",
        bindingKey: bindingKeyOf(target.binding),
      },
      "identifier"
    );
  }

  const args = checkCallArguments(
    callPath,
    target.node.params,
    facts,
    "identifier"
  );

  if (!args.ok) {
    return fail(
      facts,
      args.reason,
      args.stage,
      {
        code: args.code,
        calleeKind: "identifier",
        bindingKey: bindingKeyOf(target.binding),
      },
      "identifier"
    );
  }

  // C12：别名链上的每个绑定在调用点都必须可证明已初始化。
  for (const item of chainBindings) {
    if (!isBindingInitializedBeforeUse(item, callPath)) {
      return fail(
        facts,
        INDIRECT_REASONS.UNINITIALIZED,
        "initialization",
        {
          code: "tdz",
          calleeKind: "identifier",
          bindingKey: bindingKeyOf(item),
        },
        "identifier"
      );
    }
  }

  const directive = checkDirectivePosition(
    callPath,
    checks.returnPath,
    target.node.params
  );

  if (!directive.ok) {
    return fail(
      facts,
      INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      "directive",
      {
        code: "directive-position",
        calleeKind: "identifier",
        bindingKey: bindingKeyOf(target.binding),
      },
      "identifier"
    );
  }

  return {
    ok: true as const,
    targetPath: target.path,
    targetNode: target.node,
    params: identifierParameters(target.node),
    binding: target.binding,
    containerBinding: null,
    tableKey: null,
    evidence: {
      snapshotId,
      stage: "resolved",
      calleeKind: "identifier",
      bindingKey: bindingKeyOf(target.binding),
      aliasBindings: chainBindings
        .slice(0, -1)
        .map((item) => bindingKeyOf(item)),
      targetStart: spanOf(target.node).start,
      targetEnd: spanOf(target.node).end,
      tableKey: null,
      tableKind: null,
      keySource: null,
      keyType: null,
      checks: successfulChecks("identifier"),
    },
    reason: null,
  };
}

/** 取变量声明的初始化器路径；独立成函数以打断递归类型推断。 */
function initializerPath(declaratorPath: NodePath<t.VariableDeclarator>) {
  return declaratorPath.get("init");
}

/** VariableDeclarator 必须是简单 Identifier 绑定（解构绑定不是函数别名）。 */
function declaratorBindsBinding(binding: Binding) {
  const bindingPath = binding.path;

  if (!bindingPath.isVariableDeclarator()) {
    return false;
  }

  const { id } = bindingPath.node;
  const name = binding.identifier?.name;

  return Boolean(name && t.isIdentifier(id) && id.name === name);
}

/**
 * 沿 `const alias = fn` 链解析到函数声明 / 函数表达式。
 * 每一跳都要求绑定常量、未被全局对象写改写、别名先于读取初始化。
 */
function resolveDirectChain(startBinding: Binding, facts: IndirectFacts) {
  const chain: Binding[] = [];
  const seen = new Set<Binding>();
  let binding: Binding | undefined = startBinding;

  while (binding) {
    if (seen.has(binding)) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.MULTIPLE_REACHING_DEFINITIONS,
        stage: "binding",
        code: "alias-cycle",
      };
    }

    seen.add(binding);

    if (!binding.constant) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.MUTABLE_BINDING,
        stage: "binding",
        code: "binding-reassigned",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (isScriptGlobalAliasWritten(binding, facts.memberWrites)) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.MUTABLE_BINDING,
        stage: "binding",
        code: "global-alias-write",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    chain.push(binding);

    const target = functionOfBinding(binding);

    if (target) {
      const unsupported = unsupportedFunctionCode(target.node);

      if (unsupported) {
        return {
          ok: false as const,
          reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
          stage: "target",
          code: unsupported,
          evidence: { bindingKey: bindingKeyOf(binding) },
        };
      }

      return { ok: true as const, target, chainBindings: chain };
    }

    if (!binding.path?.isVariableDeclarator()) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "binding",
        code: "not-a-function",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (!declaratorBindsBinding(binding)) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "binding",
        code: "not-a-function",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    const initPath = initializerPath(binding.path);

    if (!initPath?.node) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "binding",
        code: "not-a-function",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (isProxyExpression(initPath.node)) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.GETTER_OR_PROXY,
        stage: "binding",
        code: "proxy",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (!initPath.isIdentifier()) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "binding",
        code: "not-a-function",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (chain.length > facts.budgets.maxAliasDepth) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.BUDGET,
        stage: "binding",
        code: "alias-depth",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    const root = initPath.scope.getBinding(initPath.node.name);

    if (!root) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.NON_FUNCTION,
        stage: "binding",
        code: "not-a-function",
        evidence: { bindingKey: bindingKeyOf(binding) },
      };
    }

    if (!isInitializedBeforeRead(root, initPath)) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.UNINITIALIZED,
        stage: "initialization",
        code: "tdz",
        evidence: { bindingKey: bindingKeyOf(root) },
      };
    }

    binding = root;
  }

  return {
    ok: false as const,
    reason: INDIRECT_REASONS.NON_FUNCTION,
    stage: "binding",
    code: "not-a-function",
  };
}

function classifyDirectReferences(
  chainBindings: Binding[],
  calleePath: NodePath<t.Identifier>
) {
  const aliasInitNodes = new Set<t.Node>();

  for (let index = 0; index < chainBindings.length - 1; index++) {
    const declarator = chainBindings[index]?.path;

    if (declarator?.isVariableDeclarator() && declarator.node.init) {
      aliasInitNodes.add(declarator.node.init);
    }
  }

  for (const binding of chainBindings) {
    for (const reference of binding.referencePaths ?? []) {
      if (!reference?.node) {
        return directReject(
          INDIRECT_REASONS.IDENTITY_ESCAPE,
          "detached-reference"
        );
      }

      if (aliasInitNodes.has(reference.node)) {
        continue;
      }

      // 当前正在解析的调用本身允许；其它直接调用同样允许。
      const verdict = classifyFunctionReference(reference);

      if (!verdict.ok) {
        return verdict;
      }
    }
  }

  // 被解析的 callee 必须确实来自这条链（防止 scope 漂移）。
  if (
    !chainBindings.some((binding) =>
      (binding.referencePaths ?? []).some(
        (reference) => reference === calleePath
      )
    )
  ) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      code: "callee-binding-mismatch",
    };
  }

  return { ok: true as const };
}

function classifyFunctionReference(reference: NodePath) {
  const parent = reference.parentPath;

  if (!parent?.node) {
    return { ok: true as const };
  }

  if (parent.isCallExpression()) {
    if (parent.node.callee === reference.node) {
      return { ok: true as const };
    }

    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
  }

  if (parent.isOptionalCallExpression()) {
    if (parent.node.callee === reference.node) {
      return {
        ok: false as const,
        reason: INDIRECT_REASONS.UNSUPPORTED_CALLEE,
        code: "optional-callee",
      };
    }

    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "argument-as-value");
  }

  if (parent.isNewExpression()) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "new-callee",
    };
  }

  if (parent.isTaggedTemplateExpression()) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: "tagged-template",
    };
  }

  const staticKey = staticKeyOfFunctionMember(parent, reference);

  if (staticKey !== null) {
    return staticKey;
  }

  if (parent.isUnaryExpression({ operator: "typeof" })) {
    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "typeof");
  }

  if (
    parent.isBinaryExpression() &&
    EQUALITY_OPERATORS.has(parent.node.operator)
  ) {
    return directReject(
      INDIRECT_REASONS.IDENTITY_ESCAPE,
      "identity-comparison"
    );
  }

  if (parent.isVariableDeclarator()) {
    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "stored");
  }

  if (parent.isAssignmentExpression()) {
    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "stored");
  }

  if (parent.isReturnStatement()) {
    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "returned");
  }

  if (
    parent.isArrayExpression() ||
    parent.isObjectProperty() ||
    parent.isConditionalExpression() ||
    parent.isLogicalExpression() ||
    parent.isSequenceExpression()
  ) {
    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "stored");
  }

  return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "escape");
}

/**
 * 成员访问形态的身份逃逸分类。
 *
 * 返回 `null` 表示引用不是成员对象位置，调用方继续按其它父形态判断。
 */
function staticKeyOfFunctionMember(parent: NodePath, reference: NodePath) {
  if (
    (!parent.isMemberExpression() && !parent.isOptionalMemberExpression()) ||
    parent.node.object !== reference.node
  ) {
    return null;
  }

  const key = staticKeyOfMember(parent.node);

  if (key != null && CALL_LIKE_METHODS.has(key)) {
    return {
      ok: false as const,
      reason: INDIRECT_REASONS.CALL_APPLY_BIND,
      code: key,
    };
  }

  if (key != null && IDENTITY_PROPERTIES.has(key)) {
    return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, key);
  }

  return directReject(INDIRECT_REASONS.IDENTITY_ESCAPE, "property");
}

/** 目标函数参数；调用方已通过 `checkFunctionTarget` 证明全部是 Identifier。 */
function identifierParameters(node: t.Function) {
  const params: t.Identifier[] = [];

  for (const param of node.params) {
    if (t.isIdentifier(param)) {
      params.push(param);
    }
  }

  return params;
}
