import * as t from "@babel/types";

const MAX_STATES = 512;

/**
 * 沿状态转移图展开成顺序语句。
 *
 * 要求从入口开始无环、无歧义；未展开 case 若带 `var` 声明则放弃
 * （删除它会改变函数作用域中的绑定存在性）。
 */
export function linearize(cases, entryKey) {
  const visited = new Set();
  const statements = [];
  let key = entryKey;

  for (let step = 0; step < MAX_STATES; step++) {
    const selectedKey = cases.list.has(key) ? key : cases.hasDefault ? "default" : null;

    if (selectedKey == null || visited.has(selectedKey)) return null;
    visited.add(selectedKey);

    const current = cases.list.get(selectedKey);
    if (!current) return null;

    statements.push(...current.body);

    if (current.terminal) {
      statements.push(current.terminal);
      if (hasDroppedVar(cases, visited)) return null;
      return statements;
    }

    key = current.nextKey;
  }

  return null;
}

function hasDroppedVar(cases, visited) {
  for (const [key, parsed] of cases.list) {
    if (visited.has(key)) continue;

    let found = false;
    for (const statement of parsed.node.consequent) {
      t.traverseFast(statement, (node) => {
        if (t.isVariableDeclaration(node) && node.kind === "var") found = true;
      });
    }

    if (found) return true;
  }

  return false;
}
