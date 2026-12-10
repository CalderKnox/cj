import type { Binding, NodePath } from "@babel/traverse";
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

/** 一个待还原的 class 候选（构造器函数及其 proto 引用）。 */
export interface ClassCandidateRecord {
  name: string;
  fnPath: NodePath<t.FunctionDeclaration>;
  binding: Binding;
  protoRefs: NodePath[];
  ordinal: number;
  depth: number;
  nodeType: string;
  start: number | null;
  end: number | null;
}

/** 原型方法赋值：`Ctor.prototype.m = function...` 的路径与键信息。 */
export interface MethodAssignment {
  statementPath: NodePath<t.ExpressionStatement>;
  statementNode: t.ExpressionStatement;
  expressionPath: NodePath<t.AssignmentExpression>;
  protoPath: NodePath<t.MemberExpression>;
  memberPath: NodePath<t.MemberExpression>;
  memberNode: t.MemberExpression;
  key: string | null;
  computed: boolean;
  rhsPath: NodePath;
}

/**
 * 候选发现与方法赋值形态读取。
 *
 * 候选 = 本地函数声明，且其绑定至少被读取一次 `Foo.prototype`（含
 * `Foo["prototype"]`）。没有原型引用的普通函数不是候选，输出不变。
 */
export function collectCandidates(programPath: NodePath<t.Program>) {
  const candidates: ClassCandidateRecord[] = [];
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
      const start = node.start;
      const end = node.end;
      const hasSpan =
        typeof start === "number" &&
        typeof end === "number" &&
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        end >= start;

      candidates.push({
        name,
        fnPath,
        binding,
        protoRefs,
        ordinal: position,
        depth: fnPath.getAncestry().length,
        nodeType: node.type,
        start: hasSpan ? start : null,
        end: hasSpan ? end : null,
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
 */
export function readMethodAssignment(
  statementPath: NodePath,
  candidate: ClassCandidateRecord
) {
  if (!statementPath?.isExpressionStatement()) {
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

  const assignment: MethodAssignment = {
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

  return assignment;
}

/**
 * 校验一条方法赋值是否在窄子集内。
 *
 */
export function validateMethodAssignment(
  methodSite: MethodAssignment,
  methodKeys: ReadonlySet<string>
) {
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

  if (!rhsPath?.isFunctionExpression()) {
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

  return { ok: true as const };
}

/**
 * 判断一个「原型方法赋值」形态是否在语法上可以被吸收。
 *
 * 与 `readMethodAssignment` / `validateMethodAssignment` 对齐，用于区分
 * 「合法但不连续」与「根本不是方法赋值」。
 */
export function isValidMethodAssignmentExpression(classification: {
  key: string | null;
  computed: boolean;
  rhsPath?: NodePath | null;
  memberPath?: NodePath | null;
  protoPath?: NodePath | null;
}) {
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
