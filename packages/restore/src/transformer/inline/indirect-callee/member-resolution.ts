import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { isScriptGlobalAliasWritten } from "../../analysis/indirect-shared.js";
import { isBindingInitializedBeforeUse } from "../binding-initialization.js";
import { resolvePoolMethod } from "../resolve-function.js";
import {
  CALL_LIKE_METHODS,
  IDENTITY_PROPERTIES,
  INDIRECT_REASONS,
} from "./constants.js";
import {
  bindingKeyOf,
  fail,
  spanOf,
  staticKeyOfMember,
  successfulChecks,
  tableKindOf,
} from "./evidence.js";
import type { IndirectFacts } from "./facts.js";
import {
  checkCallArguments,
  checkDirectivePosition,
  checkFunctionTarget,
} from "./guards.js";
import {
  classifyTableReferences,
  diagnosePoolFailure,
  tableValuePath,
} from "./table-classification.js";
import { resolveTableRoot } from "./table-root.js";
import type { TableRootResult } from "./table-root.js";

/**
 * 成员 callee 解析：对象字面量池 / 数组表 / 工厂表 / 别名表。
 *
 * 入口 `resolveMemberCallee` 只负责编排阶段；每个阶段返回
 * `{ ok: false, fail }` 或阶段产物，保证拒绝路径与原实现逐分支一致。
 */

type ResolvedTable = Extract<TableRootResult, { ok: true }>;

type KeyFact = ReturnType<IndirectFacts["queryKey"]>;

type ResolvedPool = NonNullable<ReturnType<typeof resolvePoolMethod>>;

type MemberValueNode = t.Node | null;

/** 解析成员 callee；按 gate → container → table → pool → references → value → target 编排。 */
export function resolveMemberCallee(
  calleePath: NodePath<t.CallExpression["callee"]>,
  callPath: NodePath<t.CallExpression>,
  facts: IndirectFacts,
  snapshotId: string
) {
  const memberGate = resolveMemberGate(calleePath, facts);

  if (!memberGate.ok) {
    return memberGate.fail;
  }

  const container = resolveMemberContainer(memberGate.objectPath, facts);

  if (!container.ok) {
    return container.fail;
  }

  const { containerBinding, objectPath } = container;

  // C2：键必须静态可求值，或由事实引擎证明为字符串 / 数字。
  const keyInfo = facts.queryKey(memberGate.memberPath);
  const tableKey = keyInfo.key;

  // 事实查询可能触发 `scope.crawl()`，Binding 对象身份会换新。重新取一次
  // 容器绑定，避免用陈旧 Binding 做别名链 / 引用面判断。
  const activeContainer =
    objectPath.scope.getBinding(objectPath.node.name) ?? containerBinding;

  if (tableKey == null) {
    return fail(
      facts,
      INDIRECT_REASONS.MULTIPLE_REACHING_DEFINITIONS,
      "key",
      {
        code: "non-static-key",
        calleeKind: "member",
        bindingKey: bindingKeyOf(containerBinding),
        keySource: keyInfo.source,
        factReason: keyInfo.fact?.reasonCode ?? null,
      },
      "member"
    );
  }

  if (tableKey === "__proto__") {
    return fail(facts, INDIRECT_REASONS.UNSUPPORTED_CALLEE, "key", {
      code: "proto-key",
      calleeKind: "member",
      bindingKey: bindingKeyOf(containerBinding),
    });
  }

  const table = resolveTableRoot(activeContainer, facts);

  if (!table.ok) {
    return fail(
      facts,
      table.reason,
      table.stage,
      {
        code: table.code,
        calleeKind: "member",
        bindingKey: bindingKeyOf(containerBinding),
        ...table.evidence,
      },
      "member"
    );
  }

  const pool = resolveMemberPool(
    memberGate.memberPath,
    keyInfo,
    table,
    tableKey,
    facts,
    containerBinding
  );

  if (!pool.ok) {
    return pool.fail;
  }

  // 所有表形态都做一次更严格的引用面分类（含身份逃逸）；对象静态键的
  // 只读性已由 `resolvePoolMethod` 证明，这里补充 C5/C7。
  const references = classifyTableReferences(
    table.chain,
    callPath,
    table.initPath
  );

  if (!references.ok) {
    return fail(
      facts,
      references.reason,
      "references",
      {
        code: references.code,
        calleeKind: "member",
        bindingKey: bindingKeyOf(containerBinding),
        tableKey,
      },
      "member"
    );
  }

  const value = resolveMemberValue(
    table,
    tableKey,
    pool.pool,
    facts,
    containerBinding
  );

  if (!value.ok) {
    return value.fail;
  }

  const target = checkMemberTarget(
    table,
    value.valuePath,
    value.targetNode,
    callPath,
    facts,
    tableKey
  );

  if (!target.ok) {
    return target.fail;
  }

  return memberResolution(
    containerBinding,
    table,
    tableKey,
    keyInfo,
    value.valuePath,
    value.targetNode,
    snapshotId
  );
}

/** C1 形态：optional / 非成员 / call-like / 身份属性 / 非标识符 object。 */
function resolveMemberGate(
  calleePath: NodePath<t.CallExpression["callee"]>,
  facts: IndirectFacts
) {
  const calleeNode = calleePath.node;

  if ("optional" in calleeNode && Boolean(calleeNode.optional)) {
    return rejectMemberGate(
      facts,
      INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      "optional-callee"
    );
  }

  if (!calleePath.isMemberExpression()) {
    return rejectMemberGate(
      facts,
      INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      "unsupported-callee",
      calleePath.node.type
    );
  }

  const memberPath = calleePath;
  const outerKey = staticKeyOfMember(memberPath.node);

  // `f.call(...)` / `pool.m.bind(...)`：成员链最终以方法名字调用。
  if (outerKey != null && CALL_LIKE_METHODS.has(outerKey)) {
    return rejectMemberGate(facts, INDIRECT_REASONS.CALL_APPLY_BIND, outerKey);
  }

  if (outerKey != null && IDENTITY_PROPERTIES.has(outerKey)) {
    return rejectMemberGate(facts, INDIRECT_REASONS.IDENTITY_ESCAPE, outerKey);
  }

  const objectPath = memberPath.get("object");

  if (!objectPath?.isIdentifier()) {
    // `pool.m.call(...)`：最外层 callee 的 object 仍是成员表达式。
    if (
      objectPath &&
      (objectPath.isMemberExpression() ||
        objectPath.isOptionalMemberExpression())
    ) {
      const innerKey = staticKeyOfMember(objectPath.node);

      if (innerKey != null && CALL_LIKE_METHODS.has(innerKey)) {
        return rejectMemberGate(
          facts,
          INDIRECT_REASONS.CALL_APPLY_BIND,
          innerKey
        );
      }

      if (innerKey != null && IDENTITY_PROPERTIES.has(innerKey)) {
        return rejectMemberGate(
          facts,
          INDIRECT_REASONS.IDENTITY_ESCAPE,
          innerKey
        );
      }
    }

    return rejectMemberGate(
      facts,
      INDIRECT_REASONS.UNSUPPORTED_CALLEE,
      "member-callee-this"
    );
  }

  return { ok: true as const, objectPath, memberPath };
}

function rejectMemberGate(
  facts: IndirectFacts,
  reason: string,
  code: string,
  nodeType?: string
) {
  return {
    ok: false as const,
    fail: fail(facts, reason, "shape", {
      code,
      calleeKind: "member",
      ...(nodeType === undefined ? {} : { nodeType }),
    }),
  };
}

/** C2/C3：容器绑定存在、常量、且未被全局对象写改写。 */
function resolveMemberContainer(
  objectPath: NodePath<t.Identifier>,
  facts: IndirectFacts
) {
  const containerBinding = objectPath.scope.getBinding(objectPath.node.name);

  if (!containerBinding) {
    return {
      ok: false as const,
      fail: fail(facts, INDIRECT_REASONS.UNSUPPORTED_CALLEE, "shape", {
        code: "unbound-table",
        calleeKind: "member",
        detail: objectPath.node.name,
      }),
    };
  }

  if (!containerBinding.constant) {
    return {
      ok: false as const,
      fail: fail(facts, INDIRECT_REASONS.MUTABLE_BINDING, "binding", {
        code: "table-reassigned",
        calleeKind: "member",
        bindingKey: bindingKeyOf(containerBinding),
      }),
    };
  }

  if (isScriptGlobalAliasWritten(containerBinding, facts.memberWrites)) {
    return {
      ok: false as const,
      fail: fail(facts, INDIRECT_REASONS.MUTABLE_BINDING, "binding", {
        code: "global-alias-write",
        calleeKind: "member",
        bindingKey: bindingKeyOf(containerBinding),
      }),
    };
  }

  return { ok: true as const, containerBinding, objectPath };
}

/**
 * 对象字面量 + 静态键：优先交给 `resolvePoolMethod`，它内部使用
 * `isReadOnlyPool`，与现有 inline pass 的判定完全一致。
 */
function resolveMemberPool(
  calleePath: NodePath<t.MemberExpression>,
  keyInfo: KeyFact,
  table: ResolvedTable,
  tableKey: string,
  facts: IndirectFacts,
  containerBinding: Binding
) {
  if (
    keyInfo.source === "static" &&
    table.directObject &&
    table.chain.length === 1
  ) {
    const pool = resolvePoolMethod(calleePath, {
      facts: {
        dynamicScope: {
          hasDirectEval: facts.taint.hasDirectEval,
          hasDynamicCode: facts.taint.hasDynamicCode,
          hasWith: facts.taint.hasWith,
        },
        memberWrites: facts.memberWrites,
      },
    });

    if (!pool) {
      const diagnosis = diagnosePoolFailure(table, tableKey, facts);

      return {
        ok: false as const,
        fail: fail(
          facts,
          diagnosis.reason,
          diagnosis.stage,
          {
            code: diagnosis.code,
            calleeKind: "member",
            bindingKey: bindingKeyOf(containerBinding),
          },
          "member"
        ),
      };
    }

    return { ok: true as const, pool };
  }

  return { ok: true as const, pool: null };
}

/** 取目标值路径并确认是函数表达式 / 箭头函数。 */
function resolveMemberValue(
  table: ResolvedTable,
  tableKey: string,
  pool: ResolvedPool | null,
  facts: IndirectFacts,
  containerBinding: Binding
) {
  if (pool) {
    return finishMemberValue(
      pool.functionPath,
      facts,
      containerBinding,
      tableKey
    );
  }

  const resolved = tableValuePath(table.initPath, tableKey, facts);

  if (!("ok" in resolved) || resolved.ok !== true) {
    return {
      ok: false as const,
      fail: fail(
        facts,
        resolved.reason,
        resolved.stage,
        {
          code: resolved.code,
          calleeKind: "member",
          bindingKey: bindingKeyOf(containerBinding),
          tableKey,
        },
        "member"
      ),
    };
  }

  return finishMemberValue(resolved.path, facts, containerBinding, tableKey);
}

/** 校验候选值路径确实是函数，并返回目标节点。 */
function finishMemberValue(
  path: NodePath<MemberValueNode>,
  facts: IndirectFacts,
  containerBinding: Binding,
  tableKey: string
) {
  if (!path.isFunctionExpression() && !path.isArrowFunctionExpression()) {
    return {
      ok: false as const,
      fail: fail(facts, INDIRECT_REASONS.NON_FUNCTION, "target", {
        code: "table-value-not-function",
        calleeKind: "member",
        bindingKey: bindingKeyOf(containerBinding),
        tableKey,
      }),
    };
  }

  return { ok: true as const, valuePath: path, targetNode: path.node };
}

/** C5-C15：目标函数、实参、初始化顺序与 directive 位置。 */
function checkMemberTarget(
  table: ResolvedTable,
  valuePath: NodePath<t.Function>,
  targetNode: t.Function,
  callPath: NodePath<t.CallExpression>,
  facts: IndirectFacts,
  tableKey: string
) {
  const checks = checkFunctionTarget({
    functionNode: targetNode,
    functionPath: valuePath,
    facts,
    chainBindings: table.chain,
    callPath,
    kind: "member",
  });

  if (!checks.ok) {
    return {
      ok: false as const,
      fail: fail(
        facts,
        checks.reason,
        checks.stage,
        {
          code: checks.code,
          calleeKind: "member",
          bindingKey: bindingKeyOf(table.rootBinding),
          tableKey,
        },
        "member"
      ),
    };
  }

  const args = checkCallArguments(callPath, targetNode.params, facts, "member");

  if (!args.ok) {
    return {
      ok: false as const,
      fail: fail(
        facts,
        args.reason,
        args.stage,
        {
          code: args.code,
          calleeKind: "member",
          bindingKey: bindingKeyOf(table.rootBinding),
          tableKey,
        },
        "member"
      ),
    };
  }

  // C12：容器与别名链在调用点之前必须已初始化。
  for (const item of table.chain) {
    if (!isBindingInitializedBeforeUse(item, callPath)) {
      return {
        ok: false as const,
        fail: fail(
          facts,
          INDIRECT_REASONS.UNINITIALIZED,
          "initialization",
          {
            code: "tdz",
            calleeKind: "member",
            bindingKey: bindingKeyOf(item),
            tableKey,
          },
          "member"
        ),
      };
    }
  }

  const directive = checkDirectivePosition(
    callPath,
    checks.returnPath,
    targetNode.params
  );

  if (!directive.ok) {
    return {
      ok: false as const,
      fail: fail(facts, INDIRECT_REASONS.UNSUPPORTED_CALLEE, "directive", {
        code: "directive-position",
        calleeKind: "member",
        bindingKey: bindingKeyOf(table.rootBinding),
        tableKey,
      }),
    };
  }

  return { ok: true as const, checks };
}

function memberResolution(
  containerBinding: Binding,
  table: ResolvedTable,
  tableKey: string,
  keyInfo: KeyFact,
  valuePath: NodePath<t.Function>,
  targetNode: t.Function,
  snapshotId: string
) {
  return {
    ok: true as const,
    targetPath: valuePath,
    targetNode,
    params: identifierParameters(targetNode),
    binding: null,
    containerBinding: table.rootBinding,
    tableKey,
    evidence: {
      snapshotId,
      stage: "resolved",
      calleeKind: "member",
      bindingKey: bindingKeyOf(table.rootBinding),
      containerBindingKey: bindingKeyOf(containerBinding),
      aliasBindings: table.chain
        .filter((item) => item !== table.rootBinding)
        .map((item) => bindingKeyOf(item)),
      targetStart: spanOf(targetNode).start,
      targetEnd: spanOf(targetNode).end,
      tableKey,
      tableKind: tableKindOf(table),
      keySource: keyInfo.source,
      keyType: keyInfo.keyType,
      checks: successfulChecks("member"),
    },
    reason: null,
  };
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
