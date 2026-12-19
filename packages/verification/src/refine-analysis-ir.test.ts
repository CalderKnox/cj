import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { analyzeControlFlow } from "@cj/analysis/cfa.js";
import { normalizeDynamicObservations } from "@cj/analysis/dynamic.js";
import {
  classifyExpression,
  classifyExpressionEffects,
  classifyStatement,
} from "@cj/analysis/effect-model.js";
import {
  buildOpCFG,
  pointOf,
  regionEntry,
  regionExit,
} from "@cj/analysis/ir-cfg.js";
import { runDataflow } from "@cj/analysis/ir-dataflow.js";
import { UNLOWERED } from "@cj/analysis/ir-ops.js";
import { verifyModule } from "@cj/analysis/ir-verify.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { constantOf } from "@cj/analysis/lattice.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { mayRunUserCodeOnCoercion } from "@cj/analysis/symbolic-shared.js";
import type { SymbolicValue } from "@cj/analysis/symbolic-shared.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { inferTypes } from "@cj/analysis/type-system.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./analysis/helpers.js";

const traverse = traverseModule;

const DECORATORS: ParserOptions["plugins"] = ["decorators"];

/** 解析并取得 Program NodePath，返回 ModuleIR。 */
function lowerModule(code: string, parserOptions: ParserOptions = {}) {
  const ast = parse(code, { sourceType: "unambiguous", ...parserOptions });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    throw new Error("fixture has no Program");
  }

  return buildModuleIR(programPath, { table: createBindingTable() });
}

function firstStatement(code: string, plugins = DECORATORS) {
  const statement = parse(code, {
    sourceType: "script",
    plugins,
  }).program.body[0];

  if (!statement) {
    throw new Error(`fixture has no statement: ${code}`);
  }

  return statement;
}

describe("effect-model decorator effects", () => {
  it("classifies class and element decorators as calls", () => {
    const classDecorated = firstStatement("@dec class C {}");
    const elementDecorated = firstStatement("class C { @dec m() {} }");
    const classExpression = firstStatement("(@dec class {})");

    if (classExpression.type !== "ExpressionStatement") {
      throw new TypeError("expected an ExpressionStatement fixture");
    }

    expect(classifyStatement(classDecorated)).toBe("call");
    expect(classifyExpressionEffects(classExpression.expression)).toContain(
      "call"
    );
    expect(classifyExpressionEffects(classExpression.expression)).toContain(
      "read"
    );
    expect(classifyStatement(elementDecorated)).toBe("call");
    expect(classifyExpression(classExpression.expression)).toBe("call");
  });

  it("walks decorator expression effects", () => {
    const decorated = firstStatement("(@Math.random() class {})");

    if (decorated.type !== "ExpressionStatement") {
      throw new TypeError("expected an ExpressionStatement fixture");
    }

    const effects = classifyExpressionEffects(decorated.expression);

    expect(effects).toContain("call");
    expect(effects).toContain("env");
  });

  it("keeps undecorated class definitions classified as bind", () => {
    expect(classifyStatement(firstStatement("class C {}"))).toBe("bind");
    expect(classifyStatement(firstStatement("class C { m() {} }"))).toBe(
      "bind"
    );
  });
});

describe("ir-cfg completion routing through empty finalizers", () => {
  it("routes break and continue past an empty finalizer region", () => {
    for (const statement of ["break;", "continue;"]) {
      const module = lowerModule(
        `let x = 0; while (a) { try { ${statement} } finally {} } x;`
      );
      const tryOp = module.ops.find((op) => op.name === "jsir.try_statement");
      const finalizer = tryOp?.regions.finalizer;
      const finalizerBlock = finalizer?.block;

      if (!tryOp || !finalizerBlock) {
        throw new Error("fixture has no finalizer region");
      }

      // 构造无操作的 finally 区段（等价于被优化掉空块的等价格）。
      const removed = new Set(finalizerBlock.ops.splice(0));

      for (let index = module.ops.length - 1; index >= 0; index--) {
        const op = module.ops[index];

        if (op && removed.has(op)) {
          module.ops.splice(index, 1);
        }
      }

      const jump = module.ops.find((op) =>
        statement.startsWith("break")
          ? op.name === "jsir.break_statement"
          : op.name === "jsir.continue_statement"
      );
      const loop = module.ops.find((op) => op.name === "jsir.while_statement");
      const block = loop?.block;
      const next = block?.ops[(loop?.index ?? -1) + 1];

      if (!jump || !loop || !next) {
        throw new Error("fixture is missing jump, loop or continuation");
      }

      const cfg = buildOpCFG(module);
      const edgesFromJump = cfg.edges.filter(
        (edge) => edge.from === pointOf(jump)
      );
      const expectedId = statement.startsWith("break")
        ? next.id
        : (regionEntry(loop.regions.test) ?? loop.id);

      expect(edgesFromJump.map((edge) => edge.to)).toContain(
        pointOf({ id: expectedId })
      );
    }
  });
});

describe("verifyModule unlowered coverage", () => {
  it("accepts a valid passthrough op and rejects unknown node types", () => {
    const module = lowerModule("const node = <div />;", { plugins: ["jsx"] });
    const unlowered = module.ops.find((op) => op.name === UNLOWERED);

    if (!unlowered) {
      throw new Error("fixture has no unlowered op");
    }

    expect(verifyModule(module)).toEqual([]);

    unlowered.attributes.node_type = "NotARealNode";

    expect(verifyModule(module).map((entry) => entry.code)).toContain(
      "ir/coverage-unknown-type"
    );
  });

  it("rejects prototype keys and non-string reasons", () => {
    const prototypeType = lowerModule("const node = <div />;", {
      plugins: ["jsx"],
    });
    const prototypeOp = prototypeType.ops.find((op) => op.name === UNLOWERED);

    if (!prototypeOp) {
      throw new Error("fixture has no unlowered op");
    }

    prototypeOp.attributes.node_type = "toString";

    expect(verifyModule(prototypeType).map((entry) => entry.code)).toContain(
      "ir/coverage-unknown-type"
    );

    const badReason = lowerModule("const node = <div />;", {
      plugins: ["jsx"],
    });
    const reasonOp = badReason.ops.find((op) => op.name === UNLOWERED);

    if (!reasonOp) {
      throw new Error("fixture has no unlowered op");
    }

    reasonOp.attributes.reason = { invalid: true };

    expect(verifyModule(badReason).map((entry) => entry.code)).toContain(
      "ir/coverage-reason"
    );
  });

  it("rejects coverage records for prototype node type names", () => {
    const module = lowerModule("x;");
    const coverage = [...module.coverage];

    coverage.push({
      nodeType: "__proto__",
      status: "passthrough",
      family: "jsx",
      reason: "family/jsx",
    });

    // SAFETY: coverage is only read by verifyModule(); the fixture adds one
    // malformed record to exercise the unknown-type guard.
    const forged = { ...module, coverage } as typeof module;

    expect(verifyModule(forged).map((entry) => entry.code)).toContain(
      "ir/coverage-unknown-type"
    );
  });
});

type InferTypesInput = NonNullable<Parameters<typeof inferTypes>[0]>;

describe("type-system dynamic evidence shape guard", () => {
  function fixtureTypes(dynamic: InferTypesInput["dynamic"]) {
    const fixture = buildFixture("function f() { return flag; } f();");

    return inferTypes({ programCFG: fixture, dynamic });
  }

  it("accepts normalized evidence with a bound source hash", () => {
    const normalized = normalizeDynamicObservations(
      {
        sourceHash: "source-v1",
        complete: true,
        inputs: { globals: { flag: true } },
      },
      {},
      { sourceHash: "source-v1" }
    );
    const types = fixtureTypes(normalized);

    expect(types.stats.runtime).toBe(1);
    expect(types.stats.runtimeRejected).toBe(0);
    expect(types.limitations).not.toContain(
      "types-dynamic-evidence-incomplete"
    );
  });

  it("rejects raw input claiming complete and bound without the normalized shape", () => {
    // SAFETY: deliberately raw evidence lacking normalized fields exercises the guard.
    const raw = { complete: true, unbound: false } as never;
    const types = fixtureTypes(raw);

    expect(types.stats.runtime).toBe(0);
    expect(types.stats.runtimeRejected).toBe(1);
    expect(types.limitations).toContain("types-dynamic-evidence-incomplete");
  });
});

function lastRead(module: ReturnType<typeof lowerModule>, name: string) {
  const op = module.ops
    .filter(
      (entry) =>
        entry.name === "jsir.identifier" && entry.attributes.name === name
    )
    .at(-1);

  if (!op) {
    throw new Error(`fixture has no read of ${name}`);
  }

  return op;
}

function loopOp(module: ReturnType<typeof lowerModule>) {
  const loop = module.ops.find((op) => op.name === "jsir.for_statement");

  if (!loop) {
    throw new Error("fixture has no for statement");
  }

  return loop;
}

function constantAt(
  flow: ReturnType<typeof runDataflow>,
  op: { readonly id: number }
) {
  return constantOf(flow.values.get(op.id));
}

function executeFunctionSymbolically(code: string) {
  const fixture = buildFixture(code);
  const fn = findFunction(fixture.functions, "f");

  if (!fn) {
    throw new Error("fixture has no f");
  }

  return executeSymbolically(fn);
}

function numericReturns(result: ReturnType<typeof executeSymbolically>) {
  return result.paths.map((path) =>
    path.returnValue?.kind === "constant" &&
    typeof path.returnValue.value === "number"
      ? path.returnValue.value
      : null
  );
}

describe("symbolic typeof branch polarity", () => {
  it("keeps the feasible inequality path and prunes only the contradictory return", () => {
    const result = executeFunctionSymbolically(`
      function f(x) {
        if (typeof x === "string") {
          if (typeof x !== "number") return 1;
          return 2;
        }
        return 3;
      }
    `);
    const returns = numericReturns(result);

    expect(returns).toContain(1);
    expect(returns).not.toContain(2);
    expect(returns).toContain(3);
    expect(result.prunedBranches).toHaveLength(1);
    expect(result.prunedBranches[0]).toMatchObject({
      taken: "false",
      reason: "infeasible-constraint",
    });
  });

  it("keeps accepted equality and inequality polarities feasible", () => {
    const equality = executeFunctionSymbolically(`
      function f(x) {
        if (typeof x === "string") {
          if (typeof x === "number") return 1;
          return 2;
        }
        return 3;
      }
    `);
    const inequality = executeFunctionSymbolically(`
      function f(x) {
        if (typeof x === "string") {
          if (typeof x !== "string") return 1;
          return 2;
        }
        return 3;
      }
    `);

    expect(numericReturns(equality)).toContain(2);
    expect(numericReturns(equality)).toContain(3);
    expect(numericReturns(equality)).not.toContain(1);
    expect(numericReturns(inequality)).toContain(2);
    expect(numericReturns(inequality)).toContain(3);
    expect(numericReturns(inequality)).not.toContain(1);
  });
});

describe("symbolic coercion conservatism", () => {
  const symbolValue: SymbolicValue = {
    kind: "symbol",
    id: "s0",
    name: "x",
    bindingKey: "x#b0",
  };
  const unknownValue: SymbolicValue = { kind: "unknown", reason: "call" };
  const constantValue: SymbolicValue = { kind: "constant", value: 1 };

  it("treats symbol, unknown, object and malformed values as user code", () => {
    expect(mayRunUserCodeOnCoercion(symbolValue)).toBe(true);
    expect(mayRunUserCodeOnCoercion(unknownValue)).toBe(true);
    expect(
      mayRunUserCodeOnCoercion({ kind: "object", objectKind: "object" })
    ).toBe(true);
    // SAFETY: deliberately malformed value exercises the conservative fallback.
    expect(mayRunUserCodeOnCoercion({ kind: "unexpected" } as never)).toBe(
      true
    );
  });

  it("keeps constant and primitive-operator results provably safe", () => {
    expect(mayRunUserCodeOnCoercion(constantValue)).toBe(false);
    expect(
      mayRunUserCodeOnCoercion({
        kind: "operator",
        operator: "typeof",
        args: [symbolValue],
      })
    ).toBe(false);
    expect(
      mayRunUserCodeOnCoercion({
        kind: "operator",
        operator: "conditional",
        args: [
          constantValue,
          { kind: "operator", operator: "!", args: [constantValue] },
          symbolValue,
        ],
      })
    ).toBe(true);
  });

  it("records implicit-effect limitations when coercing unknown bindings", () => {
    const result = executeFunctionSymbolically(
      "function f(x) { const y = x + 1; return y; }"
    );

    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("implicit-effect");
  });
});

describe("CJIR v2 test-less for loop routing", () => {
  it("routes body and update without re-running init or adding an exit edge", () => {
    const module = lowerModule(
      "let x = 0; for (let i = 0;; i++) { if (i >= 2) break; x = i; } x;"
    );
    const loop = loopOp(module);
    const cfg = buildOpCFG(module);
    const initEntry = regionEntry(loop.regions.init);
    const updateExit = regionExit(loop.regions.update);
    const bodyEntry = regionEntry(loop.regions.body);

    if (initEntry == null || updateExit == null || bodyEntry == null) {
      throw new Error("fixture is missing loop regions");
    }

    const loopPoint = pointOf(loop);
    const loopTargets = cfg.edges
      .filter((edge) => edge.from === loopPoint)
      .map((edge) => edge.to);
    const updateTargets = cfg.edges
      .filter((edge) => edge.from === pointOf({ id: updateExit }))
      .map((edge) => edge.to);

    expect(loopTargets).toEqual([pointOf({ id: initEntry })]);
    expect(updateTargets).toContain(pointOf({ id: bodyEntry }));
    expect(updateTargets).not.toContain(loopPoint);

    const flow = runDataflow(module);
    const read = lastRead(module, "x");

    expect(flow.converged).toBe(true);
    expect(flow.states.has(pointOf(read))).toBe(true);
    expect(constantAt(flow, read).ok).toBe(false);
  });

  it("only exposes post-loop code through break exits", () => {
    const unreachable = lowerModule("for (;;) { f(); } x;");
    const flow = runDataflow(unreachable);
    const read = lastRead(unreachable, "x");

    expect(flow.states.has(pointOf(read))).toBe(false);

    const withBreak = lowerModule("for (;;) { break; } x;");
    const breakFlow = runDataflow(withBreak);

    expect(breakFlow.states.has(pointOf(lastRead(withBreak, "x")))).toBe(true);
  });

  it("keeps test-guarded for loops routing through test and update", () => {
    const module = lowerModule(
      "let x = 0; for (let i = 0; i < 0; i++) { x = 1; } x;"
    );
    const loop = loopOp(module);
    const cfg = buildOpCFG(module);
    const initEntry = regionEntry(loop.regions.init);
    const testEntry = regionEntry(loop.regions.test);
    const testExit = regionExit(loop.regions.test);
    const updateExit = regionExit(loop.regions.update);

    if (
      initEntry == null ||
      testEntry == null ||
      testExit == null ||
      updateExit == null
    ) {
      throw new Error("fixture is missing the test or update regions");
    }

    const testEdges = cfg.edges.filter(
      (edge) => edge.from === pointOf({ id: testExit })
    );
    const updateTargets = cfg.edges
      .filter((edge) => edge.from === pointOf({ id: updateExit }))
      .map((edge) => edge.to);

    expect(testEdges.some((edge) => edge.kind === "true")).toBe(true);
    expect(testEdges.some((edge) => edge.kind === "false")).toBe(true);
    expect(updateTargets).toContain(pointOf({ id: testEntry }));
    expect(updateTargets).not.toContain(pointOf({ id: initEntry }));

    const flow = runDataflow(module);

    expect(flow.converged).toBe(true);
    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 0,
    });
  });
});

describe("cfa call-graph unresolved edges", () => {
  it("keeps the graph complete for valid callee:null edges", () => {
    const fixture = buildFixture(`
      function dispatch() {
        const table = {};
        table[key]();
      }
    `);
    const callgraph = buildCallGraph(fixture);

    expect(callgraph.complete).toBe(true);
    expect(callgraph.edges.some((edge) => edge.callee === null)).toBe(true);

    const cfa = analyzeControlFlow(fixture, { callgraph });

    expect(cfa.calls.complete).toBe(true);
    expect(cfa.limitations).not.toContain("cfa-callgraph-incomplete");
  });

  it("still rejects malformed non-null callee values", () => {
    const fixture = buildFixture("function target() {} target();");
    const callgraph = buildCallGraph(fixture);
    const edges = [...callgraph.edges];

    // SAFETY: deliberately malformed edge exercises the completeness guard.
    edges.push({
      caller: "fn0",
      callee: 42,
      callId: "bad",
      kind: "direct",
    } as never);

    const malformed = { ...callgraph, edges };
    const cfa = analyzeControlFlow(fixture, { callgraph: malformed });

    expect(cfa.calls.complete).toBe(false);
    expect(cfa.limitations).toContain("cfa-callgraph-incomplete");
  });
});

describe("verifyModule family-reason unlowered coverage", () => {
  it("accepts a genuine passthrough op", () => {
    const module = lowerModule("const node = <div />;", { plugins: ["jsx"] });

    expect(verifyModule(module)).toEqual([]);
  });

  it("rejects covered node types whose reason claims a family", () => {
    const module = lowerModule("const node = <div />;", { plugins: ["jsx"] });
    const unlowered = module.ops.find((op) => op.name === UNLOWERED);

    if (!unlowered) {
      throw new Error("fixture has no unlowered op");
    }

    unlowered.attributes.node_type = "Identifier";
    unlowered.attributes.reason = "family/core";

    expect(verifyModule(module).map((entry) => entry.code)).toContain(
      "ir/unlowered-covered"
    );
  });
});
