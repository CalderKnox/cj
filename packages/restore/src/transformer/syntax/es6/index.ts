import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { createStats } from "../../../model/stats.js";
import type { TransformStats } from "../../../model/stats.js";
import {
  collectInlineDynamicScope,
  directOrWithScopeReason,
} from "../../inline/program-facts.js";
import { runArrows } from "./arrow-functions.js";
import { runConditionalAccess } from "./conditional-access.js";
import { runDestructuring } from "./destructuring.js";
import {
  KIND_PASS,
  createContext,
  crawl,
  programCandidate,
  recordVerdict,
} from "./shared.js";
import type { Es6Context } from "./shared.js";
import { runShorthand } from "./shorthand-properties.js";
import {
  restoreTemplateLiterals,
  runTemplateLiteralPrePass,
  runTemplates,
} from "./template-literals.js";
import { runVarDeclarations } from "./var-bindings.js";

export { shorthandPrePass } from "./shorthand-properties.js";

interface Es6Options {
  stats?: TransformStats;
  sourceHash?: string;
}

/**
 * ES6+ syntax recovery pass（P3-F，受限子集）编排入口。
 *
 * 方向是「ES5 形态 → ES6+ 语法」，只在局部、非暴露、可证明等价的位置启用。
 * 本 pass **不注册**到 `rebuild.js`；注册与 pipeline 接线由 P3-J 统一完成。
 * 未命中候选（或全部候选被拒绝）时不修改 AST，因此对现有输出零变化。
 *
 * 类别顺序固定：var→let/const → 解构 → 箭头 → 模板 → 简写 → 可选链/空值
 * 合并。每类之间刷新 Babel binding 信息。
 *
 * Decision 契约（A0）：
 * - `pass` 恒为 `"es6Syntax"`；`kind` 是类别，`check` 是守卫族，`code` 是
 *   稳定的具体原因（accept 用所选语法形态，reject 用拒绝码）；
 * - anchor 使用候选节点的原始 span 与固定遍历 ordinal；span 缺失时退回稳定
 *   `decisionPath()`；
 * - decision 只包含纯 JSON 标量 / 数组，绝不写入 AST / NodePath；
 * - 动态作用域（direct eval / with）使标识符可达性不可判定：记录一条
 *   Program reject 并整体 fail-closed。
 */

/**
 * 构造 pass 插件对象（形状与 `indirectCallPass` 一致，便于 P3-J 统一注册）。
 *
 */
export function es6SyntaxPass({ stats }: Es6Options = {}) {
  const decisionStats = stats ?? createStats();
  let context: Es6Context | null = null;

  return {
    name: "es6-syntax-recovery",
    visitor: {
      Program: {
        // `buildPlugins()` 的常量折叠发生在本插件的子节点遍历之前；在
        // Program.enter 先保护 / 恢复模板候选，避免 `"a" + "b"` 被提前
        // 折成 `"ab"` 后 ES6 pass 无法命中。
        enter(programPath: NodePath<t.Program>) {
          context = createContext(decisionStats, programPath);
          runTemplateLiteralPrePass(context);
        },
        exit(programPath: NodePath<t.Program>) {
          const active = context ?? createContext(decisionStats, programPath);

          restoreTemplateLiterals(active);
          runProgramPass(active, {});
        },
      },
    },
  };
}

/**
 * 独立的模板 pre-pass。
 *
 * 注册位置应在 `buildPlugins()` **之后**（例如紧邻 `es6SyntaxPass` 之前）：
 * Babel 会先执行所有插件的 Program.enter，再遍历子节点，因此 pre-pass 的
 * Program.enter 仍然早于 `buildPlugins()` 的常量折叠；而它的 Program.exit
 * 必须晚于 `buildPlugins()` 的 Program.exit，否则刚还原的 TemplateLiteral
 * 会被 `foldLocalConstants` 等 Program.exit pass 再次折回字符串。
 *
 * `es6SyntaxPass` 内部已包含等价逻辑；若两者同时注册，标记是幂等的：
 * 第二个 pre-pass 在 Program.enter 看不到 `+` 链 / 无标记模板，Program.exit
 * 也不会重复还原或重复记录 accept。
 *
 */
export function templateLiteralPrePass({
  stats,
}: Pick<Es6Options, "stats"> = {}) {
  const decisionStats = stats ?? createStats();
  let context: Es6Context | null = null;

  return {
    name: "es6-template-literal-prepass",
    visitor: {
      Program: {
        enter(programPath: NodePath<t.Program>) {
          context = createContext(decisionStats, programPath);
          runTemplateLiteralPrePass(context);
        },
        exit(programPath: NodePath<t.Program>) {
          const active = context ?? createContext(decisionStats, programPath);

          restoreTemplateLiterals(active);
        },
      },
    },
  };
}

/**
 * 在给定 Program 路径上运行 pass。拆出独立函数便于直接测试。
 *
 * 该入口不执行模板 pre-pass 保护：直接测试 / 单趟调用时 `runTemplates`
 * 已经能在同一个 AST 上完成 `+` 链恢复，行为与拆分前一致。
 *
 */
export function runEs6SyntaxPass(
  programPath: NodePath<t.Program>,
  stats?: TransformStats,
  options: Pick<Es6Options, "sourceHash"> = {}
) {
  if (!programPath?.node) {
    return;
  }

  const context = createContext(stats ?? createStats(), programPath);

  runProgramPass(context, options);
}

function runProgramPass(
  context: Es6Context,
  options: Pick<Es6Options, "sourceHash">
) {
  const programPath = context.programPath;
  const dynamic = directOrWithScopeReason(
    collectInlineDynamicScope(programPath)
  );

  if (dynamic) {
    // 动态作用域下无法证明绑定可达性；整趟 fail-closed。
    recordVerdict(context, programCandidate(), {
      kind: KIND_PASS,
      verdict: "reject",
      check: "dynamic-scope",
      code: dynamic,
    });

    return;
  }

  // 固定顺序：先规范化绑定形态，再做不改变绑定集合的表达式 / 模式恢复。
  runVarDeclarations(context);
  crawl(programPath);
  runDestructuring(context);
  crawl(programPath);
  runArrows(context);
  crawl(programPath);
  runTemplates(context);
  crawl(programPath);
  runShorthand(context);
  crawl(programPath);
  runConditionalAccess(context);

  // `sourceHash` 目前不参与判定；保留参数位供 P3-J 接线时绑定证据。
  void options;
}
