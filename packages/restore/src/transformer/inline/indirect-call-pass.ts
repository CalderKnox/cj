import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import { createStats } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { recordVerdict } from "../analysis/indirect-shared.js";
import { applyInline } from "./apply-inline.js";
import {
  createIndirectFacts,
  resolveIndirectCallee,
} from "./indirect-callee.js";
import type { InlineProgramFacts } from "./program-facts.js";
/**
 * 间接调用接入 pass（Phase 2 / P2-E；P2-G 起由 `rebuildBundle()` 注册）。
 *
 * 把 P2-A 的 `resolveIndirectCallee` 接到一个独立的 inline pass：
 * - 在 `Program.exit` 建立一次 `IndirectFacts`，遍历候选 `CallExpression`；
 * - 候选限定为**间接** callee：成员表达式（根对象在本地有绑定），或指向
 *   本地别名的标识符（`const k = fn`）。直接本地函数调用留给现有的
 *   `inline-simple-functions`，不在本 pass 范围；
 * - resolver `ok` 时复用现有 inline 机制（`identity-call-through` /
 *   `isPureSmallExpression` / `substituteExpression` /
 *   `simplifyInlinedExpression`）完成单一 return / call-through 内联；
 * - resolver `ok:false` 或应用层守卫失败时保持原样；
 * - 每个候选都记一条 A0 裁决，绝不静默跳过。
 *
 * 契约：
 * - 决策是纯数据：只使用 resolver 的 `evidence` / `reason` 与纯标量，
 *   绝不把 AST / NodePath 写进 decision（`targetPath` 只在替换时使用）。
 * - anchor 使用 CallExpression **原始** span 加候选顺序 ordinal；span 缺失
 *   时退回稳定 NodePath 字符串。
 * - `check` 是守卫族，`code` 是具体拒绝码（resolver 的 `evidence.code`），
 *   与 `docs/indirect-jump-call-plan.md` §5.2 / P2-C expected 对齐。
 * - 应用层守卫（`validateFreeReferences` / `canReplaceWithStringLiteral`）
 *   必须在替换前执行；resolver 只回答“可还原”，不替代应用层裁决。
 * - resolver 抛异常时 fail-closed：保持原样并记 `check: resolver`、
 *   `code: resolver-threw`。
 *
 * 本文件不修改 `indirect-callee.js` 的公共接口；注册顺序由
 * `src/restore/rebuild.js` 的 transform pipeline 决定。
 */

const PASS = "indirectCall";
const KIND = "inline-indirect-call";
const PLUGIN_NAME = "inline-indirect-calls";

/** A2 §5.2：成员表方法解析成功的守卫族。 */
const ACCEPT_CHECK_MEMBER = "read-only-table";

/** A2 §5.2：直接标识符 / 别名解析成功的守卫族。 */
const ACCEPT_CHECK_IDENTIFIER = "callee-resolved";

/**
 * A2 §4.2 / P2-G accept code 映射（只依赖 resolver 的纯数据 evidence）：
 * - object-pool + string 键 → null（静态字符串键不额外标记）；
 * - object-pool + number 键 → `constant-key`；
 * - array-table → null；
 * - factory-table → `factory-table`；
 * - alias-table → null；
 * - 直接标识符 / 别名 callee → null。
 */
const CODE_CONSTANT_KEY = "constant-key";
const CODE_FACTORY_TABLE = "factory-table";

const GUARD_RESOLVER = "resolver";
const CODE_RESOLVER_THREW = "resolver-threw";

const GUARD_DIRECTIVE = "directive-position";
const CODE_DIRECTIVE = "directive-position";

/**
 * reason -> 守卫族（A2 §5.2 / P2-C expected）。
 * 具体 reject code 仍取 resolver 的 `evidence.code`。
 */
const GUARD_BY_REASON: Readonly<Record<string, string>> = Object.freeze({
  "multiple-reaching-definitions": "unique-reaching-definition",
  "mutable-binding": "immutable-binding",
  "getter-or-proxy": "no-accessor-or-proxy",
  "call-apply-bind": "call-only-references",
  "this-sensitive": "this-insensitive",
  "identity-escape": "no-identity-escape",
  budget: "within-budget",
  "dynamic-scope": "dynamic-scope-clean",
  "unsupported-shape": "supported-shape",
  "impure-argument": "argument-purity",
  uninitialized: "initialization-order",
  "non-function": "supported-shape",
});

/**
 * 例外：参数形态的 `unsupported-shape` / `impure-argument` 属于
 * argument-purity；directive 位置的拒绝属于 directive-position。
 * `uninitialized` / `budget` 即使发生在实参上，仍按 reason 归族
 * （P2-C：refuse-uninitialized -> initialization-order）。
 */
const GUARD_BY_STAGE: Readonly<Record<string, string>> = Object.freeze({
  arguments: "argument-purity",
  directive: GUARD_DIRECTIVE,
});

const ARGUMENT_STAGE_REASONS = new Set([
  "unsupported-shape",
  "impure-argument",
]);

interface IndirectCallCandidate {
  readonly callPath: NodePath<t.CallExpression>;
  readonly nodeType: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly ordinal: number;
}

type IndirectCalleeResult = ReturnType<typeof resolveIndirectCallee>;

interface CalleeEvidence {
  readonly calleeKind?: string;
  readonly tableKind?: string | null;
  readonly keyType?: string | null;
  readonly code?: string | null;
  readonly stage?: string;
}

/** 构造间接调用 pass。 */
export function indirectCallPass({
  stats,
  sourceHash,
}: { stats?: TransformStats; sourceHash?: string } = {}) {
  const decisionStats = stats ?? createStats();

  // 只返回 Babel 认可的插件字段；Babel 8 会拒绝未知的 `stats` 属性。
  // 调用方持有传入的 `stats` 引用，无需从插件对象读取。
  return {
    name: PLUGIN_NAME,
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runIndirectCallPass(programPath, decisionStats, { sourceHash });
        },
      },
    },
  };
}

/**
 * 在给定 Program 路径上运行 pass。拆出独立函数便于直接测试。
 */
export function runIndirectCallPass(
  programPath: NodePath<t.Program>,
  stats: TransformStats,
  { sourceHash }: { sourceHash?: string } = {}
) {
  if (!programPath?.node) {
    return;
  }

  // 前置 Program.exit pass 可能已替换节点；刷新绑定后再解析。
  programPath.scope?.crawl();

  const candidates = collectCandidates(programPath);

  // 没有候选时不建立 facts（全程序 taint / 常量分析并不便宜）。
  if (candidates.length === 0) {
    return;
  }

  const facts = createIndirectFacts(
    programPath,
    typeof sourceHash === "string" && sourceHash.length > 0
      ? { sourceHash }
      : {}
  );
  const inlineFacts: InlineProgramFacts = {
    dynamicScope: {
      hasDirectEval: facts.taint.hasDirectEval,
      hasDynamicCode: facts.taint.hasDynamicCode,
      hasWith: facts.taint.hasWith,
    },
    memberWrites: facts.memberWrites,
  };

  // 内层优先：与 `inline-simple-functions` 的 exit 遍历一致，并避免外层
  // 替换后内层路径失效。ordinal 仍按源码顺序固定。
  candidates.sort(
    (left, right) =>
      (right.start ?? -1) - (left.start ?? -1) || left.ordinal - right.ordinal
  );

  for (const candidate of candidates) {
    if (!isAlive(candidate.callPath)) {
      continue;
    }

    let result: IndirectCalleeResult;

    try {
      result = resolveIndirectCallee(candidate.callPath.get("callee"), facts);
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

    const applied = applyInline(candidate.callPath, result, {
      facts: inlineFacts,
    });

    if (!applied.ok) {
      recordVerdict(stats, candidate, {
        pass: PASS,
        kind: KIND,
        verdict: "reject",
        check: applied.check,
        code: applied.code,
        evidence: result.evidence,
      });

      continue;
    }

    recordVerdict(stats, candidate, {
      pass: PASS,
      kind: KIND,
      verdict: "accept",
      check: acceptCheck(result),
      code: acceptCode(result),
      evidence: result.evidence,
    });

    candidate.callPath.replaceWith(applied.replacement);
  }
}

/**
 * 收集间接调用候选并固定其 anchor 信息。
 *
 * 只把“可能指向本地函数 / 函数表”的调用当作候选，避免把普通全局调用
 * （`console.log`）也写成裁决：
 * - 成员 callee：沿 `object` 链取根标识符，根必须在本地有 Binding；
 * - 标识符 callee：Binding 必须是别名（`const k = fn`），直接函数声明 /
 *   函数表达式绑定由现有 `inline-simple-functions` 处理。
 */
function collectCandidates(programPath: NodePath<t.Program>) {
  const candidates: IndirectCallCandidate[] = [];
  let ordinal = 0;

  programPath.traverse({
    CallExpression(callPath) {
      if (!isIndirectCandidate(callPath)) {
        return;
      }

      const position = ordinal;
      ordinal += 1;

      const node = callPath.node;
      const hasSpan =
        Number.isInteger(node?.start) && Number.isInteger(node?.end);

      candidates.push({
        callPath,
        nodeType: node.type,
        start: hasSpan ? (node.start ?? null) : null,
        end: hasSpan ? (node.end ?? null) : null,
        ordinal: position,
      });
    },
  });

  return candidates;
}

function isIndirectCandidate(callPath: NodePath<t.CallExpression>) {
  const calleePath = callPath.get("callee");

  if (!calleePath?.node) {
    return false;
  }

  if (calleePath.isMemberExpression()) {
    return hasLocalRootBinding(calleePath);
  }

  if (calleePath.isIdentifier()) {
    return isAliasBinding(calleePath.scope.getBinding(calleePath.node.name));
  }

  return false;
}

/** 沿 `a.b.c` 的 object 链找到根标识符，并要求它在本地有 Binding。 */
function hasLocalRootBinding(memberPath: NodePath<t.MemberExpression>) {
  let rootPath = memberPath.get("object");

  while (rootPath?.isMemberExpression()) {
    rootPath = rootPath.get("object");
  }

  return Boolean(
    rootPath?.isIdentifier() && rootPath.scope.getBinding(rootPath.node.name)
  );
}

function isAliasBinding(binding: Binding | null | undefined) {
  if (!binding?.path?.isVariableDeclarator?.()) {
    return false;
  }

  const { id } = binding.path.node;
  const name = binding.identifier?.name;

  if (!name || id.type !== "Identifier" || id.name !== name) {
    return false;
  }

  return Boolean(binding.path.get("init")?.isIdentifier?.());
}

/**
 * accept 的守卫族：表方法用 read-only-table，标识符 / 别名用 callee-resolved。
 */
function acceptCheck(result: IndirectCalleeResult) {
  return result?.evidence?.calleeKind === "member"
    ? ACCEPT_CHECK_MEMBER
    : ACCEPT_CHECK_IDENTIFIER;
}

/**
 * accept 的 code：只对 A2 §4.2 明确要求的两种表形态加标记，其余为 null。
 * 直接标识符 / 别名 callee 的 `tableKind` 为 null，自然落到 null。
 */
function acceptCode(result: IndirectCalleeResult) {
  const evidence: CalleeEvidence | undefined = result?.evidence;

  if (!evidence || evidence.calleeKind !== "member") {
    return null;
  }

  if (evidence.tableKind === "object-pool" && evidence.keyType === "number") {
    return CODE_CONSTANT_KEY;
  }

  if (evidence.tableKind === "factory-table") {
    return CODE_FACTORY_TABLE;
  }

  return null;
}

/**
 * reject 的守卫族：优先按 stage（参数 / directive），再按 code 特例，
 * 最后按 reason。
 */
function rejectGuard(result: IndirectCalleeResult) {
  const evidence: CalleeEvidence | undefined = result?.evidence;
  const stage = evidence?.stage;
  const code = evidence?.code ?? null;
  const reason = result?.reason;

  if (
    stage === "arguments" &&
    typeof reason === "string" &&
    ARGUMENT_STAGE_REASONS.has(reason)
  ) {
    return GUARD_BY_STAGE.arguments ?? "supported-shape";
  }

  if (
    typeof stage === "string" &&
    Object.hasOwn(GUARD_BY_STAGE, stage) &&
    stage !== "arguments"
  ) {
    return GUARD_BY_STAGE[stage] ?? "supported-shape";
  }

  if (code === CODE_DIRECTIVE) {
    return GUARD_DIRECTIVE;
  }

  return (
    (typeof reason === "string" ? GUARD_BY_REASON[reason] : undefined) ??
    "supported-shape"
  );
}

/** reject 的 code：使用 resolver 的具体拒绝码；缺失时退回 reason。 */
function rejectCode(result: IndirectCalleeResult) {
  const evidence: CalleeEvidence | undefined = result?.evidence;
  const code = evidence?.code;

  return typeof code === "string" ? code : (result?.reason ?? null);
}
