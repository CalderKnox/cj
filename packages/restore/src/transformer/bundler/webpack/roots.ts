import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import {
  factoryRefusal,
  literalRequireKey,
  staticMemberName,
} from "../factory-graph.js";
import { eagerCallRefusal, isDescendantPath } from "./guards.js";

/** A static root entry call into the module map. */
export interface WebpackRoot {
  readonly key: string;
  readonly callPath: NodePath<t.CallExpression>;
  readonly callNode: t.CallExpression;
}

/** Accepted root collection result. */
export interface RootsResult {
  readonly ok: true;
  readonly roots: WebpackRoot[];
}

/** Accepted single root-call result. */
export interface RootCallResult {
  readonly ok: true;
  readonly root: WebpackRoot;
}

/** Accepted wrapper-statement validation result. */
export interface WrapperValidationSuccess {
  readonly ok: true;
}

interface CollectRootsInput {
  readonly requireBinding: Binding;
  readonly requirePath: NodePath;
  readonly wrapperPath: NodePath<t.Function>;
  readonly moduleKeys: ReadonlySet<string>;
  readonly invocationArgNodes: ReadonlySet<t.Node>;
}

interface RootDeclaration {
  readonly statementNode: t.Node;
}

/** wrapper 顶层对 require 的引用：入口调用，或异步 / 上下文 / helper 信号。 */
export function collectRoots({
  requireBinding,
  requirePath,
  wrapperPath,
  moduleKeys,
  invocationArgNodes,
}: CollectRootsInput) {
  const roots: WebpackRoot[] = [];

  for (const reference of requireBinding.referencePaths) {
    if (isDescendantPath(reference, requirePath)) {
      if (!invocationArgNodes.has(reference.node)) {
        return refusal(
          "unsupported-runtime",
          "runtime-reference",
          "runtime 内出现无法解释的 require 引用"
        );
      }

      continue;
    }

    if (reference.getFunctionParent()?.node !== wrapperPath.node) {
      return refusal(
        "dynamic-require",
        "require-alias",
        "__webpack_require__ 在嵌套函数中被引用"
      );
    }

    const parent = reference.parentPath;

    if (parent?.isMemberExpression() && parent.node.object === reference.node) {
      const key = staticMemberName(parent.node);

      if (key === "e") {
        return refusal(
          "async-chunk",
          "async-chunk",
          "webpack 使用 require.e 异步 chunk"
        );
      }

      if (key === "context") {
        return refusal(
          "dynamic-require",
          "require-context",
          "webpack 使用 require.context"
        );
      }

      return refusal(
        "esm",
        "esm-runtime-helper",
        "webpack 使用 __webpack_require__ 的 ESM helper"
      );
    }

    if (parent?.isCallExpression() && parent.node.callee === reference.node) {
      const result = collectRootCall(parent, moduleKeys);

      if (!result.ok) {
        return result;
      }

      if (eagerCallRefusal(parent, wrapperPath)) {
        return refusal(
          "dynamic-require",
          "require-deferred",
          "入口 require 不在 wrapper 的立即执行路径上"
        );
      }

      if (!isBareRootCall(parent)) {
        return refusal(
          "unsupported-runtime",
          "root-expression",
          "入口 require 必须是独立表达式或 return 的参数"
        );
      }

      roots.push(result.root);
      continue;
    }

    return refusal(
      "dynamic-require",
      "require-alias",
      "__webpack_require__ 被别名或作为值逃逸"
    );
  }

  roots.sort(
    (left, right) => (left.callNode.start ?? 0) - (right.callNode.start ?? 0)
  );

  // wrapper 的完成值是第一个实际执行的 `return __webpack_require__(...)`。
  // 静态展开会按根顺序执行所有入口；若 return root 之后还有 root，原程序
  // 根本不会执行后者，静态度量/完成值会偏离。只允许 return root 是最后一个
  // 入口，否则 fail-closed（P3-K L1）。
  const firstReturnIndex = roots.findIndex((root) =>
    root.callPath.parentPath?.isReturnStatement?.()
  );

  if (firstReturnIndex !== -1 && firstReturnIndex !== roots.length - 1) {
    return refusal(
      "unsupported-runtime",
      "return-root-not-last",
      "return 入口之后仍有 require 入口，静态展开会改变完成值 / 执行顺序"
    );
  }

  if (roots.length === 0) {
    return refusal("unsupported-runtime", "no-root", "未找到静态入口 require");
  }

  const result: RootsResult = { ok: true, roots };

  return result;
}

function collectRootCall(
  callPath: NodePath<t.CallExpression>,
  moduleKeys: ReadonlySet<string>
) {
  const args = callPath.node.arguments;

  const argument = args[0];

  if (args.length !== 1 || !argument || t.isSpreadElement(argument)) {
    return refusal(
      "dynamic-require",
      "require-args",
      "入口 require 必须恰好接收一个非 spread 实参"
    );
  }

  const key = literalRequireKey(argument);

  if (key == null) {
    return refusal(
      "dynamic-require",
      "require-non-literal",
      "入口 require 实参不是字面量"
    );
  }

  if (!moduleKeys.has(key)) {
    return refusal(
      "dynamic-require",
      "require-unknown-module",
      `入口 require id ${key} 不在静态模块表中`
    );
  }

  const result: RootCallResult = {
    ok: true,
    root: { key, callPath, callNode: callPath.node },
  };

  return result;
}

function isBareRootCall(callPath: NodePath<t.CallExpression>) {
  const statement = callPath.getStatementParent();

  if (!statement) {
    return false;
  }

  if (
    statement.isExpressionStatement() &&
    statement.node.expression === callPath.node
  ) {
    return true;
  }

  return Boolean(
    statement.isReturnStatement() && statement.node.argument === callPath.node
  );
}

/** wrapper body 只允许 runtime 定义、模块表/缓存声明与入口调用语句。 */
export function buildAllowedWrapperStatements({
  requireDefinition,
  mapInfo,
  cacheInfo,
  roots,
}: {
  readonly requireDefinition: RootDeclaration;
  readonly mapInfo: { readonly statementNode: t.Node | null };
  readonly cacheInfo: { readonly statementNode: t.Node | null };
  readonly roots: readonly WebpackRoot[];
}) {
  const allowed = new Set<t.Node>();
  const rootNodes = new Set<t.Node>();

  allowed.add(requireDefinition.statementNode);

  if (mapInfo.statementNode) {
    allowed.add(mapInfo.statementNode);
  }

  if (cacheInfo.statementNode) {
    allowed.add(cacheInfo.statementNode);
  }

  for (const root of roots) {
    const statement = root.callPath.getStatementParent();

    if (statement) {
      allowed.add(statement.node);
      rootNodes.add(statement.node);
    }
  }

  return { allowed, rootNodes };
}

/** wrapper body 只允许 runtime 定义、模块表 / 缓存声明与入口调用语句。 */
export function validateWrapperStatements(
  bodyPaths: readonly NodePath[],
  {
    allowed,
    rootNodes,
  }: {
    readonly allowed: ReadonlySet<t.Node>;
    readonly rootNodes: ReadonlySet<t.Node>;
  }
) {
  let seenRoot = false;

  for (const statementPath of bodyPaths) {
    if (!allowed.has(statementPath.node)) {
      return refusal(
        "unsupported-runtime",
        "wrapper-statement",
        "wrapper body 含 runtime 之外的语句"
      );
    }

    if (rootNodes.has(statementPath.node)) {
      seenRoot = true;
      continue;
    }

    // 入口调用之前的声明语句必须全部先执行；否则入口可能读取尚未初始化
    // 的 cache / 模块表 / require 绑定，而静态展开会直接成功。
    if (seenRoot) {
      return refusal(
        "unsupported-runtime",
        "wrapper-statement-order",
        "wrapper 入口调用之后仍含 runtime 声明语句"
      );
    }
  }

  const result: WrapperValidationSuccess = { ok: true };

  return result;
}

function refusal(...args: Parameters<typeof factoryRefusal>) {
  return factoryRefusal(...args);
}
