import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import type { ConstantResolution } from "../inline/constant-arguments.js";
import type { ResolvedSandboxFunction } from "./decoder-source.js";
import type { DecoderAnalysis } from "./resolve-decoder.js";

/**
 * 确定性前导重放规划内部使用的类型契约（`decoder-prelude.ts` 的伴生模块）。
 *
 * 这些类型只描述重放规划器的中间结构，不包含任何运行时逻辑；拆出后
 * 主模块保持在仓库行数上限内，且对外导出面保持不变。
 */

/** 带常量解析入口的解码分析视图。 */
export interface PreludeAnalysis extends DecoderAnalysis {
  resolveConstant: (path: NodePath) => ConstantResolution | null;
}

/** 惰性混合分析获取器。 */
export type ReplayAnalysisGetter = (() => PreludeAnalysis | null) | undefined;

/** 重放锚点：调用所在的顶层语句与根调用。 */
export interface ReplayAnchor {
  statement: NodePath;
  rootCall: NodePath;
}

/** IIFE 形式的前导项。 */
export interface FunctionEntry {
  kind: "function";
  functionPath: NodePath<t.FunctionExpression | t.ArrowFunctionExpression>;
  callPath: NodePath<t.CallExpression>;
  statementPath: NodePath;
}

/** 简单赋值的源 / 目标路径。 */
export interface AssignmentPaths {
  targetPath: NodePath<t.Identifier>;
  valuePath: NodePath<t.Identifier>;
}

/** 简单赋值前导项。 */
export interface AssignmentEntry extends AssignmentPaths {
  kind: "assignment";
  statementPath: NodePath;
}

/** `if (<identifier>) <simple assign>` 前导项。 */
export interface IfEntry extends AssignmentPaths {
  kind: "if";
  testPath: NodePath<t.Identifier>;
  statementPath: NodePath;
}

/** 前导项联合类型。 */
export type PreludeEntry = FunctionEntry | AssignmentEntry | IfEntry;

/** 选定的前导描述。 */
export interface ReplayPrelude {
  entries: PreludeEntry[];
}

/** 函数声明形式的依赖项。 */
export interface FunctionDeclarationEntry {
  kind: "function";
  name: string;
  path: NodePath<t.Function>;
}

/** 数据 / 别名声明形式的依赖项。 */
export interface DataDeclarationEntry {
  kind: "data" | "alias";
  name: string;
  declarationKind: string;
  initPath: NodePath;
}

/** 依赖声明联合类型。 */
export type ReplayDeclaration = FunctionDeclarationEntry | DataDeclarationEntry;

/** 重放所需的顶层依赖集合。 */
export interface ReplayDependencies {
  bindings: Set<Binding>;
  writable: Set<Binding>;
  readOnly: Set<Binding>;
  functions: NodePath<t.Function>[];
  functionPaths: NodePath<t.Function>[];
  declarations: ReplayDeclaration[];
}

/** 带容器绑定信息的已解析沙箱函数。 */
export interface ReplayResolvedFunction extends ResolvedSandboxFunction {
  readonly containerBinding?: Binding | null;
}
