import type { Binding } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";
import { getVarScope } from "@cj/core/utils/scope.js";

import { removeStatementOrEmpty } from "../statement/index.js";
import type {
  AssignmentCandidate,
  DeclarationEntry,
} from "./collect-candidates.js";
import { tryFoldAdjacentStatement } from "./fold-adjacent.js";
import { tryMoveDeclarationToAssignment } from "./move-to-assignment.js";

/**
 * 处理单条声明：逐个 declarator 尝试“紧邻合并”或“声明下移”。
 *
 * 返回本声明是否发生了修改。
 */
export function processDeclaration(
  entry: DeclarationEntry,
  assignments: ReadonlyMap<Binding, AssignmentCandidate>
) {
  const { declPath, hostPath, isExport } = entry;
  let changed = false;

  let index = 0;

  while (isAlive(declPath) && index < declPath.node.declarations.length) {
    const declarator = declPath.node.declarations[index];

    if (!declarator) {
      break;
    }

    if (!t.isIdentifier(declarator.id) || declarator.init) {
      index++;
      continue;
    }

    const { name } = declarator.id;
    const binding = declPath.scope.getBinding(name);

    if (!binding) {
      index++;
      continue;
    }

    // 只处理真正的 var / let 声明。参数、函数声明、class 等不改。
    if (binding.kind !== "var" && binding.kind !== "let") {
      index++;
      continue;
    }

    // var 必须确实属于当前函数作用域；let 必须属于当前块作用域。
    if (
      binding.kind === "var" &&
      binding.scope !== getVarScope(declPath.scope)
    ) {
      index++;
      continue;
    }

    // 1) 下一条语句恰好就是 `x = ...`：就地合并进 declarator
    if (tryFoldAdjacentStatement(declPath, hostPath, index, name, binding)) {
      changed = true;
      index++;
      continue;
    }

    // 2) var 且赋值在别处：把 var 下移到赋值语句（移动声明，不移动赋值）
    if (binding.kind === "var" && !isExport) {
      const candidate = assignments.get(binding);

      if (
        candidate &&
        tryMoveDeclarationToAssignment(
          declPath,
          index,
          name,
          binding,
          candidate
        )
      ) {
        changed = true;
        // declarator 已被移除，index 位置现在是下一个 declarator
        continue;
      }
    }

    index++;
  }

  // 所有 declarator 都被合并走了，删除空声明语句
  if (
    isAlive(declPath) &&
    declPath.node.declarations.length === 0 &&
    !isExport
  ) {
    removeStatementOrEmpty(declPath);
    changed = true;
  }

  return changed;
}
