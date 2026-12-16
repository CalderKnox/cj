import * as t from "@babel/types";

import {
  isEmptyObject,
  isModuleExports,
  isModuleObject,
  scanReferences,
} from "./ast.js";

/** Browserify shim 的结构识别：只接受可静态解释的惰性 cache 形态。 */

/** Structured reason a Browserify shim did not match. */
export interface ShimFailure {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
}

/** Recognized Browserify shim binding names. */
export interface ShimAccepted {
  readonly ok: true;
  readonly modulesName: string;
  readonly entryName: string;
  readonly cacheName: string;
  readonly requireName: string;
}

interface RequireFunctionMatch {
  readonly requireName: string;
  readonly idName: string;
  readonly moduleName: string;
  callUses: (modulesName: string) => boolean;
}

/* -------------------------------------------------------------------------- *
 * Shim recognition
 * -------------------------------------------------------------------------- */

const matchShim: (
  fn: t.FunctionExpression | null | undefined
) => ShimAccepted | ShimFailure = (fn) => {
  if (!t.isFunctionExpression(fn)) {
    return { ok: false, code: "shape", reason: "bundle callee 不是 function" };
  }

  if (fn.id || fn.generator || fn.async) {
    return {
      ok: false,
      code: "shape",
      reason: "shim 不能是具名 / generator / async 函数",
    };
  }

  const { params, body } = fn;

  if (
    params.length !== 2 ||
    !params.every((param) => t.isIdentifier(param)) ||
    !t.isBlockStatement(body) ||
    (body.directives?.length ?? 0) > 0
  ) {
    return shimFailure(
      fn,
      "shape",
      "shim 必须是 function (modules, entry) { ... }"
    );
  }

  const parameterNames = params.map((param) =>
    t.isIdentifier(param) ? param.name : null
  );
  const modulesName = parameterNames[0];
  const entryName = parameterNames[1];

  if (!modulesName || !entryName) {
    return shimFailure(fn, "shape", "shim 参数不是普通 Identifier");
  }

  if (body.body.length !== 3) {
    return shimFailure(
      fn,
      "shape",
      "shim 必须包含 cache、require 与 return require(entry)"
    );
  }

  const [cacheStatement, requireStatement, entryStatement] = body.body;

  if (!cacheStatement || !requireStatement || !entryStatement) {
    return shimFailure(fn, "shape", "shim 语句列表不完整");
  }
  const cache = matchCacheStatement(cacheStatement);

  if (!cache) {
    return shimFailure(fn, "shape", "无法识别 cache 声明");
  }

  const required = matchRequireFunction(requireStatement, cache.name);

  if (!required) {
    return shimFailure(fn, "shape", "无法识别 require shim");
  }

  if (!required.callUses(modulesName)) {
    return shimFailure(fn, "shape", "shim 的 module 调用形态不受支持");
  }

  if (!isReturnRequireCall(entryStatement, required.requireName, entryName)) {
    return shimFailure(fn, "shape", "shim 必须以 return require(entry) 结束");
  }

  const shimNames = [
    modulesName,
    entryName,
    cache.name,
    required.requireName,
    required.idName,
    required.moduleName,
  ];

  if (new Set(shimNames).size !== shimNames.length) {
    return shimFailure(fn, "shape", "shim 内部名字发生冲突");
  }

  if (shimNames.includes("arguments")) {
    return {
      ok: false,
      code: "shape",
      reason: "shim 内部名字不能使用 arguments",
    } satisfies ShimFailure;
  }

  return {
    ok: true,
    modulesName,
    entryName,
    cacheName: cache.name,
    requireName: required.requireName,
  };
};

function shimFailure(fn: t.FunctionExpression, code: string, reason: string) {
  // 尽量区分“模块表被改写 / 逃逸”与普通形态不匹配。
  const params = fn.params ?? [];
  const modulesName = t.isIdentifier(params[0]) ? params[0].name : null;
  const escapeResult = modulesName ? classifyShimEscape(fn, modulesName) : null;

  if (escapeResult) {
    return escapeResult;
  }

  return { ok: false, code, reason } satisfies ShimFailure;
}

function classifyShimEscape(fn: t.FunctionExpression, modulesName: string) {
  let rewrite = false;
  let escaped = false;

  scanReferences(fn.body, fn, null, (node, parent, grandparent) => {
    if (rewrite || escaped || !t.isIdentifier(node, { name: modulesName })) {
      return;
    }

    const member =
      t.isMemberExpression(parent) && parent.object === node ? parent : null;
    const isWrite =
      member !== null &&
      grandparent !== null &&
      ((t.isAssignmentExpression(grandparent) && grandparent.left === member) ||
        (t.isUpdateExpression(grandparent) &&
          grandparent.argument === member) ||
        (t.isUnaryExpression(grandparent, { operator: "delete" }) &&
          grandparent.argument === member));

    if (isWrite) {
      rewrite = true;
      return;
    }

    // 允许的唯一只读用法：静态图里的 `modules[id]` 查表。
    if (member && member.computed) {
      return;
    }

    escaped = true;
  });

  if (rewrite) {
    return {
      ok: false,
      code: "module-table-rewrite",
      reason: "模块表被改写，静态模块图不再稳定",
    } satisfies ShimFailure;
  }

  if (escaped) {
    return {
      ok: false,
      code: "module-table-escape",
      reason: "模块表逃逸到未声明位置，静态模块图不再封闭",
    } satisfies ShimFailure;
  }

  return null;
}

function matchCacheStatement(statement: t.Statement) {
  if (
    !t.isVariableDeclaration(statement) ||
    statement.declarations.length !== 1
  ) {
    return null;
  }

  const [declarator] = statement.declarations;

  if (
    !declarator ||
    !t.isIdentifier(declarator.id) ||
    !isEmptyObject(declarator.init)
  ) {
    return null;
  }

  return { name: declarator.id.name };
}

function matchRequireFunction(statement: t.Statement, cacheName: string) {
  if (
    !t.isFunctionDeclaration(statement) ||
    !statement.id ||
    statement.async ||
    statement.generator
  ) {
    return null;
  }

  const requireName = statement.id.name;
  const { params, body } = statement;

  if (
    params.length !== 1 ||
    !t.isIdentifier(params[0]) ||
    !t.isBlockStatement(body) ||
    (body.directives?.length ?? 0) > 0 ||
    body.body.length !== 4
  ) {
    return null;
  }

  const idName = params[0].name;
  const [cacheHit, moduleDeclaration, callStatement, returnStatement] =
    body.body;

  if (!cacheHit || !moduleDeclaration || !callStatement || !returnStatement) {
    return null;
  }
  const cacheHitResult = matchCacheHit(cacheHit, idName, cacheName);

  if (!cacheHitResult) {
    return null;
  }

  const moduleName = matchModuleDeclaration(
    moduleDeclaration,
    idName,
    cacheName
  );

  if (!moduleName || !t.isExpressionStatement(callStatement)) {
    return null;
  }

  const call = callStatement.expression;

  if (
    !t.isCallExpression(call) ||
    call.arguments.length !== 3 ||
    !t.isMemberExpression(call.callee) ||
    !call.callee.computed ||
    !t.isIdentifier(call.callee.property, { name: idName }) ||
    !t.isIdentifier(call.arguments[0], { name: requireName }) ||
    !t.isIdentifier(call.arguments[1], { name: moduleName }) ||
    !isModuleExports(call.arguments[2], moduleName)
  ) {
    return null;
  }

  const calleeObject = call.callee.object;
  const calleeName = t.isIdentifier(calleeObject) ? calleeObject.name : null;

  if (
    !t.isReturnStatement(returnStatement) ||
    !isModuleExports(returnStatement.argument, moduleName)
  ) {
    return null;
  }

  return {
    requireName,
    idName,
    moduleName,
    callUses(modulesName: string) {
      return calleeName === modulesName;
    },
  } satisfies RequireFunctionMatch;
}

function matchCacheHit(
  statement: t.Statement,
  idName: string,
  cacheName: string
) {
  if (!t.isIfStatement(statement) || statement.alternate) {
    return false;
  }

  const test = statement.test;

  if (
    !t.isMemberExpression(test) ||
    !test.computed ||
    !t.isIdentifier(test.object, { name: cacheName }) ||
    !t.isIdentifier(test.property, { name: idName })
  ) {
    return false;
  }

  const consequent = statement.consequent;
  const returned = t.isBlockStatement(consequent)
    ? consequent.body.length === 1
      ? consequent.body[0]
      : null
    : consequent;

  if (!t.isReturnStatement(returned)) {
    return false;
  }

  const argument = returned.argument;

  return (
    t.isMemberExpression(argument) &&
    !argument.computed &&
    t.isMemberExpression(argument.object) &&
    argument.object.computed &&
    t.isIdentifier(argument.object.object, { name: cacheName }) &&
    t.isIdentifier(argument.object.property, { name: idName }) &&
    t.isIdentifier(argument.property, { name: "exports" })
  );
}

function matchModuleDeclaration(
  statement: t.Statement,
  idName: string,
  cacheName: string
) {
  if (
    !t.isVariableDeclaration(statement) ||
    statement.declarations.length !== 1
  ) {
    return null;
  }

  const [declarator] = statement.declarations;

  if (!declarator || !t.isIdentifier(declarator.id)) {
    return null;
  }

  const assignment = declarator.init;

  if (
    !t.isAssignmentExpression(assignment) ||
    assignment.operator !== "=" ||
    !t.isMemberExpression(assignment.left) ||
    !assignment.left.computed ||
    !t.isIdentifier(assignment.left.object, { name: cacheName }) ||
    !t.isIdentifier(assignment.left.property, { name: idName }) ||
    !isModuleObject(assignment.right)
  ) {
    return null;
  }

  return declarator.id.name;
}

function isReturnRequireCall(
  statement: t.Statement,
  requireName: string,
  entryName: string
) {
  if (
    !t.isReturnStatement(statement) ||
    !t.isCallExpression(statement.argument)
  ) {
    return false;
  }

  const call = statement.argument;

  return (
    t.isIdentifier(call.callee, { name: requireName }) &&
    call.arguments.length === 1 &&
    t.isIdentifier(call.arguments[0], { name: entryName })
  );
}

export { matchShim };
