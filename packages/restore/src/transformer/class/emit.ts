import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

interface ClassEmitCandidate {
  name: string;
  fnPath: NodePath<t.FunctionDeclaration>;
}

interface ClassMethodSite {
  key: string;
  rhsPath: NodePath<t.FunctionExpression>;
}

interface ClassEvaluation {
  assignmentPaths: readonly NodePath[];
  classDecl: t.ClassDeclaration;
}

/**
 * Class 节点构造与 AST 替换。
 *
 * 节点构造是纯函数；`applyCandidate` 只做已经通过全部守卫的替换。
 */

/**
 * 构造 class 声明。只在这里创建新节点，调用方在通过全部守卫后才替换。
 *
 * @param {object} candidate
 * @param {object[]} methods
 * @returns {import("@babel/types").ClassDeclaration}
 */
export function buildClassDeclaration(
  candidate: ClassEmitCandidate,
  methods: readonly ClassMethodSite[]
) {
  const fnNode = candidate.fnPath.node;
  const constructorMethod = t.classMethod(
    "constructor",
    t.identifier("constructor"),
    fnNode.params.map((param) => t.cloneNode(param, true)),
    cloneBlock(fnNode.body),
    false,
    false
  );
  const methodNodes = methods.map((methodSite) => {
    const fn = methodSite.rhsPath.node;

    return t.classMethod(
      "method",
      t.identifier(methodSite.key),
      fn.params.map((param) => t.cloneNode(param, true)),
      cloneBlock(fn.body),
      false,
      false
    );
  });
  const classDecl = t.classDeclaration(
    t.identifier(candidate.name),
    null,
    t.classBody([constructorMethod, ...methodNodes])
  );

  t.inherits(classDecl, fnNode);

  return classDecl;
}

/** 替换函数声明并删除已吸收进 class body 的原型方法赋值。 */
export function applyCandidate(
  candidate: ClassEmitCandidate,
  evaluation: ClassEvaluation
) {
  const parentPath = candidate.fnPath.parentPath;

  if (
    !isAlive(candidate.fnPath) ||
    !parentPath?.node ||
    !parentPath.isBlockStatement()
  ) {
    return;
  }

  for (const statementPath of evaluation.assignmentPaths) {
    if (isAlive(statementPath)) {
      statementPath.remove();
    }
  }

  if (!isAlive(candidate.fnPath)) {
    return;
  }

  // FunctionDeclaration 是 hoisted var-like，ClassDeclaration 是 lexical
  // block-scoped；直接 `replaceWith` 会让 Babel 在重建作用域时同时看到旧
  // binding 与新 binding 并报 "Duplicate declaration"。先 remove 掉函数
  // 声明（注销旧 binding），再在同一个首语句位置插入 class 声明。
  candidate.fnPath.remove();
  parentPath.unshiftContainer("body", evaluation.classDecl);
}

function cloneBlock(blockNode: t.BlockStatement) {
  return t.blockStatement(
    blockNode.body.map((statement) => t.cloneNode(statement, true)),
    (blockNode.directives ?? []).map((directive) =>
      t.cloneNode(directive, true)
    )
  );
}
