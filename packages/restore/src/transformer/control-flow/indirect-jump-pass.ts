import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import { createStats } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { recordVerdict } from "../analysis/indirect-shared.js";
import { isStringLiteralExpression } from "../statement/directive.js";
import { replaceStatementWithStatements } from "../statement/statement.js";
import { resolveIndirectJump } from "./indirect-jump.js";
import type { JumpFacts, LoopNode } from "./indirect-jump/guards.js";
import type { IndirectJumpResolution } from "./indirect-jump/index.js";

/**
 * 间接跳转接入 pass（Phase 2 / P2-F；P2-G 起由 `rebuildBundle()` 注册）。
 *
 * 把 P2-B 的 `resolveIndirectJump` 接到一个独立的 control-flow pass：
 * - 在 `Program.exit` 遍历候选 `WhileStatement` / `ForStatement`；
 * - 解析成功时用 `target.statements` 替换循环；
 * - 解析失败时保持原结构；
 * - 每个候选都记一条 A0 裁决，绝不静默跳过。
 *
 * 说明（契约）：
 * - 决策是纯数据：只使用 resolver 的 `evidence` / `reason` / `variant`，
 *   绝不把 AST / NodePath 写进 decision（`target.statements` 只在替换时使用）。
 * - anchor 使用循环**原始** span 加遍历顺序 ordinal；span 缺失时退回稳定
 *   NodePath 字符串。
 * - `check` 是守卫族，`code` 是具体拒绝码（resolver 的 `evidence.code`），
 *   与 `docs/indirect-jump-call-plan.md` §5.2 / P2-C expected 对齐。
 * - 应用层额外守卫：把替换结果放进 Program / 函数体的 directive prologue
 *   会产生新的 directive 时拒绝（`check: directive-prologue`、
 *   `code: directive-position`）。
 * - resolver 抛异常时 fail-closed：保持原结构并记
 *   `check: resolver`、`code: resolver-threw`，避免一个实现缺陷破坏整趟变换。
 *
 * 本文件不修改 `indirect-jump.js` 的公共接口；注册顺序由
 * `src/restore/rebuild.js` 的 transform pipeline 决定。
 */

const PASS = "indirectJump";
const KIND = "resolve-jump";
const PLUGIN_NAME = "resolve-indirect-jumps";

/** A2 §5.2：跳转解析成功的守卫族。 */
const ACCEPT_CHECK = "unique-table-and-state";

/** A2 §4.3 / P2-C：入口经表投影时，accept 记录该 code。 */
const ENTRY_PROJECTED = "entry-projected";

const GUARD_RESOLVER = "resolver";
const CODE_RESOLVER_THREW = "resolver-threw";

const GUARD_DIRECTIVE = "directive-prologue";
const CODE_DIRECTIVE_POSITION = "directive-position";

/**
 * reason -> 守卫族（A2 §5.2 / P2-C expected）。
 * 具体 reject code 仍取 resolver 的 `evidence.code`。
 */
const GUARD_BY_REASON: Readonly<Record<string, string>> = Object.freeze({
  "mutable-binding": "immutable-binding",
  "call-apply-bind": "no-call-apply-bind",
  recursion: "acyclic-resolution",
  "dynamic-write": "no-dynamic-write",
  "identity-escape": "no-identity-escape",
  "getter-or-proxy": "no-accessor-or-proxy",
  "multiple-reaching-definitions": "unique-reaching-definition",
  "side-effectful-key": "static-selector",
  uninitialized: "entry-provable",
  budget: "within-budget",
  "dynamic-scope": "dynamic-scope-clean",
  "unsupported-shape": "supported-shape",
});

/**
 * 图形态的 code 不属于 `unsupported-shape` 的通用守卫族，单独映射到
 * `supported-graph`（A2 §5.2 / P2-C `refuse-fallthrough` 的 expected）。
 */
const GUARD_BY_CODE: Readonly<Record<string, string>> = Object.freeze({
  fallthrough: "supported-graph",
  "unsupported-graph": "supported-graph",
  "dropped-var": "supported-graph",
});

interface LoopCandidate {
  loopPath: NodePath<LoopNode>;
  nodeType: string;
  start: number | null;
  end: number | null;
  ordinal: number;
}

/** 构造间接跳转 pass。 */
export function indirectJumpPass({
  stats,
  sourceHash,
}: { stats?: TransformStats; sourceHash?: string } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: PLUGIN_NAME,
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runIndirectJumpPass(programPath, decisionStats, { sourceHash });
        },
      },
    },
  };
}

/**
 * 在给定 Program 路径上运行 pass。拆出独立函数便于直接测试。
 */
export function runIndirectJumpPass(
  programPath: NodePath<t.Program>,
  stats: TransformStats,
  { sourceHash }: { sourceHash?: string } = {}
) {
  if (!programPath?.node) {
    return;
  }

  // 前置 Program.exit pass 可能已替换节点；刷新绑定后再解析。
  programPath.scope.crawl();

  const taint = collectGlobalTaint(programPath);
  const memberWrites = collectGlobalMemberWrites(programPath);
  const facts: JumpFacts = {
    snapshotId:
      typeof sourceHash === "string" && sourceHash.length > 0
        ? `source:${sourceHash}`
        : "no-source",
    taint,
    memberWrites,
  };

  const candidates = collectCandidates(programPath);

  for (const candidate of candidates) {
    const { loopPath } = candidate;

    if (!isAlive(loopPath)) {
      continue;
    }

    let result: IndirectJumpResolution;

    try {
      result = resolveIndirectJump(loopPath, facts);
    } catch {
      // fail-closed：实现缺陷不得破坏整趟变换，也不得静默跳过。
      recordVerdict(stats, candidate, {
        pass: PASS,
        kind: KIND,
        verdict: "reject",
        check: GUARD_RESOLVER,
        code: CODE_RESOLVER_THREW,
      });

      continue;
    }

    if (!result?.ok) {
      recordVerdict(stats, candidate, {
        pass: PASS,
        kind: KIND,
        verdict: "reject",
        check: rejectGuard(result),
        code: rejectCode(result),
        evidence: result?.evidence,
      });

      continue;
    }

    const statements = result.target?.statements;

    if (!Array.isArray(statements) || statements.length === 0) {
      // resolver 契约保证非空；防御性 fail-closed，不替换也不丢裁决。
      recordVerdict(stats, candidate, {
        pass: PASS,
        kind: KIND,
        verdict: "reject",
        check: "supported-shape",
        code: "unsupported-graph",
        evidence: result.evidence,
      });

      continue;
    }

    if (wouldIntroduceDirective(loopPath, statements)) {
      recordVerdict(stats, candidate, {
        pass: PASS,
        kind: KIND,
        verdict: "reject",
        check: GUARD_DIRECTIVE,
        code: CODE_DIRECTIVE_POSITION,
        evidence: result.evidence,
      });

      continue;
    }

    recordVerdict(stats, candidate, {
      pass: PASS,
      kind: KIND,
      verdict: "accept",
      check: ACCEPT_CHECK,
      code: acceptCode(result),
      evidence: result.evidence,
    });

    replaceStatementWithStatements(loopPath, statements);
  }
}

/**
 * 收集候选循环并固定其 anchor 信息。
 *
 * 只处理最外层候选：嵌套在另一个循环里的候选留给下一轮固定点，避免一次
 * 替换后继续操作已被移动的 NodePath。ordinal 按遍历顺序分配，保证稳定。
 */
function collectCandidates(programPath: NodePath<t.Program>) {
  const candidates: LoopCandidate[] = [];
  let ordinal = 0;

  programPath.traverse({
    "WhileStatement|ForStatement"(loopPath: NodePath<LoopNode>) {
      const position = ordinal;
      ordinal += 1;

      // 只取最外层：外层先替换，内层的原始代码已经包含在替换结果里。
      if (loopPath.findParent(isLoopPath)) {
        return;
      }

      const node = loopPath.node;
      const start = node.start;
      const end = node.end;
      const hasSpan = typeof start === "number" && typeof end === "number";

      candidates.push({
        loopPath,
        nodeType: node.type,
        start: hasSpan ? start : null,
        end: hasSpan ? end : null,
        ordinal: position,
      });
    },
  });

  return candidates;
}

function isLoopPath(path: NodePath) {
  return path.isWhileStatement() || path.isForStatement();
}

/**
 * accept 的 code：入口只能经表投影才确定时记 `entry-projected`，否则为 null。
 */
function acceptCode(result: IndirectJumpResolution) {
  return result?.evidence?.entryProjected === true ? ENTRY_PROJECTED : null;
}

/** reject 的守卫族：优先按具体 code 区分图形态，否则按 reason。 */
function rejectGuard(result: IndirectJumpResolution) {
  const code = result?.evidence?.code ?? null;

  if (code && Object.hasOwn(GUARD_BY_CODE, code)) {
    return GUARD_BY_CODE[code] ?? "supported-shape";
  }

  const reason = result?.reason;

  return (
    (reason == null ? undefined : GUARD_BY_REASON[reason]) ?? "supported-shape"
  );
}

/** reject 的 code：使用 resolver 的具体拒绝码；缺失时退回 reason。 */
function rejectCode(result: IndirectJumpResolution) {
  return result?.evidence?.code ?? result?.reason ?? null;
}

/**
 * 替换结果的首条语句是否会在 Program / 函数体的 directive prologue 里
 * 变成新的 directive。
 *
 * 条件：循环位于 Program 或函数体语句列表的有效 prologue（前面全是字符串
 * 表达式语句），且替换结果首条是字符串表达式语句。此时保持原结构。
 */
function wouldIntroduceDirective(
  loopPath: NodePath<LoopNode>,
  statements: t.Statement[]
) {
  const first = statements[0];

  if (!isStringExpressionStatement(first)) {
    return false;
  }

  if (!isEffectiveDirectiveHost(loopPath)) {
    return false;
  }

  const { parentPath } = loopPath;

  if (!parentPath?.node) {
    return false;
  }

  if (!parentPath.isProgram() && !parentPath.isBlockStatement()) {
    return false;
  }

  const body = parentPath.node.body;
  const index = body.indexOf(loopPath.node);

  if (index === -1) {
    return false;
  }

  for (let i = 0; i < index; i++) {
    const statement = body[i];

    if (!isStringExpressionStatement(statement)) {
      return false;
    }
  }

  return true;
}

function isStringExpressionStatement(node: t.Node | null | undefined) {
  return Boolean(
    node &&
    t.isExpressionStatement(node) &&
    isStringLiteralExpression(node.expression)
  );
}

/** 该循环的父列表是否是真正会生效的 directive prologue 宿主。 */
function isEffectiveDirectiveHost(loopPath: NodePath<LoopNode>) {
  const parent = loopPath.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (parent.isProgram()) {
    return true;
  }

  if (!parent.isBlockStatement()) {
    return false;
  }

  const host = parent.parentPath;

  if (!host) {
    return false;
  }

  return Boolean(host.isFunction() && host.node.body === parent.node);
}
