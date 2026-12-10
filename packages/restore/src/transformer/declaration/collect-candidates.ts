import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { getVarScope } from "@cj/core/utils/scope.js";

import { flattenSequenceExpression } from "../expression/index.js";

/** 待合并的 var/let 声明及其宿主语句。 */
export interface DeclarationEntry {
  declPath: NodePath<t.VariableDeclaration>;
  hostPath: NodePath<t.Statement>;
  isExport: boolean;
}

/** 语句位置上的 `binding = <rhs>` 候选。 */
export interface AssignmentCandidate {
  stmtPath: NodePath<t.ExpressionStatement>;
  elements: t.Expression[];
  index: number;
  element: t.Expression;
}

/** 一轮声明合并收集到的声明与赋值索引。 */
export interface DeclarationCandidates {
  declarations: DeclarationEntry[];
  assignments: Map<Binding, AssignmentCandidate>;
}

/**
 * 收集一轮声明合并需要的两类信息：
 * - 带无初始化器 Identifier declarator 的 var/let 声明；
 * - 每个 var Binding 在语句位置上的第一个 `binding = <rhs>` 候选。
 *
 * 用 Binding 对象作 key（而不是变量名），因为同名但不同作用域的绑定
 * 必须被视为完全不同的变量。
 */
export function collectCandidates(programPath: NodePath<t.Program>) {
  const declarations: DeclarationEntry[] = [];
  const assignments = new Map<Binding, AssignmentCandidate>();

  programPath.traverse({
    VariableDeclaration(path) {
      if (path.node.declare) {
        return;
      } // TypeScript `declare var`

      if (path.node.kind !== "var" && path.node.kind !== "let") {
        return;
      }

      const hasBareIdentifier = path.node.declarations.some(
        (declarator) => t.isIdentifier(declarator.id) && !declarator.init
      );

      if (!hasBareIdentifier) {
        return;
      }

      const parent = path.parentPath;

      if (!parent) {
        return;
      }

      // for (var x = ...; ;) / for (var x in y) / for (var x of y)
      // 这些位置的声明不能安全地移到外面
      if (parent.isForStatement() && parent.node.init === path.node) {
        return;
      }

      if (
        (parent.isForInStatement() || parent.isForOfStatement()) &&
        parent.node.left === path.node
      ) {
        return;
      }

      const isExport = parent.isExportNamedDeclaration();

      declarations.push({
        declPath: path,
        // 紧邻语句要在“声明所在的语句列表”里找；export 时列表位置
        // 属于 ExportNamedDeclaration 而不是内部的 VariableDeclaration
        hostPath: isExport ? parent : path,
        isExport,
      });
    },

    ExpressionStatement(stmtPath) {
      const elements: t.Expression[] = flattenSequenceExpression(
        stmtPath.node.expression
      );

      for (let index = 0; index < elements.length; index++) {
        const element = elements[index];

        if (
          !t.isAssignmentExpression(element) ||
          element.operator !== "=" ||
          !t.isIdentifier(element.left)
        ) {
          continue;
        }

        const { name } = element.left;
        const binding = stmtPath.scope.getBinding(name);

        if (!binding) {
          continue;
        }

        // 只索引“把 var 移到赋值处”所需的 var 绑定。
        // binding.scope === getVarScope(...) 同时保证了：
        //   - 赋值与声明属于同一个函数 / Program / StaticBlock
        //   - 赋值不是从嵌套函数里引用外层 var
        if (binding.kind !== "var") {
          continue;
        }

        if (binding.scope !== getVarScope(stmtPath.scope)) {
          continue;
        }

        // 同一个绑定只需要一个候选；第一轮合并掉之后下一轮会重新收集
        if (!assignments.has(binding)) {
          assignments.set(binding, { stmtPath, elements, index, element });
        }
      }
    },
  });

  return { declarations, assignments };
}
