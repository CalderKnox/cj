import * as t from "@babel/types";

import { memberName, unwrapExpressionPath, unwrapNode } from "./ast.js";
import { ASYNC_AWAIT_CHECKS, HELPER_NAMES, LINK_NAMES } from "./constants.js";

const CHECK = ASYNC_AWAIT_CHECKS;

/**
 * 收集可能被还原的候选函数。
 *
 * 候选定义刻意宽松：函数体内存在 `return <promise-chain>` 或
 * `return __awaiter/__generator(...)` 就会留下裁决，即使随后因形态不支持
 * 被拒绝。已经 `async` 的函数不需要还原，不作为候选。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {Array<object>}
 */
export function collectCandidates(programPath) {
  const candidates = [];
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
      const hasSpan =
        Number.isInteger(node.start) && Number.isInteger(node.end);

      candidates.push({
        path,
        nodeType: node.type,
        start: hasSpan ? node.start : null,
        end: hasSpan ? node.end : null,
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
 * @param {import("@babel/traverse").NodePath} functionPath
 * @returns {object | null}
 */
function locateChainReturn(functionPath) {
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
        kind: "helper",
        singleReturn: statements.length === 1,
      };
    }

    if (!isChainLike(statement.argument)) {
      continue;
    }

    const returnPath = functionPath.get(`body.body.${index}`);
    const chain = parseChain(returnPath.get("argument"));

    return {
      kind: "chain",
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
 * @param {import("@babel/traverse").NodePath} argumentPath
 * @returns {{ rootPath: import("@babel/traverse").NodePath, links: object[], invalid: object | null }}
 */
function parseChain(argumentPath) {
  const links = [];
  let invalid = null;
  let current = unwrapExpressionPath(argumentPath);

  while (
    current &&
    (current.isCallExpression() || current.isOptionalCallExpression())
  ) {
    const callee = unwrapExpressionPath(current.get("callee"));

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
    let callbackPath = null;

    if (
      argumentPaths.length !== 1 ||
      argumentPaths.some((path) => path.isSpreadElement())
    ) {
      invalid ??= {
        check: CHECK.exceptionSemantics,
        code: "unsupported-arity",
      };
    } else {
      callbackPath = argumentPaths[0];
    }

    links.unshift({
      type: name,
      callPath: current,
      memberPath: callee,
      callbackPath,
    });

    current = unwrapExpressionPath(callee.get("object"));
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
function isChainLike(argument) {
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

function isHelperCall(argument) {
  const unwrapped = unwrapNode(argument);

  return (
    t.isCallExpression(unwrapped) &&
    t.isIdentifier(unwrapped.callee) &&
    HELPER_NAMES.has(unwrapped.callee.name)
  );
}
