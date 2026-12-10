import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import { collectCandidates } from "./collect-candidates.js";
import { processDeclaration } from "./process-declaration.js";

/**
 * 执行一轮“收集 -> 逐声明处理”，返回是否发生修改。
 */
export function runPass(programPath: NodePath<t.Program>) {
  const { declarations, assignments } = collectCandidates(programPath);

  let changed = false;

  for (const entry of declarations) {
    if (!isAlive(entry.declPath)) {
      continue;
    }

    if (processDeclaration(entry, assignments)) {
      changed = true;
    }
  }

  return changed;
}
