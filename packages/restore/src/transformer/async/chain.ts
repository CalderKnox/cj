import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { memberName, unwrapExpressionPath, unwrapNode } from "./ast.js";
import { ASYNC_AWAIT_CHECKS, HELPER_NAMES, LINK_NAMES } from "./constants.js";

const CHECK = ASYNC_AWAIT_CHECKS;

/** 可被 async 还原的函数节点。 */
export type AsyncFunctionNode = t.FunctionDeclaration | t.FunctionExpression;

/** 链上的一环：成员调用及其回调。 */
export interface AsyncChainLink {
  type: string;
  callPath: NodePath<t.CallExpression | t.OptionalCallExpression>;
  memberPath: NodePath<t.MemberExpression>;
  callbackPath: NodePath | null;
}

/** 一条 promise 链的解析结果（root + links + 无效原因）。 */
export interface AsyncChain {
  rootPath: NodePath | null;
  links: AsyncChainLink[];
  invalid: { check: string; code: string } | null;
}

/** 位于函数体内的链位置：helper 或完整 chain。 */
export type LocatedAsyncChain =
  | { kind: "helper"; singleReturn: boolean }
  | {
      kind: "chain";
      singleReturn: boolean;
      returnNode: t.ReturnStatement;
      chain: AsyncChain;
    };

/** 候选函数及其定位到的链信息。 */
export interface AsyncCandidate {
  path: NodePath<AsyncFunctionNode>;
  nodeType: string;
  start: number | null;
  end: number | null;
  ordinal: number;
  located: LocatedAsyncChain;
}

/**
 * 收集可能被还原的候选函数。
 *
 * 候选定义刻意宽松：函数体内存在 `return <promise-chain>` 或
 * `return __awaiter/__generator(...)` 就会留下裁决，即使随后因形态不支持
 * 被拒绝。已经 `async` 的函数不需要还原，不作为候选。
 *
 */
export function collectCandidates(programPath: NodePath<t.Program>) {
  const candidates: AsyncCandidate[] = [];
  let ordinal = 0;

  programPath.traverse({
    Function(path) {
      if (!path.isFunctionDeclaration() && !path.isFunctionExpression()) {
        return;
      }

      if (path.node.async) {
        return;
      }

      const located = locateChainReturn(path);

      if (!located) {
        return;
      }

      const node = path.node;
      const start = node.start;
      const end = node.end;
      const hasSpan =
        typeof start === "number" &&
        typeof end === "number" &&
        Number.isInteger(start) &&
        Number.isInteger(end);

      candidates.push({
        path,
        nodeType: node.type,
        start: hasSpan ? start : null,
        end: hasSpan ? end : null,
        ordinal: ordinal++,
        located,
      });
    },
  });

  return candidates;
}

/**
 * 在函数体里定位第一个链式 `return`。
 *
 */
function locateChainReturn(functionPath: NodePath<AsyncFunctionNode>) {
  const node = functionPath.node;

  if (!t.isBlockStatement(node.body)) {
    return null;
  }

  const statements = node.body.body;

  for (let index = 0; index < statements.length; index++) {
    const statement = statements[index];

    if (!t.isReturnStatement(statement) || !statement.argument) {
      continue;
    }

    if (isHelperCall(statement.argument)) {
      return {
        kind: "helper" as const,
        singleReturn: statements.length === 1,
      };
    }

    if (!isChainLike(statement.argument)) {
      continue;
    }

    const returnPath = functionPath.get(`body.body.${index}`);
    // SAFETY: `isChainLike()` above established a non-null return argument.
    const chain = parseChain(returnPath.get("argument") as NodePath);

    return {
      kind: "chain" as const,
      singleReturn: statements.length === 1,
      returnNode: statement,
      chain,
    };
  }

  return null;
}

/**
 * 解析 `root.then(cb).catch(cb).finally(cb)`。
 *
 * 返回的 `links` 按源码顺序（root 后第一个 link 在索引 0）。遇到无法安全
 * 处理的形态时记录第一条 `invalid`，由调用方 fail-closed。
 *
 */
function parseChain(argumentPath: NodePath) {
  const links: AsyncChainLink[] = [];
  let invalid: AsyncChain["invalid"] = null;
  let current: NodePath | null = unwrapExpressionPath(argumentPath);

  while (
    current &&
    (current.isCallExpression() || current.isOptionalCallExpression())
  ) {
    // SAFETY: call and optional-call callees are always expression paths.
    const callee = unwrapExpressionPath(current.get("callee") as NodePath);

    if (!callee.isMemberExpression()) {
      break;
    }

    const name = memberName(callee.node);

    if (name === null) {
      invalid ??= { check: CHECK.exceptionSemantics, code: "computed-link" };
      break;
    }

    if (callee.node.computed) {
      invalid ??= { check: CHECK.exceptionSemantics, code: "computed-link" };
    }

    if (!LINK_NAMES.has(name)) {
      break;
    }

    if (current.isOptionalCallExpression()) {
      invalid ??= { check: CHECK.exceptionSemantics, code: "optional-chain" };
    }

    const argumentPaths = current.get("arguments");
    let callbackPath: NodePath | null = null;

    if (
      argumentPaths.length !== 1 ||
      argumentPaths.some((path) => path.isSpreadElement())
    ) {
      invalid ??= {
        check: CHECK.exceptionSemantics,
        code: "unsupported-arity",
      };
    } else {
      callbackPath = argumentPaths[0] ?? null;
    }

    links.unshift({
      type: name,
      callPath: current,
      memberPath: callee,
      callbackPath,
    });

    // SAFETY: member-expression objects are always expression paths.
    current = unwrapExpressionPath(callee.get("object") as NodePath);
  }

  for (const link of links) {
    const callback = link.callbackPath;

    if (!callback) {
      continue;
    }

    if (
      !callback.isFunctionExpression() &&
      !callback.isArrowFunctionExpression()
    ) {
      invalid ??= {
        check: CHECK.callbackContract,
        code: "callback-not-function",
      };
      continue;
    }

    if (callback.node.async) {
      invalid ??= {
        check: CHECK.callbackContract,
        code: "async-callback",
      };
    }

    if (callback.node.generator) {
      invalid ??= {
        check: CHECK.callbackContract,
        code: "generator-callback",
      };
    }
  }

  return { rootPath: current, links, invalid };
}

/** 该 return 实参是否是 promise 链（或至少成员名像链）。 */
function isChainLike(argument: t.Node) {
  const unwrapped = unwrapNode(argument);

  if (t.isCallExpression(unwrapped) || t.isOptionalCallExpression(unwrapped)) {
    const callee = unwrapNode(unwrapped.callee);

    if (t.isMemberExpression(callee)) {
      const name = memberName(callee);

      return name !== null && LINK_NAMES.has(name);
    }

    return false;
  }

  if (t.isMemberExpression(unwrapped)) {
    const name = memberName(unwrapped);

    return name !== null && LINK_NAMES.has(name);
  }

  return false;
}

function isHelperCall(argument: t.Node) {
  const unwrapped = unwrapNode(argument);

  return (
    t.isCallExpression(unwrapped) &&
    t.isIdentifier(unwrapped.callee) &&
    HELPER_NAMES.has(unwrapped.callee.name)
  );
}
