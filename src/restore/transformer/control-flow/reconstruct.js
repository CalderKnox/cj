import * as t from "@babel/types";

import {
  buildDominatorTree,
  buildPostDominatorTree,
} from "./dominator-tree.js";

const MAX_STATES = 512;
const MAX_STATEMENTS = 4096;
const EXIT = "\u0000dispatcher-exit";

/**
 * 基于支配树把 switch 状态机还原成结构化语句。
 *
 * 每一步都使用两类证明：
 * - 前向支配树：若可达状态图存在回边（`to` 支配 `from`），说明有循环，
 *   拒绝还原；不可达状态若带 `var` 声明也拒绝（删除会改变绑定存在性）。
 * - 后支配树：条件状态（`if (test) state = A; else state = B`）的最近后
 *   支配节点就是两条路径的汇合点；在汇合点之前分别展开分支，汇合点之后
 *   只展开一次，从而恢复 `if / else` 与共享尾部。
 *
 * 展开是保守的：任何无法用上述结构表达的状态图（fallthrough、环、无法到达
 * 出口、预算溢出）都返回 `null`，调用方保持原结构。
 *
 * @param {{ list: Map<string, object>, hasDefault: boolean }} cases
 * @param {string} entryKey
 * @returns {import("@babel/types").Statement[] | null}
 */
export function reconstructControlFlow(cases, entryKey) {
  const graph = buildStateGraph(cases, entryKey);

  if (!graph) {
    return null;
  }

  const dominance = buildDominatorTree(graph);

  if (dominance.reversePostorder.length === 0) {
    return null;
  }

  if (dominance.backEdges.length > 0) {
    return null;
  }

  if (!hasNoDroppedVar(cases, dominance.reachable)) {
    return null;
  }

  const postDominance = buildPostDominatorTree({ ...graph, exit: EXIT });

  for (const id of dominance.reachable) {
    if (!postDominance.reachable.has(id)) {
      return null;
    }
  }

  const budget = { states: 0, statements: 0 };

  const statements = emitRegion(
    graph,
    postDominance,
    graph.entry,
    EXIT,
    budget
  );

  return statements && statements.length > 0 ? statements : null;
}

function buildStateGraph(cases, entryKey) {
  const resolve = (key) =>
    cases.list.has(key) ? key : cases.hasDefault ? "default" : null;

  const entry = resolve(entryKey);

  if (entry == null) {
    return null;
  }

  const nodes = [...cases.list.keys(), EXIT];
  const successors = new Map(nodes.map((id) => [id, []]));
  const states = new Map();

  for (const [key, parsed] of cases.list) {
    const targets = transitionTargets(parsed, resolve);

    if (!targets) {
      return null;
    }

    successors.get(key).push(...new Set(targets));
    states.set(key, withResolvedTargets(parsed, targets));
  }

  successors.set(EXIT, []);

  return { nodes, entry, successors, states };
}

/** 把转移目标解析为实际 case key（必要时落到 default），供展开阶段使用。 */
function withResolvedTargets(parsed, targets) {
  if (parsed.kind === "jump") {
    return { ...parsed, target: targets[0] };
  }

  if (parsed.kind === "branch") {
    if (targets[0] === targets[1]) {
      // 两侧落到同一状态：只需保留 test 的求值，随后直接跳转。
      return {
        kind: "jump",
        body: [...parsed.body, testEvaluation(parsed.test)],
        target: targets[0],
      };
    }

    return {
      ...parsed,
      consequent: { ...parsed.consequent, target: targets[0] },
      alternate: { ...parsed.alternate, target: targets[1] },
    };
  }

  return parsed;
}

function testEvaluation(test) {
  return t.expressionStatement(t.unaryExpression("void", test));
}

function transitionTargets(parsed, resolve) {
  if (parsed.kind === "terminal") {
    return [EXIT];
  }

  if (parsed.kind === "jump") {
    const target = resolve(parsed.target);

    return target == null ? null : [target];
  }

  if (parsed.kind === "branch") {
    const consequent = resolve(parsed.consequent.target);
    const alternate = resolve(parsed.alternate.target);

    return consequent == null || alternate == null
      ? null
      : [consequent, alternate];
  }

  return null;
}

function hasNoDroppedVar(cases, reachable) {
  for (const [key, parsed] of cases.list) {
    if (reachable.has(key)) {
      continue;
    }

    for (const statement of parsed.node.consequent) {
      let found = false;
      t.traverseFast(statement, (node) => {
        if (t.isVariableDeclaration(node) && node.kind === "var") {
          found = true;
        }
      });

      if (found) {
        return false;
      }
    }
  }

  return true;
}

/**
 * 展开 `[start, stop)` 区间。`stop` 必须是 `start` 的后支配节点，因此
 * 区间内每个节点的所有出口路径都会在 `stop` 汇合；条件分支取最近后支配
 * 节点作为本区间的汇合点，保证共享尾部只输出一次。
 */
function emitRegion(graph, postDominance, start, stop, budget) {
  const statements = [];
  const seen = new Set();
  let current = start;

  while (current !== stop) {
    if (current === EXIT || !graph.states.has(current) || seen.has(current)) {
      return null;
    }

    seen.add(current);

    budget.states += 1;

    if (budget.states > MAX_STATES) {
      return null;
    }

    const state = graph.states.get(current);
    const body = state.body.map((statement) => t.cloneNode(statement, true));
    statements.push(...body);
    budget.statements += body.length;

    if (budget.statements > MAX_STATEMENTS) {
      return null;
    }

    if (state.kind === "terminal") {
      statements.push(t.cloneNode(state.terminal, true));

      return statements;
    }

    if (state.kind === "jump") {
      current = state.target;
      continue;
    }

    const join = postDominance.idom.get(current);

    if (join == null) {
      return null;
    }

    const consequent = emitRegion(
      graph,
      postDominance,
      state.consequent.target,
      join,
      budget
    );

    if (!consequent) {
      return null;
    }

    const alternate = emitRegion(
      graph,
      postDominance,
      state.alternate.target,
      join,
      budget
    );

    if (!alternate) {
      return null;
    }

    statements.push(
      t.ifStatement(
        t.cloneNode(state.test, true),
        t.blockStatement(consequent),
        alternate.length > 0 ? t.blockStatement(alternate) : null
      )
    );
    budget.statements += 1;

    if (budget.statements > MAX_STATEMENTS) {
      return null;
    }

    current = join;
  }

  return statements;
}
