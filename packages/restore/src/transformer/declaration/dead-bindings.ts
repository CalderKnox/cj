import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { isPureExpression } from "@cj/analysis/effect-model.js";
import {
  isDeadBinding,
  isDirectFunctionBody,
} from "@cj/analysis/references.js";
import { dynamicScopeReason } from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import type { DecisionVerdict } from "../../model/decision.js";
import { recordDecision, refuse } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { removalPromotesDirective } from "../statement/directive.js";
import {
  findProgramPath,
  hasObservableGlobalTypeof,
} from "../statement/lint-safe.js";
import { removeStatementOrEmpty } from "../statement/statement.js";
import { isResourceDeclaration } from "./declaration-kind.js";

const PASS = "deadBindings";
const KIND = "remove-binding";
const ACCEPT_CHECK = "unreferenced-binding-pure-init";

/**
 * 裁决约定（C1 统一）：`check` 是守卫族，`code` 是既有 refusal ledger 的
 * 具体拒绝码。
 * - accept：`unreferenced-binding-pure-init`；
 * - 动态作用域：`dynamic-scope`；
 * - 提升 / 顶层 / 声明位置：`hoisting`；
 * - directive：`directive-prologue`；
 * - 初始化器副作用：`effect-none`；
 * - 求值期隐藏写入 / getter / 迭代器：`observable-write`；
 * - `using` / `await using` 资源声明：`observable-write`，必须保留隐式 dispose。
 */
const GUARD_DYNAMIC_SCOPE = "dynamic-scope";
const GUARD_HOISTING = "hoisting";
const GUARD_DIRECTIVE_PROLOGUE = "directive-prologue";
const GUARD_EFFECT_NONE = "effect-none";
const GUARD_OBSERVABLE_WRITE = "observable-write";

interface DecisionFields {
  verdict: DecisionVerdict;
  check: string;
  code: string | null;
}

interface DecisionContext {
  next: () => number;
  seen: (node: t.Node | null | undefined) => boolean;
}

/**
 * 删除函数作用域内“零引用、零写入、初始化器无副作用”的局部绑定。
 *
 * 安全论证（guard: `unreferenced-binding-pure-init`）：
 * - 零引用 ⇒ 没有任何读取点会观察绑定的值；
 * - 零写入 / 零重复声明（Babel 把重复声明记入 `constantViolations`）⇒
 *   不改变 last-wins / Annex B 语义；
 * - 初始化器无副作用（或没有初始化器）⇒ 删除不改变求值效果；
 * - 只处理函数作用域 ⇒ 顶层 `var` / function 会创建全局属性，模块顶层
 *   绑定可能被模块链接观察，二者都跳过。
 *
 * 直接 `eval` / `with` 存在时整体拒绝，因为运行时可以按名字访问绑定。
 *
 * 每个删除 / 拒绝决定同时写入 `stats.decisions`（A0 的纯数据裁决日志）：
 * - accept 的 check 使用既有守卫名 `unreferenced-binding-pure-init`，
 *   span 是被删除节点的原始位置；
 * - reject 的 check 是守卫族，code 是既有 `refuse(code, category, reason)`
 *   的具体拒绝码（refusal ledger 的 code）；
 * - 外层函数被删除时，连带消失的内部候选绑定仍各自记录一条，使用各自
 *   span，而不是只记外层。
 */
export function runDeadBindings(
  programPath: NodePath<t.Program>,
  stats: TransformStats,
  dynamic: string | null = dynamicScopeReason(programPath)
) {
  const decisions = createDecisionContext();

  if (dynamic) {
    refuse(stats, dynamic, "meta", "动态作用域使绑定可达性不可判定");
    recordPassReject(stats, decisions, GUARD_DYNAMIC_SCOPE, dynamic);

    return;
  }

  programPath.scope.crawl();

  const scopes = new Set<Scope>([programPath.scope]);
  programPath.traverse({
    Scopable(path) {
      scopes.add(path.scope);
    },
  });

  const functions: NodePath<t.FunctionDeclaration>[] = [];
  const variables = new Map<
    NodePath<t.VariableDeclaration>,
    NodePath<t.VariableDeclarator>[]
  >();

  for (const scope of scopes) {
    if (scope.path.isProgram()) {
      refuse(
        stats,
        "program-scope",
        "bind",
        "顶层绑定可能创建全局属性 / 模块导出"
      );
      recordPassReject(stats, decisions, GUARD_HOISTING, "program-scope");
      continue;
    }

    for (const binding of Object.values(scope.bindings)) {
      collectCandidate(binding, stats, functions, variables, decisions);
    }
  }

  const removed = new Set<NodePath>();

  functions.sort(
    (left, right) => left.getAncestry().length - right.getAncestry().length
  );

  for (const path of functions) {
    // 祖先函数已被删除时，这个候选绑定随子树一起消失；仍按自身 span
    // 记录 accept，避免只留下外层函数的记录。
    if (path.findParent((parent) => removed.has(parent))) {
      recordAccept(stats, path.node, decisions);
      continue;
    }

    if (!isAlive(path)) {
      continue;
    }

    // 删除函数声明后，紧随其后的字符串语句可能被提升为 directive。
    if (removalPromotesDirective(path)) {
      refuse(
        stats,
        "directive-promotion",
        "control",
        "删除函数声明会把后续字符串提升为 directive"
      );
      recordReject(
        stats,
        path.node,
        decisions,
        GUARD_DIRECTIVE_PROLOGUE,
        "directive-promotion"
      );
      continue;
    }

    const node = path.node;

    path.remove();
    removed.add(path);
    stats.deadBindingRemoval++;
    recordAccept(stats, node, decisions);
  }

  for (const [declarationPath, declarators] of variables) {
    // 外层函数已删除时，内部声明整体随子树消失；逐 declarator 记录。
    if (declarationPath.findParent((parent) => removed.has(parent))) {
      for (const declaratorPath of declarators) {
        recordAccept(stats, declaratorPath.node, decisions);
      }
      continue;
    }

    if (!isAlive(declarationPath)) {
      continue;
    }

    const allDead =
      declarators.length === declarationPath.node.declarations.length;

    if (allDead) {
      // 删除整条声明后，紧随其后的字符串语句可能被提升为 directive。
      if (removalPromotesDirective(declarationPath)) {
        refuse(
          stats,
          "directive-promotion",
          "control",
          "删除声明会把后续字符串提升为 directive"
        );
        recordReject(
          stats,
          declarationPath.node,
          decisions,
          GUARD_DIRECTIVE_PROLOGUE,
          "directive-promotion"
        );
        continue;
      }

      const nodes = declarators.map((declaratorPath) => declaratorPath.node);

      removeStatementOrEmpty(declarationPath);
      removed.add(declarationPath);
      stats.deadBindingRemoval += declarators.length;

      // 整条声明被删除时，每个 declarator 仍是独立的删除对象。
      for (const node of nodes) {
        recordAccept(stats, node, decisions);
      }
      continue;
    }

    for (const declaratorPath of declarators) {
      if (!isAlive(declaratorPath)) {
        continue;
      }

      const node = declaratorPath.node;

      declaratorPath.remove();
      removed.add(declaratorPath);
      stats.deadBindingRemoval++;
      recordAccept(stats, node, decisions);
    }
  }
}

/**
 * 结构删除 pass 的独立包装；重建流水线使用合并后的单一 pass，这里保留
 * 以便单独测试。
 */
export function removeDeadBindings(stats: TransformStats) {
  return {
    name: "rebuild-dead-bindings",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runDeadBindings(programPath, stats);
        },
      },
    },
  };
}

function collectCandidate(
  binding: Binding,
  stats: TransformStats,
  functions: NodePath<t.FunctionDeclaration>[],
  variables: Map<
    NodePath<t.VariableDeclaration>,
    NodePath<t.VariableDeclarator>[]
  >,
  decisions: DecisionContext
) {
  if (!isDeadBinding(binding)) {
    return;
  }

  if (!["var", "let", "const", "hoisted"].includes(binding.kind)) {
    return;
  }

  const { path } = binding;

  if (!isAlive(path)) {
    return;
  }

  const declarationPath = path.parentPath;

  if (!declarationPath) {
    return;
  }

  if (path.isFunctionDeclaration()) {
    if (!isDirectFunctionBody(path)) {
      refuse(
        stats,
        "annex-b-function",
        "bind",
        "块级 / 单语句位置的函数声明具有 Annex B 语义"
      );
      recordReject(
        stats,
        path.node,
        decisions,
        GUARD_HOISTING,
        "annex-b-function"
      );

      return;
    }

    functions.push(path);

    return;
  }

  if (path.isClassDeclaration()) {
    refuse(
      stats,
      "class-declaration",
      "bind",
      "类声明求值可能带静态块 / 计算键"
    );
    recordReject(
      stats,
      path.node,
      decisions,
      GUARD_OBSERVABLE_WRITE,
      "class-declaration"
    );

    return;
  }

  if (!path.isVariableDeclarator()) {
    return;
  }

  if (!declarationPath.isVariableDeclaration()) {
    return;
  }

  if (isResourceDeclaration(declarationPath.node)) {
    refuse(
      stats,
      "resource-declaration",
      "observable-write",
      "资源声明离开作用域时会隐式 dispose，不能删除"
    );
    recordReject(
      stats,
      path.node,
      decisions,
      GUARD_OBSERVABLE_WRITE,
      "resource-declaration"
    );

    return;
  }

  // 解构声明会在初始化时触发 getter / 迭代器协议，不能按“纯对象字面量”
  // 处理；这里的保守拒绝是 fail-closed 的一部分。
  if (!t.isIdentifier(path.node.id)) {
    refuse(
      stats,
      "destructuring-declaration",
      "read",
      "解构初始化可能触发 getter / 迭代器"
    );
    recordReject(
      stats,
      path.node,
      decisions,
      GUARD_OBSERVABLE_WRITE,
      "destructuring-declaration"
    );

    return;
  }

  if (isForHead(declarationPath)) {
    refuse(stats, "for-head-binding", "bind", "for 头部的声明不能独立删除");
    recordReject(
      stats,
      path.node,
      decisions,
      GUARD_HOISTING,
      "for-head-binding"
    );

    return;
  }

  const { init } = path.node;

  if (
    init &&
    (!isPureExpression(init, path.get("init")) ||
      hasObservableGlobalTypeof(init, path.scope, findProgramPath(path)))
  ) {
    refuse(
      stats,
      "effectful-initializer",
      "call",
      "初始化器可能有副作用，不能删除"
    );
    recordReject(
      stats,
      path.node,
      decisions,
      GUARD_EFFECT_NONE,
      "effectful-initializer"
    );

    return;
  }

  const group = variables.get(declarationPath) ?? [];
  group.push(path);
  variables.set(declarationPath, group);
}

function isForHead(declarationPath: NodePath) {
  const parent = declarationPath.parentPath;

  return Boolean(
    parent &&
    (parent.isForStatement() ||
      parent.isForInStatement() ||
      parent.isForOfStatement())
  );
}

/**
 * 一次 pass 运行的裁决上下文：确定性 ordinal + 节点去重。
 *
 * Babel 会为某些声明（例如 class 声明）在内层 / 外层作用域创建同一个
 * `binding.path`；同一节点只应产生一条裁决，否则同一 span 会出现不同
 * ordinal 的重复记录。
 */
function createDecisionContext() {
  let next = 0;
  const nodes = new WeakSet<t.Node>();

  return {
    next() {
      return next++;
    },
    seen(node: t.Node | null | undefined) {
      if (!node) {
        return false;
      }

      if (nodes.has(node)) {
        return true;
      }

      nodes.add(node);

      return false;
    },
  };
}

function recordAccept(
  stats: TransformStats,
  node: t.Node | null | undefined,
  decisions: DecisionContext
) {
  if (decisions.seen(node)) {
    return;
  }

  recordDecision(
    stats,
    bindingDecision(node, decisions.next(), {
      verdict: "accept",
      check: ACCEPT_CHECK,
      code: null,
    })
  );
}

function recordReject(
  stats: TransformStats,
  node: t.Node | null | undefined,
  decisions: DecisionContext,
  check: string,
  code: string
) {
  if (decisions.seen(node)) {
    return;
  }

  recordDecision(
    stats,
    bindingDecision(node, decisions.next(), {
      verdict: "reject",
      check,
      code,
    })
  );
}

/**
 * 整 pass 级别的拒绝没有具体绑定可锚定：固定使用 `Program` + null span，
 * 与 pureStatements / deadBranches 的 pass 级 anchor 保持一致，避免 Program
 * span 随中间源码变化而在固定点轮次间产生重复 anchor。
 */
function recordPassReject(
  stats: TransformStats,
  decisions: DecisionContext,
  check: string,
  code: string
) {
  recordDecision(stats, {
    pass: PASS,
    kind: KIND,
    nodeType: "Program",
    start: null,
    end: null,
    path: "Program",
    ordinal: decisions.next(),
    verdict: "reject",
    check,
    code,
  });
}

/**
 * 构造一条纯数据裁决。span 缺失时用 `nodeType@ordinal` 作为稳定 path，
 * 满足 A0「无 span 时必须有 path」的约束；不写入任何 AST / NodePath。
 */
function bindingDecision(
  node: t.Node | null | undefined,
  ordinal: number,
  fields: DecisionFields
) {
  const nodeType = node?.type ?? "Unknown";
  const start =
    node &&
    typeof node.start === "number" &&
    Number.isInteger(node.start) &&
    node.start >= 0
      ? node.start
      : null;
  const end =
    start !== null &&
    node &&
    typeof node.end === "number" &&
    Number.isInteger(node.end) &&
    node.end >= start
      ? node.end
      : null;
  const anchor =
    start !== null && end !== null
      ? { start, end }
      : { start: null, end: null, path: `${nodeType}@${ordinal}` };

  return {
    pass: PASS,
    kind: KIND,
    nodeType,
    ...anchor,
    ordinal,
    ...fields,
  };
}
