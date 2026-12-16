import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  isGlobalObjectAliasRisk,
} from "@cj/core/utils/globals.js";

import { isBindingInitializedBefore } from "../inline/binding-initialization.js";
import { getConstantArgumentNodes } from "../inline/constant-arguments.js";
import type { ConstantAnalysis } from "../inline/constant-arguments.js";
import { isInsideWith } from "../inline/with-scope.js";
import { hasUnsafeGlobalComputedWrite } from "./closed-expression-safety.js";
import { collectDecoderDependencies } from "./decoder-dependencies.js";
import type { DecoderTaint } from "./decoder-safety-constants.js";
import { isSandboxSafeFunction } from "./decoder-safety.js";
import {
  buildBundledSandboxSource,
  buildSandboxSource,
} from "./decoder-source.js";
import type { ResolvedSandboxFunction } from "./decoder-source.js";
import { resolveDecoderFunction } from "./resolve-decoder.js";
import type { DecoderAnalysis } from "./resolve-decoder.js";

interface SandboxTaint extends DecoderTaint {
  readonly tainted: Set<string>;
  readonly prototypeTainted: Set<string>;
  readonly hasDirectEval: boolean;
}

interface DecoderDependencies {
  bindings: ReadonlySet<Binding>;
  functionPaths: readonly NodePath<t.Function>[];
  declarations: string[];
}

interface SandboxAnalysis {
  callPath: NodePath<t.CallExpression>;
  source: string;
}

/**
 * 判断一个 CallExpression 是否可以交给沙箱执行；可以则返回
 * `{ callPath, source }`。
 *
 * 组合了内联阶段的绑定 / 初始化 / 常量实参检查，以及沙箱阶段
 * 的自包含 / 纯函数检查。`getAnalysis` 是可选的惰性混合分析器：
 * 只有直接语法解析失败（别名被调、变量实参、常量池分派）时才创建，
 * 因此纯字面量调用的成本不变。
 *
 *   缺省时从当前 Program 重新收集。
 */
export const analyzeSandboxCall: (
  callPath: NodePath<t.CallExpression>,
  taint: SandboxTaint,
  maxSourceLength: number,
  getAnalysis?: () => (ConstantAnalysis & DecoderAnalysis) | null,
  memberWrites?: Set<string>
) => SandboxAnalysis | null = (
  callPath,
  taint,
  maxSourceLength,
  getAnalysis,
  memberWrites
) => {
  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return null;
  }

  if (isInsideWith(callPath)) {
    return null;
  }

  // 脚本顶层 `var` / 函数声明是全局对象属性；成员写可能改写被调或实参，
  // 因此与 `fold-hybrid-constants` 共用同一份“全局别名”证据。
  const programPath = callPath.scope.getProgramParent().path;

  if (!programPath.isProgram()) {
    return null;
  }

  if (hasUnsafeGlobalComputedWrite(programPath)) {
    return null;
  }

  const writes = memberWrites ?? collectGlobalMemberWrites(programPath);

  const calleePath = callPath.get("callee");

  if (isGlobalObjectAliasRisk(calleePath, writes)) {
    return null;
  }

  // SAFETY: `resolve-decoder` and the source builder share this resolved-function contract.
  const resolved = resolveDecoderFunction(
    calleePath,
    getAnalysis
  ) as ResolvedSandboxFunction | null;

  if (!resolved) {
    return null;
  }

  const { binding, functionPath, params } = resolved;

  if (isInsideWith(functionPath)) {
    return null;
  }

  // 常量池函数没有绑定初始化顺序概念；对象本身的可达性已由混合分析证明。
  if (binding && !isBindingInitializedBefore(binding, callPath)) {
    return null;
  }

  if (!isSandboxSafeFunction(functionPath, taint)) {
    // 自包含检查失败时，尝试收集同一文件里的纯 helper / 只读常量表闭包。
    // SAFETY: dependency collection returns the documented decoder-closure shape.
    const dependencies = collectDecoderDependencies(
      functionPath,
      binding,
      callPath.scope.getProgramParent().path,
      callPath,
      taint,
      writes
    ) as DecoderDependencies | null;

    if (!dependencies || dependencies.declarations.length === 0) {
      return null;
    }

    if (
      !isSandboxSafeFunction(functionPath, taint, dependencies.bindings) ||
      !dependencies.functionPaths.every((helperPath) =>
        isSandboxSafeFunction(helperPath, taint, dependencies.bindings)
      )
    ) {
      return null;
    }

    resolved.dependencies = dependencies.declarations;
  }

  const argumentNodes = getConstantArgumentNodes(
    callPath,
    params,
    getAnalysis,
    (argumentPath) => isGlobalObjectAliasRisk(argumentPath, writes)
  );

  if (!argumentNodes) {
    return null;
  }

  const source = resolved.dependencies
    ? buildBundledSandboxSource(resolved, argumentNodes, resolved.dependencies)
    : buildSandboxSource(resolved, argumentNodes);

  if (!source || source.length > maxSourceLength) {
    return null;
  }

  return { callPath, source };
};
