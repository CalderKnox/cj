import * as t from "@babel/types";

import { recordDecision } from "../../../model/stats.js";
import { decisionPath } from "../../analysis/indirect-shared.js";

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
 * @param {ReturnType<typeof import("../../../model/stats.js").createStats>} stats
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {{ stats: object, programPath: import("@babel/traverse").NodePath, nextOrdinal: () => number }}
 */
export function createContext(stats, programPath) {
  let ordinal = 0;

  return {
    stats,
    programPath,
    nextOrdinal() {
      const value = ordinal;
      ordinal += 1;
      return value;
    },
  };
}

/** 类别之间刷新绑定信息；不修改 AST。 */
export function crawl(programPath) {
  programPath.scope?.crawl();
}

/** Program 级裁决候选：无 span 时使用稳定路径。 */
export function programCandidate() {
  return { nodeType: "Program", start: null, end: null, path: "Program" };
}

/** 把 NodePath 转换为纯数据候选（nodeType / span / 稳定 path）。 */
export function candidateFromPath(path) {
  const node = path?.node;

  return {
    nodeType: node?.type ?? "Unknown",
    start: Number.isInteger(node?.start) ? node.start : null,
    end: Number.isInteger(node?.end) ? node.end : null,
    path: path?.node ? decisionPath(path) : "Program",
  };
}

/**
 * 记录一条纯数据裁决。span 缺失时用稳定 path；绝不写入 AST。
 *
 * @param {ReturnType<typeof createContext>} context
 * @param {{ nodeType: string, start: number | null, end: number | null, path: string }} candidate
 * @param {{ kind: string, verdict: "accept" | "reject", check: string, code: string | null, evidence?: object }} decision
 */
export function recordVerdict(context, candidate, decision) {
  const hasSpan =
    Number.isInteger(candidate.start) && Number.isInteger(candidate.end);

  recordDecision(context.stats, {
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
  });
}

/** 构造统一的守卫失败结果 `{ ok: false, check, code }`。 */
export function fail(check, code) {
  return { ok: false, check, code };
}

/**
 * 执行一次可能失败的 AST 修改。修改抛错时报告 `false`，由调用方保持原样并
 * 记 reject，保证 fail-closed。
 */
export function applySafely(apply) {
  try {
    apply();
    return true;
  } catch {
    return false;
  }
}

/** 路径是否位于给定祖先节点内（按 NodePath 父子链，不依赖 span）。 */
export function isPathInside(path, ancestorNode) {
  if (!path || !ancestorNode) {
    return false;
  }

  let current = path;

  while (current?.node) {
    if (current.node === ancestorNode) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

/** 读取成员表达式的静态属性名；无法静态确定时返回 null。 */
export function staticMemberName(member) {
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
