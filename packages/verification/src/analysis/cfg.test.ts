import * as t from "@babel/types";
import { outgoingOfKind } from "@cj/analysis/cfg.js";
import type { CFGEdgeKind, FunctionCFG } from "@cj/analysis/cfg.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function requireFunction(functions: FunctionCFG[], name: string | null) {
  const found = findFunction(functions, name);

  if (!found) {
    throw new Error(`missing function ${name}`);
  }

  return found;
}

function requireNode(
  cfg: FunctionCFG,
  predicate: (node: FunctionCFG["nodes"][number]) => boolean,
  description: string
) {
  const found = cfg.nodes.find(predicate);

  if (!found) {
    throw new Error(`missing ${description}`);
  }

  return found;
}

function targetsOf(cfg: FunctionCFG, nodeId: number, kind: CFGEdgeKind) {
  return outgoingOfKind(cfg, nodeId, kind).map((edge) => edge.to);
}

function edgeTarget(
  cfg: FunctionCFG,
  nodeId: number,
  kind: CFGEdgeKind,
  index = 0
) {
  return defined(outgoingOfKind(cfg, nodeId, kind)[index]).to;
}

function testOfIdentifier(cfg: FunctionCFG, name: string) {
  return requireNode(
    cfg,
    (node) =>
      node.kind === "test" &&
      t.isIdentifier(node.node) &&
      node.node.name === name,
    `test ${name}`
  );
}

function returnWithValue(cfg: FunctionCFG, value: number) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "return" || !t.isReturnStatement(node.node)) {
        return false;
      }

      return (
        t.isNumericLiteral(node.node.argument) &&
        node.node.argument.value === value
      );
    },
    `return ${value}`
  );
}

function returnOfIdentifier(cfg: FunctionCFG, name: string) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "return" || !t.isReturnStatement(node.node)) {
        return false;
      }

      return (
        t.isIdentifier(node.node.argument) && node.node.argument.name === name
      );
    },
    `return ${name}`
  );
}

function throwWithValue(cfg: FunctionCFG, value: number) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "throw" || !t.isThrowStatement(node.node)) {
        return false;
      }

      return (
        t.isNumericLiteral(node.node.argument) &&
        node.node.argument.value === value
      );
    },
    `throw ${value}`
  );
}

function throwOfIdentifier(cfg: FunctionCFG, name: string) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "throw" || !t.isThrowStatement(node.node)) {
        return false;
      }

      return (
        t.isIdentifier(node.node.argument) && node.node.argument.name === name
      );
    },
    `throw ${name}`
  );
}

function jumpNode(
  cfg: FunctionCFG,
  kind: "break" | "continue",
  label: string | null
) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== kind) {
        return false;
      }

      if (kind === "break") {
        return (
          t.isBreakStatement(node.node) &&
          (node.node.label?.name ?? null) === label
        );
      }

      return (
        t.isContinueStatement(node.node) &&
        (node.node.label?.name ?? null) === label
      );
    },
    `${kind} ${label ?? "(unlabelled)"}`
  );
}

function calledStatement(cfg: FunctionCFG, name: string) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "statement" || !t.isExpressionStatement(node.node)) {
        return false;
      }

      const { expression } = node.node;

      return (
        t.isCallExpression(expression) &&
        t.isIdentifier(expression.callee, { name })
      );
    },
    `statement calling ${name}`
  );
}

function finallyCalling(cfg: FunctionCFG, name: string) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "finally" || !t.isBlockStatement(node.node)) {
        return false;
      }

      return node.node.body.some((statement) => {
        if (!t.isExpressionStatement(statement)) {
          return false;
        }

        const { expression } = statement;

        return (
          t.isCallExpression(expression) &&
          t.isIdentifier(expression.callee, { name })
        );
      });
    },
    `finally calling ${name}`
  );
}

function finallyReturning(cfg: FunctionCFG, value: number) {
  return requireNode(
    cfg,
    (node) => {
      if (node.kind !== "finally" || !t.isBlockStatement(node.node)) {
        return false;
      }

      return node.node.body.some(
        (statement) =>
          t.isReturnStatement(statement) &&
          t.isNumericLiteral(statement.argument) &&
          statement.argument.value === value
      );
    },
    `finally returning ${value}`
  );
}

function expectNoDuplicateEdges(cfg: FunctionCFG) {
  const seen = new Set<string>();

  for (const edge of cfg.edges) {
    const key = `${edge.from}|${edge.to}|${edge.kind}`;

    expect(seen.has(key), `duplicate CFG edge ${key}`).toBe(false);

    seen.add(key);
  }
}

/** 从 start 沿 CFG 边做一次可达性检查，返回可达节点 id 集合。 */
function reachableFrom(cfg: FunctionCFG, start: number) {
  const seen = new Set([start]);
  const queue = [start];

  for (let index = 0; index < queue.length; index++) {
    const current = defined(queue[index]);

    for (const edge of cfg.successors.get(current) ?? []) {
      if (seen.has(edge.to)) {
        continue;
      }

      seen.add(edge.to);
      queue.push(edge.to);
    }
  }

  return seen;
}

describe("cfg", () => {
  it("builds a program CFG and a separate CFG per nested function", () => {
    const fixture = buildFixture(`
      function outer(a) { return inner(a); }
      function inner(b) { return b + 1; }
    `);

    expect(fixture.program.kind).toBe("program");
    expect(fixture.program.nodes.length).toBeGreaterThan(2);
    expect(fixture.functions).toHaveLength(1 + 1 + 1);
    expect(requireFunction(fixture.functions, "outer")).toBeTruthy();
    expect(requireFunction(fixture.functions, "inner")).toBeTruthy();
    expect(fixture.program.unreachable).toEqual([]);
  });

  it("builds a CFG for functions declared in catch parameter defaults", () => {
    const fixture = buildFixture(`
      function outer() {
        try { work(); } catch ({ handler = function fallback() { return 1; } }) {
          handler();
        }
      }
    `);
    const fallback = requireFunction(fixture.functions, "fallback");

    expect(fallback.kind).toBe("function");
    expect(fixture.functionByNode.get(fallback.node)).toBe(fallback);
  });

  it("connects if / else through true, false and merge edges", () => {
    const fixture = buildFixture(
      `function f(a) { if (a) { return 1; } return 2; }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));

    expect(outgoingOfKind(cfg, test.id, "true")).toHaveLength(1);
    expect(outgoingOfKind(cfg, test.id, "false")).toHaveLength(1);
    expect(cfg.unreachable).toEqual([]);
  });

  it("marks code after an unconditional return as unreachable", () => {
    const fixture = buildFixture(`function f() { return 1; } function g() {}`);
    const f = requireFunction(fixture.functions, "f");

    expect(f.unreachable).toEqual([]);

    const dead = buildFixture(`function h() { return 1; return 2; }`);
    const h = requireFunction(dead.functions, "h");

    expect(h.unreachable.length).toBeGreaterThan(0);
  });

  it("models loop back edges and break targets", () => {
    const fixture = buildFixture(`
      function f(n) { let total = 0; while (n > 0) { if (n === 3) break; total += n; n--; } return total; }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const backEdges = cfg.edges.filter((edge) => edge.kind === "back");
    const breakEdges = cfg.edges.filter((edge) => edge.kind === "break");

    expect(backEdges.length).toBeGreaterThan(0);
    expect(breakEdges.length).toBeGreaterThan(0);
    expect(cfg.unreachable).toEqual([]);
  });

  it("models switch fallthrough, default and break", () => {
    const fixture = buildFixture(`
      function f(x) { switch (x) { case 1: x = 2; case 2: x = 3; break; default: x = 4; } return x; }
    `);

    const cfg = requireFunction(fixture.functions, "f");

    expect(cfg.nodes.filter((node) => node.kind === "case")).toHaveLength(3);
    expect(cfg.edges.some((edge) => edge.kind === "break")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("keeps catch and finally reachable", () => {
    const fixture = buildFixture(`
      function f() { try { return 1; } catch (e) { return 2; } finally { console.log(3); } }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const kinds = new Set(cfg.nodes.map((node) => node.kind));

    expect(kinds.has("try")).toBe(true);
    expect(kinds.has("catch")).toBe(true);
    expect(kinds.has("finally")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("routes a try throw to catch entry and returns to the function exit", () => {
    const fixture = buildFixture(`
      function f(x) { try { if (x) throw 1; return "ok"; } catch (e) { return "caught"; } }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const tryStart = defined(cfg.nodes.find((node) => node.kind === "try"));
    const catchEntry = defined(cfg.nodes.find((node) => node.kind === "catch"));
    const throwNode = defined(cfg.nodes.find((node) => node.kind === "throw"));
    const returns = cfg.nodes.filter((node) => node.kind === "return");

    // try 入口同时有正常后继边与进入 catch 的 throw 边。
    const nextEdges = outgoingOfKind(cfg, tryStart.id, "next");

    expect(nextEdges).toHaveLength(1);
    expect(defined(nextEdges[0]).to).not.toBe(catchEntry.id);

    const throwEdge = defined(outgoingOfKind(cfg, tryStart.id, "throw")[0]);

    expect(throwEdge.to).toBe(catchEntry.id);

    // 显式 throw 进入 catch 入口，而不是函数 exit。
    expect(
      outgoingOfKind(cfg, throwNode.id, "throw").map((edge) => edge.to)
    ).toEqual([catchEntry.id]);

    // try 与 catch 中的 return 都直接连到函数 exit。
    expect(returns).toHaveLength(2);

    for (const ret of returns) {
      expect(
        outgoingOfKind(cfg, ret.id, "return").map((edge) => edge.to)
      ).toEqual([cfg.exit]);
    }

    // 无 finally 时 catch 出口仍可达函数 exit。
    expect(reachableFrom(cfg, catchEntry.id).has(cfg.exit)).toBe(true);
  });

  it("routes a try return through finally and lets a finalizer return override it", () => {
    const fixture = buildFixture(
      `function f() { try { return 1; } finally { return 2; } }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const tryStart = defined(cfg.nodes.find((node) => node.kind === "try"));
    const finallyEntry = defined(
      cfg.nodes.find((node) => node.kind === "finally")
    );
    const tryReturn = returnWithValue(cfg, 1);
    const finallyReturn = returnWithValue(cfg, 2);

    // finally 经 try 入口保守可达。
    expect(
      outgoingOfKind(cfg, tryStart.id, "next").map((edge) => edge.to)
    ).toContain(finallyEntry.id);
    expect(cfg.reachable.has(finallyEntry.id)).toBe(true);

    // try 的 return 先进入 finally，而不是直连函数 exit。
    expect(targetsOf(cfg, tryReturn.id, "return")).toEqual([finallyEntry.id]);
    // finally 的 return 覆盖待完成的 return，直接连到函数 exit。
    expect(targetsOf(cfg, finallyReturn.id, "return")).toEqual([cfg.exit]);
    // finally 总是异常完成，待完成的 return 不沿 finally 正常出口恢复。
    expect(outgoingOfKind(cfg, finallyEntry.id, "return")).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("routes a try throw through finally before a finalizer throw exits", () => {
    const fixture = buildFixture(
      `function f() { try { throw 1; } finally { throw 2; } }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const tryStart = defined(cfg.nodes.find((node) => node.kind === "try"));
    const finallyEntry = defined(
      cfg.nodes.find((node) => node.kind === "finally")
    );
    const tryThrow = throwWithValue(cfg, 1);
    const finallyThrow = throwWithValue(cfg, 2);

    // finally 经 try 入口保守可达。
    expect(
      outgoingOfKind(cfg, tryStart.id, "next").map((edge) => edge.to)
    ).toContain(finallyEntry.id);
    expect(cfg.reachable.has(finallyEntry.id)).toBe(true);

    // try 的 throw 先进入 finally，而不是直连函数 exit。
    expect(targetsOf(cfg, tryThrow.id, "throw")).toEqual([finallyEntry.id]);
    expect(outgoingOfKind(cfg, tryThrow.id, "throw-out")).toEqual([]);
    // finally 的 throw 覆盖待完成的 throw，随后离开函数。
    expect(targetsOf(cfg, finallyThrow.id, "throw-out")).toEqual([cfg.exit]);
    expect(outgoingOfKind(cfg, finallyThrow.id, "throw")).toEqual([]);
    // finally 总是异常完成，待完成目标不由 finally 入口恢复。
    expect(outgoingOfKind(cfg, finallyEntry.id, "throw")).toEqual([]);
    expect(outgoingOfKind(cfg, finallyEntry.id, "throw-out")).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("routes a try break through finally before reaching the loop exit", () => {
    const fixture = buildFixture(
      `function f() { while (1) { try { break; } finally { g(); } } }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));
    const loopExit = edgeTarget(cfg, test.id, "false");
    const tryStart = defined(cfg.nodes.find((node) => node.kind === "try"));
    const finallyEntry = defined(
      cfg.nodes.find((node) => node.kind === "finally")
    );
    const breakNode = jumpNode(cfg, "break", null);
    const finallyCall = calledStatement(cfg, "g");

    // finally 经 try 入口保守可达。
    expect(
      outgoingOfKind(cfg, tryStart.id, "next").map((edge) => edge.to)
    ).toContain(finallyEntry.id);
    expect(cfg.reachable.has(finallyEntry.id)).toBe(true);

    // break 先进入 finally；正常完成的 finally 再把 break 恢复到循环出口。
    expect(targetsOf(cfg, breakNode.id, "break")).toEqual([finallyEntry.id]);
    expect(targetsOf(cfg, finallyCall.id, "break")).toEqual([loopExit]);

    const seen = reachableFrom(cfg, breakNode.id);

    expect(seen.has(finallyEntry.id)).toBe(true);
    expect(seen.has(loopExit)).toBe(true);

    expectNoDuplicateEdges(cfg);
  });

  it("routes a catch return through finally and resumes the pending return", () => {
    const fixture = buildFixture(`
      function f(x) {
        try { work(); } catch (e) { return e; } finally { cleanup(); }
        return 0;
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const tryStart = defined(cfg.nodes.find((node) => node.kind === "try"));
    const catchEntry = defined(cfg.nodes.find((node) => node.kind === "catch"));
    const finallyEntry = defined(
      cfg.nodes.find((node) => node.kind === "finally")
    );
    const catchReturn = returnOfIdentifier(cfg, "e");
    const cleanup = calledStatement(cfg, "cleanup");
    const normalReturn = returnWithValue(cfg, 0);

    expect(targetsOf(cfg, tryStart.id, "throw")).toEqual([catchEntry.id]);
    expect(targetsOf(cfg, catchReturn.id, "return")).toEqual([finallyEntry.id]);
    expect(targetsOf(cfg, cleanup.id, "return")).toEqual([cfg.exit]);
    expect(reachableFrom(cfg, cleanup.id).has(normalReturn.id)).toBe(true);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("routes a caught throw into catch before finally", () => {
    const fixture = buildFixture(
      `function f() { try { throw 1; } catch (e) { return e; } finally { cleanup(); } }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const catchEntry = defined(cfg.nodes.find((node) => node.kind === "catch"));
    const finallyEntry = defined(
      cfg.nodes.find((node) => node.kind === "finally")
    );
    const throwNode = throwWithValue(cfg, 1);
    const catchReturn = returnOfIdentifier(cfg, "e");
    const cleanup = calledStatement(cfg, "cleanup");

    // throw 先由 catch 截获，不直接进入 finally。
    expect(targetsOf(cfg, throwNode.id, "throw")).toEqual([catchEntry.id]);
    expect(outgoingOfKind(cfg, throwNode.id, "throw-out")).toEqual([]);
    expect(targetsOf(cfg, catchReturn.id, "return")).toEqual([finallyEntry.id]);
    expect(targetsOf(cfg, cleanup.id, "return")).toEqual([cfg.exit]);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("routes a throw from catch through finally before leaving the function", () => {
    const fixture = buildFixture(
      `function f() { try { work(); } catch (e) { throw e; } finally { cleanup(); } }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const finallyEntry = defined(
      cfg.nodes.find((node) => node.kind === "finally")
    );
    const throwNode = throwOfIdentifier(cfg, "e");
    const cleanup = calledStatement(cfg, "cleanup");

    expect(targetsOf(cfg, throwNode.id, "throw")).toEqual([finallyEntry.id]);
    expect(outgoingOfKind(cfg, throwNode.id, "throw-out")).toEqual([]);
    expect(targetsOf(cfg, cleanup.id, "throw-out")).toEqual([cfg.exit]);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("resumes a pending throw from an inner finally to an outer catch", () => {
    const fixture = buildFixture(`
      function f() {
        try {
          try { throw 1; } finally { cleanup(); }
        } catch (e) {
          return e;
        }
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const innerFinally = finallyCalling(cfg, "cleanup");
    const outerCatch = defined(cfg.nodes.find((node) => node.kind === "catch"));
    const throwNode = throwWithValue(cfg, 1);
    const cleanup = calledStatement(cfg, "cleanup");
    const catchReturn = returnOfIdentifier(cfg, "e");

    expect(targetsOf(cfg, throwNode.id, "throw")).toEqual([innerFinally.id]);
    expect(targetsOf(cfg, cleanup.id, "throw")).toEqual([outerCatch.id]);
    expect(targetsOf(cfg, catchReturn.id, "return")).toEqual([cfg.exit]);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("routes a return through nested finally entries in order", () => {
    const fixture = buildFixture(`
      function f() {
        try {
          try { return 1; } finally { innerCleanup(); }
        } finally {
          outerCleanup();
        }
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const ret = returnWithValue(cfg, 1);
    const innerFinally = finallyCalling(cfg, "innerCleanup");
    const outerFinally = finallyCalling(cfg, "outerCleanup");
    const innerCleanup = calledStatement(cfg, "innerCleanup");
    const outerCleanup = calledStatement(cfg, "outerCleanup");

    expect(targetsOf(cfg, ret.id, "return")).toEqual([innerFinally.id]);
    expect(targetsOf(cfg, innerCleanup.id, "return")).toEqual([
      outerFinally.id,
    ]);
    expect(targetsOf(cfg, outerCleanup.id, "return")).toEqual([cfg.exit]);

    const seen = reachableFrom(cfg, ret.id);

    expect(seen.has(innerFinally.id)).toBe(true);
    expect(seen.has(outerFinally.id)).toBe(true);
    expect(seen.has(cfg.exit)).toBe(true);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("lets an inner finalizer return override the pending return while still running the outer finally", () => {
    const fixture = buildFixture(`
      function f() {
        try {
          try { return 1; } finally { return 2; }
        } finally {
          outerCleanup();
        }
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const ret1 = returnWithValue(cfg, 1);
    const ret2 = returnWithValue(cfg, 2);
    const innerFinally = finallyReturning(cfg, 2);
    const outerFinally = finallyCalling(cfg, "outerCleanup");
    const outerCleanup = calledStatement(cfg, "outerCleanup");

    expect(targetsOf(cfg, ret1.id, "return")).toEqual([innerFinally.id]);
    expect(targetsOf(cfg, ret2.id, "return")).toEqual([outerFinally.id]);
    expect(targetsOf(cfg, outerCleanup.id, "return")).toEqual([cfg.exit]);
    // 内层 finally 的 return 覆盖 try 的 pending return，不恢复其目标。
    expect(outgoingOfKind(cfg, innerFinally.id, "return")).toEqual([]);
    expect(targetsOf(cfg, innerFinally.id, "next")).toEqual([ret2.id]);
    // 外层 finally 仍执行，覆盖后的 return 从 outerCleanup 恢复。
    expect(reachableFrom(cfg, ret1.id).has(outerFinally.id)).toBe(true);
    expect(reachableFrom(cfg, ret1.id).has(cfg.exit)).toBe(true);

    expectNoDuplicateEdges(cfg);
  });

  it("routes labelled break and continue through finally before their loop targets", () => {
    const fixture = buildFixture(`
      function f(xs) {
        outer: for (const x of xs) {
          try {
            if (x === 1) continue outer;
            if (x === 2) break outer;
          } finally {
            cleanup();
          }
        }
        return 0;
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const iteration = defined(
      cfg.nodes.find((node) => node.kind === "iteration")
    );
    const finallyEntry = finallyCalling(cfg, "cleanup");
    const cleanup = calledStatement(cfg, "cleanup");
    const continueNode = jumpNode(cfg, "continue", "outer");
    const breakNode = jumpNode(cfg, "break", "outer");
    const afterLabel = returnWithValue(cfg, 0);
    const labelJoin = defined(
      defined(cfg.predecessors.get(afterLabel.id)).find(
        (edge) => edge.kind === "next"
      )?.from
    );

    expect(targetsOf(cfg, continueNode.id, "continue")).toEqual([
      finallyEntry.id,
    ]);
    expect(targetsOf(cfg, breakNode.id, "break")).toEqual([finallyEntry.id]);
    expect(targetsOf(cfg, cleanup.id, "continue")).toEqual([iteration.id]);
    expect(targetsOf(cfg, cleanup.id, "break")).toEqual([labelJoin]);
    expect(reachableFrom(cfg, continueNode.id).has(iteration.id)).toBe(true);
    expect(reachableFrom(cfg, breakNode.id).has(labelJoin)).toBe(true);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("keeps break and continue targets inside try from being routed through finally", () => {
    const fixture = buildFixture(`
      function f(xs) {
        try {
          for (const x of xs) {
            if (x) break;
            continue;
          }
          return 1;
        } finally {
          cleanup();
        }
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const iteration = defined(
      cfg.nodes.find((node) => node.kind === "iteration")
    );
    const loopExit = edgeTarget(cfg, iteration.id, "false");
    const finallyEntry = finallyCalling(cfg, "cleanup");
    const cleanup = calledStatement(cfg, "cleanup");
    const breakNode = jumpNode(cfg, "break", null);
    const continueNode = jumpNode(cfg, "continue", null);
    const ret = returnWithValue(cfg, 1);

    expect(targetsOf(cfg, breakNode.id, "break")).toEqual([loopExit]);
    expect(targetsOf(cfg, continueNode.id, "continue")).toEqual([iteration.id]);
    expect(
      cfg.edges.some(
        (edge) =>
          (edge.from === breakNode.id || edge.from === continueNode.id) &&
          edge.to === finallyEntry.id
      )
    ).toBe(false);
    expect(targetsOf(cfg, ret.id, "return")).toEqual([finallyEntry.id]);
    expect(targetsOf(cfg, cleanup.id, "return")).toEqual([cfg.exit]);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("emits deterministic duplicate-free edges for finally routing", () => {
    const code = `function f(xs) { outer: while (xs) { try { if (xs) continue outer; } catch (e) { throw e; } finally { cleanup(); } } try { return 1; } finally { inner(); } }`;
    const first = buildFixture(code);
    const second = buildFixture(code);
    const firstFunction = requireFunction(first.functions, "f");
    const secondFunction = requireFunction(second.functions, "f");

    expect(firstFunction.nodes.map((node) => [node.id, node.kind])).toEqual(
      secondFunction.nodes.map((node) => [node.id, node.kind])
    );
    expect(firstFunction.edges).toEqual(secondFunction.edges);
    expect(firstFunction.unreachable).toEqual([]);

    for (const cfg of [first.program, ...first.functions]) {
      expectNoDuplicateEdges(cfg);
    }
  });

  it("routes labelled continue to the labelled outer loop instead of an inner loop", () => {
    const fixture = buildFixture(
      `function f(a, b) { outer: while (a) { while (b) { continue outer; } } }`
    );

    const cfg = requireFunction(fixture.functions, "f");
    const outerTest = testOfIdentifier(cfg, "a");
    const innerTest = testOfIdentifier(cfg, "b");
    const continueNode = jumpNode(cfg, "continue", "outer");

    expect(outerTest.id).not.toBe(innerTest.id);
    expect(targetsOf(cfg, continueNode.id, "continue")).toEqual([outerTest.id]);
    expect(targetsOf(cfg, continueNode.id, "continue")).not.toContain(
      innerTest.id
    );
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("keeps inner-loop and labelled outer-loop continue targets separate", () => {
    const fixture = buildFixture(`
      function f(a, b, c) {
        outer: while (a) {
          while (b) {
            if (c) continue;
            continue outer;
          }
        }
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const outerTest = testOfIdentifier(cfg, "a");
    const innerTest = testOfIdentifier(cfg, "b");
    const innerContinue = jumpNode(cfg, "continue", null);
    const outerContinue = jumpNode(cfg, "continue", "outer");

    expect(targetsOf(cfg, innerContinue.id, "continue")).toEqual([
      innerTest.id,
    ]);
    expect(targetsOf(cfg, outerContinue.id, "continue")).toEqual([
      outerTest.id,
    ]);
    expect(cfg.unreachable).toEqual([]);

    expectNoDuplicateEdges(cfg);
  });

  it("resolves labeled break / continue targets", () => {
    const fixture = buildFixture(`
      function f(xs) {
        outer: for (const x of xs) {
          for (const y of xs) {
            if (y) continue outer;
            if (x) break outer;
          }
        }
        return 1;
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");

    expect(cfg.edges.some((edge) => edge.kind === "continue")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "break")).toBe(true);
    expect(cfg.unreachable).toEqual([]);
  });

  it("gives a labeled break target a path to the statement after the loop", () => {
    const fixture = buildFixture(`
      function f(c, xs) {
        let x = 1;
        outer: for (const y of xs) {
          if (c) x = 2;
          break outer;
        }
        return x;
      }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const breakNode = defined(cfg.nodes.find((node) => node.kind === "break"));
    const target = defined(defined(cfg.successors.get(breakNode.id))[0]?.to);
    const ret = defined(cfg.nodes.find((node) => node.kind === "return"));

    expect(target).toBeDefined();
    expect(defined(cfg.successors.get(target)).length).toBeGreaterThan(0);
    expect(cfg.unreachable).toEqual([]);

    // break 目标必须能到达 return：从 target 做一次可达性检查。
    const seen = new Set([target]);
    const queue = [target];

    while (queue.length > 0) {
      for (const edge of cfg.successors.get(defined(queue.shift())) ?? []) {
        if (seen.has(edge.to)) {
          continue;
        }

        seen.add(edge.to);
        queue.push(edge.to);
      }
    }

    expect(seen.has(ret.id)).toBe(true);
  });

  it("enters a for body from the test before the update", () => {
    const fixture = buildFixture(`
      function f(n) { for (let i = 0; i < n; i = i + 1) { consume(i); } return n; }
    `);

    const cfg = requireFunction(fixture.functions, "f");
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));
    const update = defined(cfg.nodes.find((node) => node.kind === "update"));

    const trueEdge = defined(
      defined(cfg.successors.get(test.id)).find((edge) => edge.kind === "true")
    );

    expect(trueEdge).toBeDefined();
    expect(trueEdge.to).not.toBe(update.id);
    // update 只回到 test。
    expect(
      defined(cfg.successors.get(update.id)).map((edge) => edge.to)
    ).toEqual([test.id]);
  });

  it("labels switch case edges as case predicates, not boolean tests", () => {
    const fixture = buildFixture(`
      function f(x) { switch (x) { case 0: return "zero"; default: return "other"; } }
    `);

    const cfg = requireFunction(fixture.functions, "f");

    const caseTest = defined(
      cfg.nodes.find(
        (node) =>
          node.kind === "test" && node.path?.parentPath?.isSwitchCase?.()
      )
    );

    expect(caseTest).toBeDefined();

    const edges = defined(cfg.successors.get(caseTest.id));

    expect(
      edges.every((edge) => edge.kind === "case" || edge.kind === "false")
    ).toBe(true);
    expect(edges.some((edge) => edge.kind === "true")).toBe(false);
  });

  it("treats an arrow expression body as an implicit return", () => {
    const fixture = buildFixture(`const f = (a) => a + 1;`);
    const cfg = requireFunction(fixture.functions, null);

    expect(cfg.nodes.some((node) => node.kind === "return")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "return")).toBe(true);
  });

  it("registers functions inside parameter defaults and for-of iterables", () => {
    const fixture = buildFixture(`
      function f(cb = () => 1, xs) {
        for (const x of (() => xs)()) { consume(x); }
      }
    `);

    expect(
      fixture.functions.filter((cfg) => cfg.kind === "function")
    ).toHaveLength(3);
    expect(
      fixture.functions.some(
        (cfg) => cfg.kind === "function" && cfg.name === "f"
      )
    ).toBe(true);
  });

  it("is deterministic across rebuilds", () => {
    const code = `function f(a) { if (a) { return 1; } for (let i = 0; i < a; i++) { a++; } return a; }`;
    const first = buildProgramCFGFrom(code);
    const second = buildProgramCFGFrom(code);

    expect(first.nodes.map((node) => [node.id, node.kind])).toEqual(
      second.nodes.map((node) => [node.id, node.kind])
    );
    expect(first.edges).toEqual(second.edges);
  });
});

function buildProgramCFGFrom(code: string) {
  return buildFixture(code).program;
}
