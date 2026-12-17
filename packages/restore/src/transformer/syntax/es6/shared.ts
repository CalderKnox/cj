import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { GLOBAL_MEMBER_WILDCARD } from "@cj/core/utils/globals.js";
import { isGlobalBindingWritableByDynamicCode } from "@cj/core/utils/scope.js";

import type {
  DecisionInput,
  DecisionVerdict,
  JsonObject,
} from "../../../model/decision.js";
import { recordDecision } from "../../../model/stats.js";
import type { TransformStats } from "../../../model/stats.js";
import { decisionPath } from "../../analysis/indirect-shared.js";
import { collectInlineDynamicScope } from "../../inline/program-facts.js";
import type { InlineDynamicScope } from "../../inline/program-facts.js";

/** ES6+ 语法还原在一轮 pass 内共享的上下文。 */
export interface Es6Context {
  stats: TransformStats;
  programPath: NodePath<t.Program>;
  nextOrdinal: () => number;
}

/** 写入裁决的纯数据候选（nodeType / span / 稳定 path）。 */
export interface Es6Candidate {
  nodeType: string;
  start: number | null;
  end: number | null;
  path: string;
}

interface Es6DecisionFields {
  kind: string;
  verdict: DecisionVerdict;
  check: string;
  code: string | null;
  evidence?: JsonObject;
}

/**
 * ES6+ syntax recovery 的共享决策与守卫辅助。
 *
 * 这里只放无状态、无类别的部分：常量、context、decision 记录与 fail-closed
 * 应用包装。类别实现位于同目录的独立子模块，按 `index.js` 固定顺序执行。
 */

export const PASS = "es6Syntax";

export const KIND_VAR = "modernize-binding";
export const KIND_ARROW = "arrow-function";
export const KIND_TEMPLATE = "template-literal";
export const KIND_DESTRUCTURE = "destructure";
export const KIND_SHORTHAND = "shorthand-property";
export const KIND_OPTIONAL = "optional-chain";
export const KIND_NULLISH = "nullish-coalescing";
export const KIND_PASS = "es6-syntax";

export const GUARD_ANALYSIS = "analysis";
export const CODE_ANALYSIS_THREW = "analysis-threw";
export const CODE_APPLY_THREW = "apply-threw";

/**
 * 创建 cross-category context。ordinal 在所有类别间单调递增，保证同一输入
 * 下 anchor 顺序稳定。
 *
 */
export function createContext(
  stats: TransformStats,
  programPath: NodePath<t.Program>
) {
  let ordinal = 0;

  const context: Es6Context = {
    stats,
    programPath,
    nextOrdinal() {
      const value = ordinal;
      ordinal += 1;
      return value;
    },
  };

  return context;
}

/** 类别之间刷新绑定信息；不修改 AST。 */
export function crawl(programPath: NodePath<t.Program>) {
  programPath.scope?.crawl();
}

/** Program 级裁决候选：无 span 时使用稳定路径。 */
export function programCandidate() {
  return { nodeType: "Program", start: null, end: null, path: "Program" };
}

/** 把 NodePath 转换为纯数据候选（nodeType / span / 稳定 path）。 */
export function candidateFromPath(path: NodePath | null | undefined) {
  const node = path?.node;
  const start = node?.start;
  const end = node?.end;

  return {
    nodeType: node?.type ?? "Unknown",
    start: typeof start === "number" && Number.isInteger(start) ? start : null,
    end: typeof end === "number" && Number.isInteger(end) ? end : null,
    path: path?.node ? decisionPath(path) : "Program",
  };
}

/**
 * 记录一条纯数据裁决。span 缺失时用稳定 path；绝不写入 AST。
 *
 */
export function recordVerdict(
  context: Es6Context,
  candidate: Es6Candidate,
  decision: Es6DecisionFields
) {
  const hasSpan =
    Number.isInteger(candidate.start) && Number.isInteger(candidate.end);

  const input: DecisionInput = {
    pass: PASS,
    kind: decision.kind,
    nodeType: candidate.nodeType,
    start: hasSpan ? candidate.start : null,
    end: hasSpan ? candidate.end : null,
    ...(hasSpan ? {} : { path: candidate.path || "Program" }),
    ordinal: context.nextOrdinal(),
    verdict: decision.verdict,
    check: decision.check,
    code: decision.code,
    ...(decision.evidence ? { evidence: decision.evidence } : {}),
  };

  recordDecision(context.stats, input);
}

/** 构造统一的守卫失败结果 `{ ok: false, check, code }`。 */
export function fail(check: string, code: string) {
  return { ok: false as const, check, code };
}

/**
 * 执行一次可能失败的 AST 修改。修改抛错时报告 `false`，由调用方保持原样并
 * 记 reject，保证 fail-closed。
 */
export function applySafely(apply: () => void) {
  try {
    apply();
    return true;
  } catch {
    return false;
  }
}

/** 路径是否位于给定祖先节点内（按 NodePath 父子链，不依赖 span）。 */
export function isPathInside(
  path: NodePath | null | undefined,
  ancestorNode: t.Node | null | undefined
) {
  if (!path || !ancestorNode) {
    return false;
  }

  let current: NodePath | null = path ?? null;

  while (current?.node) {
    if (current.node === ancestorNode) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

/** 读取成员表达式的静态属性名；无法静态确定时返回 null。 */
export function staticMemberName(
  member: t.MemberExpression | null | undefined
) {
  if (!member) {
    return null;
  }

  if (!member.computed && t.isIdentifier(member.property)) {
    return member.property.name;
  }

  if (member.computed && t.isStringLiteral(member.property)) {
    return member.property.value;
  }

  return null;
}

/**
 * 参数列表是否包含重复的绑定名。
 *
 * 非严格模式下的普通函数表达式允许 `function (a, a) {}`，但箭头函数与对象
 * 方法简写都要求唯一形参名；直接改写会产生语法错误。
 */
export function hasDuplicateParameterNames(params: readonly t.Node[]) {
  const seen = new Set<string>();

  for (const param of params) {
    for (const name of Object.keys(t.getBindingIdentifiers(param))) {
      if (seen.has(name)) {
        return true;
      }

      seen.add(name);
    }
  }

  return false;
}

/**
 * 脚本顶层 `var` / 函数声明绑定同时是全局对象属性；通过全局对象的成员写入
 * 可能绕过局部数据流改写绑定值。与 `isGlobalObjectAliasRisk` 使用同一判定
 * 口径，供没有读取点 `NodePath` 的绑定级分析复用。
 */
export function isProgramBindingGlobalAliasRisk(
  programPath: NodePath<t.Program>,
  binding: Binding | null | undefined,
  memberWrites: ReadonlySet<string>,
  dynamicScope: InlineDynamicScope = collectInlineDynamicScope(programPath)
) {
  if (!binding) {
    return false;
  }

  if (programPath.node.sourceType === "module") {
    return false;
  }

  if (!binding.scope?.path?.isProgram?.()) {
    return false;
  }

  // 间接 eval / Function 构造器可改写脚本作用域的 var / let / hoisted 绑定，
  // 不经过任何语法级成员写入，静态成员写集合看不到这类别名改写。
  if (isGlobalBindingWritableByDynamicCode(binding, dynamicScope)) {
    return true;
  }

  if (!memberWrites?.size) {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const name = binding.identifier?.name;

  return (
    typeof name === "string" &&
    (memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD))
  );
}
