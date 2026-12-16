import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import {
  getEnclosingStatementNode,
  getPrototypeMemberPath,
  hasSiblingDeclaration,
  isFunctionBodyBlock,
  isPrototypeReference,
} from "./ast.js";
import {
  isValidMethodAssignmentExpression,
  readMethodAssignment,
  validateMethodAssignment,
} from "./candidates.js";
import type { ClassCandidateRecord, MethodAssignment } from "./candidates.js";
import {
  CODE_BINDING_REASSIGNED,
  CODE_BLOCK_SCOPE,
  CODE_DUPLICATE_DECLARATION,
  CODE_NON_CONTIGUOUS_METHODS,
  CODE_NOT_FIRST_STATEMENT,
  CODE_PARAMETERS,
  CODE_PROGRAM_SCOPE,
  CODE_RESERVED_IDENTIFIER,
  CODE_UNSUPPORTED_CONSTRUCTOR,
  CODE_UNSUPPORTED_METHOD,
  GUARD_CLASS_SYNTAX,
  GUARD_FUNCTION_SIGNATURE,
  GUARD_HOISTING,
  GUARD_IMMUTABLE_BINDING,
  GUARD_STRICT_MODE,
  GUARD_TOP_LEVEL,
} from "./constants.js";
import { reject } from "./decisions.js";
import { buildClassDeclaration } from "./emit.js";
import { findScopeObservations } from "./observations.js";
import {
  classifyConstructorReference,
  classifyPrototypeUse,
} from "./prototype-guards.js";
import { collectReflectionAliases } from "./reflection-aliases.js";
import {
  analyzeFunctionBody,
  hasSimpleParameters,
  hasStrictBindingName,
} from "./strict-guards.js";

/** class 候选的评估结果：拒绝原因或成功构造。 */
export type ClassEvaluationResult =
  | ReturnType<typeof reject>
  | {
      ok: true;
      classDecl: t.ClassDeclaration;
      methodCount: number;
      assignmentPaths: NodePath<t.ExpressionStatement>[];
    };

/**
 * 对单个候选执行全部静态守卫，并构造替换节点。
 *
 * 守卫顺序是稳定的：绑定 / 位置 / 构造器形态 / 方法连续块 / 原型引用 /
 * 构造器引用 / 全程序盲区。任一失败返回
 * `{ ok: false, check, code }`，绝不修改 AST。
 *
 */
export function evaluateCandidate(
  programPath: NodePath<t.Program>,
  candidate: ClassCandidateRecord
) {
  const { fnPath, binding } = candidate;

  if (binding.constantViolations.length > 0 || binding.constant === false) {
    return reject(GUARD_IMMUTABLE_BINDING, CODE_BINDING_REASSIGNED);
  }

  const parentPath = fnPath.parentPath;

  if (!parentPath?.isBlockStatement() || !isFunctionBodyBlock(parentPath)) {
    if (parentPath?.isProgram?.()) {
      return reject(GUARD_TOP_LEVEL, CODE_PROGRAM_SCOPE);
    }

    return reject(GUARD_TOP_LEVEL, CODE_BLOCK_SCOPE);
  }

  const bodyPaths = parentPath.get("body");
  const fnIndex = bodyPaths.findIndex((path) => path.node === fnPath.node);

  if (fnIndex !== 0) {
    return reject(GUARD_HOISTING, CODE_NOT_FIRST_STATEMENT);
  }

  // 同一 block 内不能有同名 var / function / class 声明：class 是 lexical
  // 绑定，与 var / 重复 function 声明共存会改变提升或直接变成语法错误。
  if (hasSiblingDeclaration(parentPath.node, candidate.name, fnPath.node)) {
    return reject(GUARD_HOISTING, CODE_DUPLICATE_DECLARATION);
  }

  const fnNode = fnPath.node;

  if (!hasStrictBindingName(candidate.name)) {
    return reject(GUARD_STRICT_MODE, CODE_RESERVED_IDENTIFIER);
  }

  if (fnNode.async || fnNode.generator) {
    return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_CONSTRUCTOR);
  }

  if (!hasSimpleParameters(fnNode.params)) {
    return reject(GUARD_FUNCTION_SIGNATURE, CODE_PARAMETERS);
  }

  const constructorIssue = analyzeFunctionBody(fnPath);

  if (constructorIssue) {
    return constructorIssue;
  }

  // 构造函数后的连续方法赋值块。遇到第一条非方法语句即结束；之后的
  // 任何原型相关引用都会在下面的 protoRefs 检查里被拒绝。
  const methods: (MethodAssignment & {
    key: string;
    rhsPath: NodePath<t.FunctionExpression>;
  })[] = [];
  const methodKeys = new Set<string>();

  for (let index = 1; index < bodyPaths.length; index++) {
    const bodyPath = bodyPaths[index];

    if (!bodyPath) {
      break;
    }

    const methodSite = readMethodAssignment(bodyPath, candidate);

    if (!methodSite) {
      break;
    }

    const validation = validateMethodAssignment(methodSite, methodKeys);

    if (!validation.ok) {
      return validation;
    }

    const key = methodSite.key;

    if (!key) {
      return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_METHOD);
    }

    const rhsPath = methodSite.rhsPath;

    if (!rhsPath.isFunctionExpression()) {
      return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_METHOD);
    }

    methods.push({ ...methodSite, key, rhsPath });
    methodKeys.add(key);
  }

  const methodStatementNodes = new Set<t.Statement>(
    methods.map((methodSite) => methodSite.statementNode)
  );
  const methodMemberNodes = new Set(
    methods.map((methodSite) => methodSite.memberNode)
  );

  // 原型引用：只允许出现在连续方法赋值块的 LHS。
  const reflectionAliases = collectReflectionAliases(programPath);

  for (const refPath of candidate.protoRefs) {
    const protoPath = getPrototypeMemberPath(refPath);

    if (!protoPath) {
      continue;
    }

    const classification = classifyPrototypeUse(protoPath, reflectionAliases);

    if (!isMethodAssignmentClassification(classification)) {
      return classification;
    }

    {
      const statementNode = getEnclosingStatementNode(
        classification.assignmentPath
      );

      if (statementNode && methodStatementNodes.has(statementNode)) {
        continue;
      }

      if (isValidMethodAssignmentExpression(classification)) {
        return reject(GUARD_HOISTING, CODE_NON_CONTIGUOUS_METHODS);
      }

      return reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_METHOD);
    }
  }

  // 构造器引用的其它用法：只允许 `new Foo(...)`。
  for (const refPath of binding.referencePaths) {
    if (isPrototypeReference(refPath)) {
      continue;
    }

    const issue = classifyConstructorReference(refPath);

    if (issue) {
      return issue;
    }
  }

  // 全程序 / 整个封闭作用域的观测盲区守卫。
  const scopeIssue = findScopeObservations(programPath, {
    methodNames: methodKeys,
    allowedMemberNodes: methodMemberNodes,
    allowedPrototypeNodes: new Set(
      methods.map((methodSite) => methodSite.protoPath.node)
    ),
  });

  if (scopeIssue) {
    return scopeIssue;
  }

  const evaluation: ClassEvaluationResult = {
    ok: true,
    classDecl: buildClassDeclaration(candidate, methods),
    methodCount: methods.length,
    assignmentPaths: methods.map((methodSite) => methodSite.statementPath),
  };

  return evaluation;
}

function isMethodAssignmentClassification(
  value: ReturnType<typeof classifyPrototypeUse>
): value is Extract<
  ReturnType<typeof classifyPrototypeUse>,
  { kind: "assignment" }
> {
  return "kind" in value && value.kind === "assignment";
}
