import * as t from "@babel/types";

import { isPrototypeReference, memberPropertyName } from "./ast.js";
import {
  CODE_COMPUTED_KEY,
  CODE_DUPLICATE_METHOD,
  CODE_NAMED_METHOD,
  CODE_PARAMETERS,
  CODE_RESERVED_METHOD,
  CODE_UNSUPPORTED_METHOD,
  GUARD_CLASS_SYNTAX,
  GUARD_FUNCTION_SIGNATURE,
  NAME_LENGTH,
  PROTOTYPE,
} from "./constants.js";
import { reject } from "./decisions.js";
import { analyzeFunctionBody, hasSimpleParameters } from "./strict-guards.js";

/**
 * 候选发现与方法赋值形态读取。
 *
 * 候选 = 本地函数声明，且其绑定至少被读取一次 `Foo.prototype`（含
 * `Foo["prototype"]`）。没有原型引用的普通函数不是候选，输出不变。
 */
export function collectCandidates(programPath) {
  const candidates = [];
  let ordinal = 0;

  programPath.traverse({
    FunctionDeclaration(fnPath) {
      const name = fnPath.node.id?.name;

      if (!name) {
        return;
      }

      const binding = fnPath.scope.getBinding(name);

      if (!binding || binding.path !== fnPath) {
        return;
      }

      const protoRefs = binding.referencePaths.filter((refPath) =>
        isPrototypeReference(refPath)
      );

      if (protoRefs.length === 0) {
        return;
      }

      const position = ordinal;
      ordinal += 1;

      const node = fnPath.node;
      const hasSpan =
        Number.isInteger(node.start) &&
        Number.isInteger(node.end) &&
        node.start >= 0 &&
        node.end >= node.start;

      candidates.push({
        name,
        fnPath,
        binding,
        protoRefs,
        ordinal: position,
        depth: fnPath.getAncestry().length,
        nodeType: node.type,
        start: hasSpan ? node.start : null,
        end: hasSpan ? node.end : null,
      });
    },
  });

  return candidates;
}

/**
 * 读取一条 `Foo.prototype.method = function (...) {...};` 形态。
 *
 * 返回方法形态或 null（完全不是该形态）。形态本身是否合法由
 * `validateMethodAssignment` 判定。
 *
 * @param {import("@babel/traverse").NodePath} statementPath
 * @param {object} candidate
 * @returns {object | null}
 */
export function readMethodAssignment(statementPath, candidate) {
  if (!statementPath?.isExpressionStatement?.()) {
    return null;
  }

  const expressionPath = statementPath.get("expression");

  if (
    !expressionPath.isAssignmentExpression() ||
    expressionPath.node.operator !== "="
  ) {
    return null;
  }

  const leftPath = expressionPath.get("left");

  if (!leftPath.isMemberExpression()) {
    return null;
  }

  const protoPath = leftPath.get("object");

  if (!protoPath.isMemberExpression()) {
    return null;
  }

  if (memberPropertyName(protoPath.node) !== PROTOTYPE) {
    return null;
  }

  const objectPath = protoPath.get("object");

  if (!objectPath.isIdentifier({ name: candidate.name })) {
    return null;
  }

  if (objectPath.scope.getBinding(candidate.name) !== candidate.binding) {
    return null;
  }

  return {
    statementPath,
    statementNode: statementPath.node,
    expressionPath,
    protoPath,
    memberPath: leftPath,
    memberNode: leftPath.node,
    key: memberPropertyName(leftPath.node),
    computed: leftPath.node.computed,
    rhsPath: expressionPath.get("right"),
  };
}

/**
 * 校验一条方法赋值是否在窄子集内。
 *
 * @param {object} methodSite
 * @param {Set<string>} methodKeys 已接受的方法名（用于重复检测）
 * @returns {object}
 */
export function validateMethodAssignment(methodSite, methodKeys) {
  if (methodSite.computed) {
    return reject(GUARD_CLASS_SYNTAX, CODE_COMPUTED_KEY);
  }

  if (!methodSite.key) {
    return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_METHOD);
  }

  if (
    methodSite.key === "constructor" ||
    methodSite.key === "__proto__" ||
    NAME_LENGTH.has(methodSite.key)
  ) {
    return reject(GUARD_CLASS_SYNTAX, CODE_RESERVED_METHOD);
  }

  if (methodKeys.has(methodSite.key)) {
    return reject(GUARD_CLASS_SYNTAX, CODE_DUPLICATE_METHOD);
  }

  const rhsPath = methodSite.rhsPath;

  if (!rhsPath?.isFunctionExpression?.()) {
    return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_METHOD);
  }

  if (rhsPath.node.async || rhsPath.node.generator) {
    return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_METHOD);
  }

  // 具名函数表达式在方法体内有额外的自引用绑定；class 方法没有。
  if (rhsPath.node.id) {
    return reject(GUARD_CLASS_SYNTAX, CODE_NAMED_METHOD);
  }

  if (!hasSimpleParameters(rhsPath.node.params)) {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_PARAMETERS);
  }

  const bodyIssue = analyzeFunctionBody(rhsPath);

  if (bodyIssue) {
    return bodyIssue;
  }

  return { ok: true };
}

/**
 * 判断一个「原型方法赋值」形态是否在语法上可以被吸收。
 *
 * 与 `readMethodAssignment` / `validateMethodAssignment` 对齐，用于区分
 * 「合法但不连续」与「根本不是方法赋值」。
 */
export function isValidMethodAssignmentExpression(classification) {
  const key = classification.key;

  if (!key || classification.computed) {
    return false;
  }

  if (key === "constructor" || key === "__proto__" || NAME_LENGTH.has(key)) {
    return false;
  }

  const rhs = classification.rhsPath?.node;

  if (!rhs || !t.isFunctionExpression(rhs) || rhs.async || rhs.generator) {
    return false;
  }

  if (rhs.id || !hasSimpleParameters(rhs.params)) {
    return false;
  }

  // 与 `readMethodAssignment` 对齐：只接受指向同一绑定的同一函数体。
  return Boolean(
    classification.memberPath?.node && classification.protoPath?.node
  );
}
