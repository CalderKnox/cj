import * as t from "@babel/types";

import {
  buildDominatorTree,
  buildPostDominatorTree,
} from "./dominator-tree.js";

const MAX_STATES = 512;
const MAX_STATEMENTS = 4096;
const EXIT = "\u0000dispatcher-exit";

interface CaseTarget {
  target?: string;
}

interface CaseEntry {
  kind: string;
  body?: t.Statement[];
  test?: t.Expression;
  target?: string;
  terminal?: t.Statement;
  consequent?: CaseTarget;
  alternate?: CaseTarget;
  node?: t.SwitchCase;
}

interface CaseCollection {
  list: Map<string, CaseEntry>;
  hasDefault: boolean;
}

interface StateGraph {
  nodes: string[];
  entry: string;
  successors: Map<string, string[]>;
  states: Map<string, CaseEntry>;
}

interface NaturalLoop {
  from: string;
  exit: string;
  test?: t.Expression;
  continueOnConsequent: boolean;
  body: t.Statement[];
}

interface Budget {
  states: number;
  statements: number;
}

/**
 * 基于支配树把 switch 状态机还原成结构化语句。
 *
 * 每一步都使用两类证明：
 * - 前向支配树：识别回边（`to` 支配 `from`）。只有“单入口自然循环”可以
 *   还原：头节点是一个条件转移，一条边回到循环体、另一条边离开循环；
 *   循环体只有一个前驱（头）和一个后继（头）；离开状态只能由头到达。
 *   头节点必须没有前置语句，这样 `while (test)` 与“先求值 test 再决定”
 *   的顺序一致。其余环（无出口、多入口、循环体内再分支）仍拒绝还原。
 *   不可达状态若带 `var` 声明也拒绝（删除会改变绑定存在性）。
 * - 后支配树：条件状态（`if (test) state = A; else state = B`）的最近后
 *   支配节点就是两条路径的汇合点；在汇合点之前分别展开分支，汇合点之后
 *   只展开一次，从而恢复 `if / else` 与共享尾部。
 *
 * 展开是保守的：任何无法用上述结构表达的状态图（fallthrough、不支持的环、
 * 无法到达出口、预算溢出）都返回 `null`，调用方保持原结构。
 */
export function reconstructControlFlow(
  cases: CaseCollection,
  entryKey: string
) {
  const graph = buildStateGraph(cases, entryKey);

  if (!graph) {
    return null;
  }

  const dominance = buildDominatorTree(graph);

  if (dominance.reversePostorder.length === 0) {
    return null;
  }

  const predecessors = collectPredecessors(graph);
  const loops = new Map<string, NaturalLoop>();

  for (const edge of dominance.backEdges) {
    const loop = analyzeNaturalLoop(graph, predecessors, edge);

    if (!loop || loops.has(edge.to)) {
      return null;
    }

    loops.set(edge.to, loop);
  }

  if (!hasNoDroppedVar(cases, dominance.reachable)) {
    return null;
  }

  const postDominance = buildPostDominatorTree({
    nodes: graph.nodes,
    exit: EXIT,
    successors: graph.successors,
  });

  for (const id of dominance.reachable) {
    if (!postDominance.reachable.has(id)) {
      return null;
    }
  }

  const budget: Budget = { states: 0, statements: 0 };

  const statements = emitRegion(
    graph,
    postDominance,
    graph.entry,
    EXIT,
    budget,
    loops
  );

  return statements && statements.length > 0 ? statements : null;
}

/** 反向邻接表：每个状态由哪些状态转移而来。 */
function collectPredecessors(graph: StateGraph) {
  const predecessors = new Map<string, string[]>(
    graph.nodes.map((id) => [id, []])
  );

  for (const [from, targets] of graph.successors) {
    for (const to of targets) {
      predecessors.get(to)?.push(from);
    }
  }

  return predecessors;
}

/**
 * 把一条回边识别为可还原的单入口自然循环。
 *
 * 只接受下面这种“头 → 体 → 头”的两状态循环：
 *
 *     case HEAD: if (test) state = BODY; else state = EXIT; continue;
 *     case BODY: ...; state = HEAD; continue;                  // 单后继
 *     case EXIT: ...
 *
 * 头节点没有前置语句（否则 `while (test)` 会在头语句之前求值 test，改变
 * 顺序）；循环体只有一个前驱和一个后继；EXIT 只能由头到达。任一条件不满足
 * 就返回 null，调用方保持原始结构。
 */
function analyzeNaturalLoop(
  graph: StateGraph,
  predecessors: Map<string, string[]>,
  edge: { from: string; to: string }
) {
  const { from, to } = edge;
  const header = graph.states.get(to);
  const body = graph.states.get(from);

  if (!header || !body) {
    return null;
  }

  if (header.kind !== "branch" || body.kind !== "jump") {
    return null;
  }

  if ((header.body?.length ?? 0) > 0 || body.target !== to) {
    return null;
  }

  const bodySuccessors = graph.successors.get(from) ?? [];

  if (bodySuccessors.length !== 1 || bodySuccessors[0] !== to) {
    return null;
  }

  const bodyPredecessors = predecessors.get(from) ?? [];

  if (bodyPredecessors.length !== 1 || bodyPredecessors[0] !== to) {
    return null;
  }

  const headerPredecessors = predecessors.get(to) ?? [];

  if (headerPredecessors.length !== 1 || headerPredecessors[0] !== from) {
    return null;
  }

  const consequent = header.consequent?.target;
  const alternate = header.alternate?.target;
  let exit: string | undefined;
  let continueOnConsequent: boolean;

  if (consequent === from && alternate !== from) {
    exit = alternate;
    continueOnConsequent = true;
  } else if (alternate === from && consequent !== from) {
    exit = consequent;
    continueOnConsequent = false;
  } else {
    return null;
  }

  if (exit == null || exit === to || exit === from || !graph.states.has(exit)) {
    return null;
  }

  const exitPredecessors = predecessors.get(exit) ?? [];

  if (exitPredecessors.length !== 1 || exitPredecessors[0] !== to) {
    return null;
  }

  const loop: NaturalLoop = {
    from,
    exit,
    test: header.test,
    continueOnConsequent,
    body: body.body ?? [],
  };

  return loop;
}

function buildStateGraph(cases: CaseCollection, entryKey: string) {
  const resolve = (key: string) =>
    cases.list.has(key) ? key : cases.hasDefault ? "default" : null;

  const entry = resolve(entryKey);

  if (entry == null) {
    return null;
  }

  const nodes = [...cases.list.keys(), EXIT];
  const successors = new Map<string, string[]>(nodes.map((id) => [id, []]));
  const states = new Map<string, CaseEntry>();

  for (const [key, parsed] of cases.list) {
    const targets = transitionTargets(parsed, resolve);

    if (!targets) {
      return null;
    }

    successors.get(key)?.push(...new Set(targets));
    states.set(key, withResolvedTargets(parsed, targets));
  }

  successors.set(EXIT, []);

  return { nodes, entry, successors, states };
}

/** 把转移目标解析为实际 case key（必要时落到 default），供展开阶段使用。 */
function withResolvedTargets(parsed: CaseEntry, targets: string[]) {
  if (parsed.kind === "jump") {
    return { ...parsed, target: targets[0] };
  }

  if (parsed.kind === "branch") {
    if (targets[0] === targets[1]) {
      // 两侧落到同一状态：只需保留 test 的求值，随后直接跳转。
      const evaluation = parsed.test ? [testEvaluation(parsed.test)] : [];

      return {
        kind: "jump",
        body: [...(parsed.body ?? []), ...evaluation],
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

function testEvaluation(test: t.Expression) {
  return t.expressionStatement(t.unaryExpression("void", test));
}

function transitionTargets(
  parsed: CaseEntry,
  resolve: (key: string) => string | null
) {
  if (parsed.kind === "terminal") {
    return [EXIT];
  }

  if (parsed.kind === "jump") {
    if (parsed.target == null) {
      return null;
    }

    const target = resolve(parsed.target);

    return target == null ? null : [target];
  }

  if (parsed.kind === "branch") {
    const consequentTarget = parsed.consequent?.target;
    const alternateTarget = parsed.alternate?.target;

    if (consequentTarget == null || alternateTarget == null) {
      return null;
    }

    const consequent = resolve(consequentTarget);
    const alternate = resolve(alternateTarget);

    return consequent == null || alternate == null
      ? null
      : [consequent, alternate];
  }

  return null;
}

function hasNoDroppedVar(cases: CaseCollection, reachable: Set<string>) {
  for (const [key, parsed] of cases.list) {
    if (reachable.has(key)) {
      continue;
    }

    for (const statement of parsed.node?.consequent ?? []) {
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
function emitRegion(
  graph: StateGraph,
  postDominance: ReturnType<typeof buildPostDominatorTree>,
  start: string,
  stop: string,
  budget: Budget,
  loops: Map<string, NaturalLoop>
) {
  const statements: t.Statement[] = [];
  const seen = new Set<string>();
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

    if (!state) {
      return null;
    }

    const body = (state.body ?? []).map((statement) =>
      t.cloneNode(statement, true)
    );

    statements.push(...body);
    budget.statements += body.length;

    if (budget.statements > MAX_STATEMENTS) {
      return null;
    }

    if (state.kind === "terminal") {
      if (!state.terminal) {
        return null;
      }

      statements.push(t.cloneNode(state.terminal, true));

      return statements;
    }

    if (state.kind === "jump") {
      if (state.target == null) {
        return null;
      }

      current = state.target;
      continue;
    }

    const loop = loops.get(current);

    if (loop) {
      const loopBody = loop.body.map((statement) =>
        t.cloneNode(statement, true)
      );

      seen.add(loop.from);
      budget.states += 1;
      budget.statements += loopBody.length + 1;

      if (budget.states > MAX_STATES || budget.statements > MAX_STATEMENTS) {
        return null;
      }

      const loopTest = loop.test;

      if (!loopTest) {
        return null;
      }

      const test = loop.continueOnConsequent
        ? t.cloneNode(loopTest, true)
        : t.unaryExpression("!", t.cloneNode(loopTest, true));

      statements.push(t.whileStatement(test, t.blockStatement(loopBody)));
      current = loop.exit;
      continue;
    }

    const join = postDominance.idom.get(current);

    if (join == null) {
      return null;
    }

    const consequentTarget = state.consequent?.target;
    const alternateTarget = state.alternate?.target;

    if (consequentTarget == null || alternateTarget == null) {
      return null;
    }

    const consequent = emitRegion(
      graph,
      postDominance,
      consequentTarget,
      join,
      budget,
      loops
    );

    if (!consequent) {
      return null;
    }

    const alternate = emitRegion(
      graph,
      postDominance,
      alternateTarget,
      join,
      budget,
      loops
    );

    if (!alternate) {
      return null;
    }

    if (!state.test) {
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
