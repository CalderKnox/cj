import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import { createStats } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { collectCandidates } from "./candidates.js";
import {
  CODE_APPLY_FAILED,
  CODE_GUARD_THREW,
  GUARD_GUARD,
  PLUGIN_NAME,
} from "./constants.js";
import { recordAccept, recordReject } from "./decisions.js";
import { applyCandidate } from "./emit.js";
import { evaluateCandidate } from "./evaluate.js";

/**
 * Class reconstruction pass（Phase 3 / P3-H，窄子集）。
 *
 * 只恢复「构造函数 + 原型方法」这一种 ES5 形态：
 *
 *   function Foo(a, b) { this.a = a; }
 *   Foo.prototype.m = function (x) { return this.a + x; };
 *
 * 恢复为：
 *
 *   class Foo {
 *     constructor(a, b) { this.a = a; }
 *     m(x) { return this.a + x; }
 *   }
 *
 * 为什么必须窄
 * ------------
 * 验证器不观测 prototype / 构造器身份、属性描述符、非枚举属性与
 * accessor；函数 `name` / `length` 也只在跨序列化边界时部分可见。因此
 * 「运行时等价」不能成为接受条件：合法重构也会改变身份 / 描述符。本
 * pass 用**强制静态守卫**证明这些观测面没有被使用，任一不满足即
 * fail-closed 拒绝。
 *
 * 实现拆分
 * --------
 * - `candidates.js`：候选发现与方法赋值形态；
 * - `strict-guards.js`：sloppy → strict 的语义差异守卫；
 * - `prototype-guards.js`：prototype 身份 / 逃逸 / 构造器引用；
 * - `observations.js`：描述符 / 枚举 / name-length / 方法逃逸盲区；
 * - `emit.js`：class 节点构造与 AST 替换；
 * - `decisions.js`：纯 JSON 裁决；
 * - `evaluate.js`：单个候选的守卫编排；
 * - `constants.js`：稳定 check / code 与观测面名称。
 *
 * 契约
 * ----
 * - 未命中候选时输出逐字节不变；拒绝时候选保持原样。
 * - 每个候选恰好记录一条 A0 裁决（accept 或 reject），`pass` 固定为
 *   `classReconstruction`，`check` 是守卫族，`code` 是稳定拒绝码。
 * - 裁决是纯 JSON：不写入 AST / NodePath / 函数等非数据值。
 *
 * 本 pass 由 `rebuild.js` 的 `REBUILD_PASSES` 注册。
 */

/**
 * 构造 pass。
 *
 */
export function classReconstructionPass({
  stats,
}: { stats?: TransformStats } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: PLUGIN_NAME,
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runClassReconstruction(programPath, decisionStats);
        },
      },
    },
  };
}

/**
 * 在 Program 路径上运行 pass。拆出独立函数便于直接测试。
 *
 */
export function runClassReconstruction(
  programPath: NodePath<t.Program>,
  stats: TransformStats
) {
  if (!programPath?.node) {
    return;
  }

  programPath.scope?.crawl();

  const candidates = collectCandidates(programPath);

  // 内层候选先处理，避免外层替换后内层 NodePath 失效。
  candidates.sort(
    (left, right) =>
      right.depth - left.depth ||
      (left.start ?? -1) - (right.start ?? -1) ||
      left.ordinal - right.ordinal
  );

  for (const candidate of candidates) {
    if (!isAlive(candidate.fnPath)) {
      continue;
    }

    let evaluation: ReturnType<typeof evaluateCandidate>;

    try {
      evaluation = evaluateCandidate(programPath, candidate);
    } catch {
      recordReject(stats, candidate, {
        check: GUARD_GUARD,
        code: CODE_GUARD_THREW,
      });

      continue;
    }

    if (!evaluation.ok) {
      recordReject(stats, candidate, evaluation);
      continue;
    }

    try {
      applyCandidate(candidate, evaluation);
    } catch {
      recordReject(stats, candidate, {
        check: GUARD_GUARD,
        code: CODE_APPLY_FAILED,
      });

      continue;
    }

    recordAccept(stats, candidate, evaluation.methodCount);
  }
}

// 供测试与后续接线复用的稳定常量（公共导出保持与原单文件版本一致）。
export {
  ACCEPT_CHECK,
  CODE_ACCESSOR,
  CODE_ARGUMENTS,
  CODE_BINDING_REASSIGNED,
  CODE_BLOCK_FUNCTION,
  CODE_BLOCK_SCOPE,
  CODE_CALL_APPLY_BIND,
  CODE_CALL_WITHOUT_NEW,
  CODE_COMPUTED_KEY,
  CODE_CONSTRUCTOR_ESCAPE,
  CODE_DELETE_IDENTIFIER,
  CODE_DELETE_MEMBER,
  CODE_DESCRIPTOR_OBSERVATION,
  CODE_DESCRIPTOR_WRITE,
  CODE_DUPLICATE_METHOD,
  CODE_DUPLICATE_DECLARATION,
  CODE_DUPLICATE_PARAMETERS,
  CODE_DYNAMIC_MEMBER,
  CODE_ENUMERABLE_OBSERVATION,
  CODE_EVAL,
  CODE_INSTANCEOF,
  CODE_LEGACY_OCTAL,
  CODE_METHOD_ESCAPE,
  CODE_NAMED_METHOD,
  CODE_NESTED_THIS,
  CODE_NAME_LENGTH,
  CODE_NEW_TARGET,
  CODE_NON_CONTIGUOUS_METHODS,
  CODE_NOT_FIRST_STATEMENT,
  CODE_PARAMETERS,
  CODE_PRIVATE_FIELD,
  CODE_PROGRAM_SCOPE,
  CODE_PROTOTYPE_ESCAPED,
  CODE_PROTOTYPE_REFLECTION,
  CODE_PROTOTYPE_REPLACED,
  CODE_RESERVED_METHOD,
  CODE_RESERVED_IDENTIFIER,
  CODE_STATIC_MEMBER,
  CODE_UNDECLARED_ASSIGNMENT,
  CODE_UNSUPPORTED_CONSTRUCTOR,
  CODE_UNSUPPORTED_METHOD,
  CODE_WITH_STATEMENT,
  KIND,
  PASS,
  PLUGIN_NAME,
} from "./constants.js";
