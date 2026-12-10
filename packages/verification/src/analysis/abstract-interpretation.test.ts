import * as t from "@babel/types";
import {
  evaluateAbstract,
  runAbstractInterpretation,
} from "@cj/analysis/abstract-interpretation.js";
import type { AbstractInterpretationResult } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractState } from "@cj/analysis/abstract-state.js";
import type { CFGNode, FunctionCFG } from "@cj/analysis/cfg.js";
import { createBindingTable } from "@cj/analysis/references.js";
import type { ReferenceIndex } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./helpers.js";

type AbstractRunOptions = NonNullable<
  Parameters<typeof runAbstractInterpretation>[1]
>;

interface AnalyzeSettings {
  readonly name?: string;
  readonly options?: AbstractRunOptions;
  readonly table?: AbstractRunOptions["table"];
}

/** 断言夹具值存在并返回它。 */
function requireNode<T>(value: T | null | undefined, label: string) {
  if (value === null || value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
}

/**
 * 统一的分析入口：解析源码、建 CFG、用同一张绑定表做引用索引与抽象解释。
 *
 * @param {string} code
 * @param {{ name?: string, options?: object, table?: object }} [settings]
 */
function analyze(code: string, settings: AnalyzeSettings = {}) {
  const fixture = buildFixture(code);

  const cfg = settings.name
    ? findFunction(fixture.functions, settings.name)
    : fixture.program;

  if (!cfg) {
    throw new Error(`no CFG for ${settings.name}`);
  }

  const table = settings.table ?? createBindingTable();
  const references = fixture.referencesFor(cfg, table);
  const result = runAbstractInterpretation(cfg, {
    table,
    references,
    ...settings.options,
  });

  return { fixture, cfg, table, references, result };
}

function bindingKey(references: ReferenceIndex, name: string) {
  const record = requireNode(
    [...references.defs, ...references.entryDefs].find(
      (def) => def.name === name
    ),
    `binding ${name}`
  );

  return record.bindingKey;
}

function bindingKeys(references: ReferenceIndex, name: string) {
  return [...references.defs, ...references.entryDefs]
    .filter((def) => def.name === name)
    .map((def) => def.bindingKey);
}

function declarationNamed(cfg: FunctionCFG, name: string) {
  return (
    cfg.nodes.find(
      (node) =>
        node.kind === "declaration" &&
        t.isVariableDeclaration(node.node) &&
        node.node.declarations.some(
          (declarator) =>
            t.isIdentifier(declarator.id) && declarator.id.name === name
        )
    ) ?? null
  );
}

function valueAfter(
  result: AbstractInterpretationResult,
  node: CFGNode | null | undefined,
  key: string
) {
  if (!node) {
    throw new Error("expected a node");
  }

  return result.states.get(node.id)?.after.get(key);
}

function valueBefore(
  result: AbstractInterpretationResult,
  node: CFGNode | null | undefined,
  key: string
) {
  if (!node) {
    throw new Error("expected a node");
  }

  return result.states.get(node.id)?.before.get(key);
}

function sortedEntries(map: AbstractState) {
  return [...map.entries()].sort(([left], [right]) => {
    const leftKey = String(left);
    const rightKey = String(right);

    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

function snapshot(result: AbstractInterpretationResult) {
  return {
    states: [...result.states].map(([id, state]) => [
      id,
      sortedEntries(state.before),
      sortedEntries(state.after),
    ]),
    branchFeasibility: [...result.branchFeasibility],
    findings: result.findings,
    limitations: result.limitations,
    complete: result.complete,
    converged: result.converged,
    iterations: result.iterations,
  };
}

describe(evaluateAbstract, () => {
  it("resolves identifiers through the provided key resolver", () => {
    const { program } = buildFixture("if (x) {}");
    const test = requireNode(
      program.nodes.find((node) => node.kind === "test"),
      "test node"
    );
    const state: AbstractState = new Map([
      ["b0", { kind: "constant", value: 0 }],
    ]);
    expect(
      evaluateAbstract(test.node, state, { resolveKey: () => "b0" })
    ).toEqual({
      kind: "constant",
      value: 0,
    });
  });

  it("returns unknown for absent bindings and unsupported nodes without throwing", () => {
    const { program } = buildFixture("if (x + 1) {}");
    const test = requireNode(
      program.nodes.find((node) => node.kind === "test"),
      "test node"
    );
    expect(
      evaluateAbstract(test.node, new Map(), { resolveKey: () => "b0" })
    ).toEqual({
      kind: "unknown",
    });
    expect(evaluateAbstract(null, new Map())).toEqual({ kind: "unknown" });
  });
});

describe("constant propagation", () => {
  it("tracks let and var bindings through straight-line assignments", () => {
    const { cfg, references, result } = analyze(
      "var v;\nlet x = 2;\nx = x + 3;\nv = x;"
    );

    const v = bindingKey(references, "v");
    const x = bindingKey(references, "x");

    const declarations = cfg.nodes.filter(
      (node) => node.kind === "declaration"
    );

    const statements = cfg.nodes.filter((node) => node.kind === "statement");

    expect(valueAfter(result, declarations[0], v)).toEqual({ kind: "unknown" });
    expect(valueAfter(result, declarations[1], x)).toEqual({
      kind: "constant",
      value: 2,
    });
    expect(valueAfter(result, statements[0], x)).toEqual({
      kind: "constant",
      value: 5,
    });
    expect(valueAfter(result, statements[1], v)).toEqual({
      kind: "constant",
      value: 5,
    });
  });

  it("joins branch assignments into an interval", () => {
    const { cfg, references, result } = analyze(
      "var a = 1;\nif (flag) { a = 2; } else { a = 3; }"
    );

    const a = bindingKey(references, "a");
    const merge = requireNode(
      cfg.nodes.find((node) => node.kind === "merge"),
      "merge node"
    );
    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(valueAfter(result, merge, a)).toEqual({
      kind: "interval",
      min: 2,
      max: 3,
    });
    expect(result.branchFeasibility.get(test.id)).toBe("both");
  });
});

describe("branch feasibility and findings", () => {
  it("marks a literal false test infeasible and reports a high-confidence constant branch", () => {
    const { cfg, result } = analyze("if (false) { if (x) { y = 1; } }");
    const tests = cfg.nodes.filter((node) => node.kind === "test");
    const outer = requireNode(tests[0], "outer test node");
    const inner = requireNode(tests[1], "inner test node");
    const branch = requireNode(
      cfg.nodes.find((node) => node.kind === "statement"),
      "branch node"
    );

    expect(result.branchFeasibility.get(outer.id)).toBe("false");
    expect(result.branchFeasibility.get(inner.id)).toBe("infeasible");
    expect(result.states.has(branch.id)).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      code: "constant-branch",
      nodeId: outer.id,
      truthiness: "false",
      confidence: "high",
    });
    expect(result.complete).toBe(true);
  });

  it("propagates a constant flag into a definite true branch", () => {
    const { cfg, result } = analyze("const flag = true;\nif (flag) { x = 1; }");
    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(result.branchFeasibility.get(test.id)).toBe("true");
    expect(result.findings[0]).toMatchObject({
      code: "infeasible-branch",
      truthiness: "true",
      confidence: "medium",
    });
  });
});

describe("call boundaries and closure writes", () => {
  it("invalidates a binding that a nested function writes before a call", () => {
    const { cfg, result } = analyze(
      `function f() {
        let x = 1;
        function mutate() { x = 2; }
        mutate();
        if (x === 1) { let y = 1; }
      }`,
      { name: "f" }
    );

    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(result.branchFeasibility.get(test.id)).toBe("both");
  });

  it("keeps precision when a nested function only reads the binding", () => {
    const { cfg, result } = analyze(
      `function f() {
        let x = 1;
        function read() { return x; }
        read();
        if (x === 1) { let y = 1; }
      }`,
      { name: "f" }
    );

    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(result.branchFeasibility.get(test.id)).toBe("true");
  });
});

describe("weak updates, exceptions and kind compatibility", () => {
  it("applies assignments inside && as weak updates", () => {
    const { cfg, result } = analyze(
      "function f(c) { let x = 0; c && (x = 5); if (x === 0) { let y = 1; } }",
      { name: "f" }
    );

    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(result.branchFeasibility.get(test.id)).toBe("both");
  });

  it("applies assignments in conditional arms as weak updates", () => {
    const { cfg, result } = analyze(
      "function f(c) { let x = 0; c ? (x = 1) : (x = 2); if (x === 1) { let y = 1; } }",
      { name: "f" }
    );

    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(result.branchFeasibility.get(test.id)).toBe("both");
  });

  it("does not trust pre-try state at catch entry", () => {
    const { cfg, result } = analyze(
      "function f(o) { let x = 0; try { x = 1; let z = o.p; } catch (e) { if (x === 0) { let y = 1; } } }",
      { name: "f" }
    );

    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(result.branchFeasibility.get(test.id)).toBe("both");
    expect(result.complete).toBe(false);
    expect(result.limitations.map((entry) => entry.code)).toContain(
      "implicit-throw"
    );
  });

  it("does not treat a refined falsy value as definitely non-nullish for ??", () => {
    const { cfg, references, result } = analyze(
      "function f(x) { if (!x) { let y = x ?? 5; } }",
      {
        name: "f",
      }
    );

    const yKey = bindingKey(references, "y");
    const declaration = declarationNamed(cfg, "y");

    expect(valueAfter(result, declaration, yKey)).toEqual({ kind: "unknown" });
  });

  it("rejects === narrowing that contradicts the current abstract kind", () => {
    const truthy = analyze(
      "function f(x) { if (x) { if (x === 0) { let y = 1; } } }",
      {
        name: "f",
      }
    );

    const truthyKey = bindingKey(truthy.references, "x");
    const truthyDeclaration = declarationNamed(truthy.cfg, "y");
    expect(
      valueBefore(truthy.result, truthyDeclaration, truthyKey)
    ).toBeUndefined();

    const object = analyze(
      "let o = {}; if (o === 0) { if (o === 1) { let y = 1; } }"
    );

    const objectKey = bindingKey(object.references, "o");
    const objectDeclaration = declarationNamed(object.cfg, "y");
    expect(
      valueBefore(object.result, objectDeclaration, objectKey)
    ).toBeUndefined();
  });
});

describe("branch refinement", () => {
  it("refines identifier truthiness in both successors", () => {
    const { cfg, references, result } = analyze(
      "let x;\nif (x) { let y = 1; } else { let z = 2; }"
    );

    const x = bindingKey(references, "x");
    const yDeclaration = declarationNamed(cfg, "y");
    const zDeclaration = declarationNamed(cfg, "z");

    expect(valueBefore(result, yDeclaration, x)).toEqual({ kind: "truthy" });
    expect(valueBefore(result, zDeclaration, x)).toEqual({ kind: "falsy" });
  });

  it("swaps refinement for a negated identifier test", () => {
    const { cfg, references, result } = analyze(
      "let x;\nif (!x) { let y = 1; }"
    );

    const x = bindingKey(references, "x");
    const yDeclaration = declarationNamed(cfg, "y");
    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );

    expect(valueBefore(result, yDeclaration, x)).toEqual({ kind: "falsy" });
    expect(result.branchFeasibility.get(test.id)).toBe("both");
  });

  it("proves a comparison over an interval and narrows an unknown parameter", () => {
    const interval = analyze(
      "let x;\nif (globalFlag) x = 1; else x = 5;\nif (x > 0) { x = x; }"
    );

    const tests = interval.cfg.nodes.filter((node) => node.kind === "test");
    const secondTest = requireNode(tests[1], "second test node");
    expect(interval.result.branchFeasibility.get(secondTest.id)).toBe("true");
    expect(interval.result.findings[0]).toMatchObject({
      nodeId: secondTest.id,
      truthiness: "true",
    });

    const refined = analyze(
      "function f(value) { if (value > 0) { let y = 1; } }",
      { name: "f" }
    );

    const value = bindingKey(refined.references, "value");
    const yDeclaration = declarationNamed(refined.cfg, "y");
    expect(valueBefore(refined.result, yDeclaration, value)).toEqual({
      kind: "interval",
      min: 0,
      max: Infinity,
    });
  });
});

describe("arithmetic and strings", () => {
  it("evaluates interval arithmetic over joined branches", () => {
    const { cfg, references, result } = analyze(
      "let x;\nif (globalFlag) x = 1; else x = 5;\nlet y = x + 3;"
    );

    const y = bindingKey(references, "y");
    expect(valueAfter(result, declarationNamed(cfg, "y"), y)).toEqual({
      kind: "interval",
      min: 4,
      max: 8,
    });
  });

  it("keeps the known prefix of a string concatenation", () => {
    const { cfg, references, result } = analyze(
      'let s = "abc";\ns = s + suffix;'
    );

    const s = bindingKey(references, "s");

    const statement = requireNode(
      cfg.nodes.filter((node) => node.kind === "statement").at(-1),
      "statement node"
    );

    expect(valueAfter(result, statement, s)).toEqual({
      kind: "string",
      prefix: "abc",
    });
  });
});

describe("loops and budgets", () => {
  it("widens loop counters and converges instead of growing without bound", () => {
    const { cfg, references, result } = analyze(
      "for (let i = 0; i < 10; i++) {}"
    );

    const i = bindingKey(references, "i");
    const test = requireNode(
      cfg.nodes.find((node) => node.kind === "test"),
      "test node"
    );
    const state = requireNode(result.states.get(test.id), "loop test state");

    expect(result.converged).toBe(true);
    expect(result.iterations).toBeLessThan(400);
    expect(result.limitations).toEqual([]);
    // 循环回边不断放宽 i 的取值，widenAfter 之后退化为 unknown 才保证终止。
    expect(state.before.get(i)).toEqual({
      kind: "unknown",
    });
  });

  it("reports a truncated, incomplete result when the iteration budget is exhausted", () => {
    const { result } = analyze("for (let i = 0; i < 10; i++) {}", {
      options: { maxIterations: 1 },
    });

    expect(result.converged).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.limitations.map((entry) => entry.code)).toContain(
      "budget-exhausted"
    );
  });
});

describe("unknown sources", () => {
  it("treats parameters, calls and member reads as unknown", () => {
    const parameter = analyze("function f(p) { let y = p; }", { name: "f" });
    const p = bindingKey(parameter.references, "p");
    const yDeclaration = declarationNamed(parameter.cfg, "y");
    expect(
      valueAfter(
        parameter.result,
        yDeclaration,
        bindingKey(parameter.references, "y")
      )
    ).toEqual({ kind: "unknown" });
    expect(
      valueBefore(
        parameter.result,
        parameter.cfg.nodes.find((node) => node.kind === "declaration"),
        p
      )
    ).toBeUndefined();

    const opaque = analyze("let a = foo();\nlet b = obj.prop;");

    for (const name of ["a", "b"]) {
      const key = bindingKey(opaque.references, name);
      expect(
        valueAfter(opaque.result, declarationNamed(opaque.cfg, name), key)
      ).toEqual({
        kind: "unknown",
      });
    }

    expect(opaque.result.limitations.map((entry) => entry.code)).toContain(
      "unresolved-calls"
    );
    expect(opaque.result.complete).toBe(false);
  });
});

describe("binding identity and determinism", () => {
  it("keeps shadowed block bindings distinct", () => {
    const { cfg, references, result } = analyze(
      "let x = 1;\n{\n  let x = 2;\n}"
    );

    const keys = bindingKeys(references, "x");

    const declarations = cfg.nodes.filter(
      (node) => node.kind === "declaration"
    );

    const inner = declarations.find((node) => node.loc?.start.line === 3);
    const firstKey = requireNode(keys[0], "first binding key");
    const secondKey = requireNode(keys[1], "second binding key");

    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(valueAfter(result, inner, firstKey)).toEqual({
      kind: "constant",
      value: 1,
    });
    expect(valueAfter(result, inner, secondKey)).toEqual({
      kind: "constant",
      value: 2,
    });
  });

  it("produces identical output for two independent runs", () => {
    const code = "let x = 1;\nif (x > 0) { x = 2; } else { x = 3; }";
    const first = analyze(code);
    const second = analyze(code);
    expect(snapshot(second.result)).toEqual(snapshot(first.result));
  });
});

describe("dynamic code fail-closed", () => {
  it.each([
    `let x = 1; Function("x = 2")(); if (x === 1) { 0; } else { 1; }`,
    `let x = 1; (0, eval)("x = 2"); if (x === 1) { 0; } else { 1; }`,
    `let x = 1; globalThis.eval("x = 2"); if (x === 1) { 0; } else { 1; }`,
  ])("does not claim an infeasible branch for %s", (code) => {
    const { result } = analyze(code);

    expect(result.complete).toBe(false);
    expect(
      result.limitations.some((entry) =>
        ["dynamic-code", "direct-eval"].includes(entry.code)
      )
    ).toBe(true);
    expect(
      result.findings.some((entry) => entry.code === "infeasible-branch")
    ).toBe(false);
  });
});
