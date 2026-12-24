import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractInterpretationResult } from "@cj/analysis/abstract-interpretation.js";
import type { AbstractState } from "@cj/analysis/abstract-state.js";
import {
  collectConstraints,
  solveConstraints,
} from "@cj/analysis/constraints.js";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
import { createBindingTable } from "@cj/analysis/references.js";
import type { ReferenceIndex } from "@cj/analysis/references.js";
import {
  executeConcolically,
  normalizeConcolicInputs,
} from "@cj/analysis/symbolic-concolic.js";
import type {
  SymbolicConstant,
  SymbolicSymbol,
} from "@cj/analysis/symbolic-shared.js";
import { executeSymbolically, isFeasible } from "@cj/analysis/symbolic.js";
import type { SymbolicResult } from "@cj/analysis/symbolic.js";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction, firstNodeOfKind } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function functionCfg(code: string, name = "f") {
  const fixture = buildFixture(code);

  return { fixture, cfg: defined(findFunction(fixture.functions, name)) };
}

function analyzeAbstract(code: string, name = "f") {
  const fixture = buildFixture(code);
  const cfg =
    name === ""
      ? fixture.program
      : defined(findFunction(fixture.functions, name));
  const table = createBindingTable();
  const references = fixture.referencesFor(cfg, table);
  const result = runAbstractInterpretation(cfg, {
    table,
    references,
  });

  return { fixture, cfg, references, result };
}

function bindingKey(references: ReferenceIndex, name: string) {
  const record = [...references.defs, ...references.entryDefs].find(
    (entry) => entry.name === name
  );

  return defined(record).bindingKey;
}

interface ParsedPayload {
  globals: Readonly<Record<string, DynamicValue>>;
}

interface GlobalProbe {
  polluted?: boolean;
}

function constSym(value: SymbolicConstant["value"]) {
  return { kind: "constant", value } satisfies SymbolicConstant;
}

function sym(name: string) {
  return {
    kind: "symbol",
    id: `s:${name}`,
    name,
    bindingKey: name,
  } satisfies SymbolicSymbol;
}

function symbolicConstraint(
  overrides: Pick<CollectedConstraint, "id" | "kind" | "left"> &
    Partial<CollectedConstraint>
) {
  return {
    source: "symbolic",
    definite: true,
    cfgId: 0,
    pathId: "p0",
    nodeId: 1,
    text: "",
    ...overrides,
  } satisfies CollectedConstraint;
}

function returnValues(result: SymbolicResult) {
  return result.paths
    .map((path) =>
      path.returnValue?.kind === "constant" ? path.returnValue.value : null
    )
    .filter((value) => value !== null);
}

function hasConstantTestPrune(result: SymbolicResult, nodeId: number) {
  return result.prunedBranches.some(
    (entry) => entry.nodeId === nodeId && entry.reason === "constant-test"
  );
}

describe("symbolic soundness: JS semantics and implicit user code", () => {
  it("keeps postfix update result separate from the new binding value", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 0;
        if (x++ === 0) {
          if (x === 0) { return 1; }
          return 2;
        }
        return 3;
      }
    `);
    const result = executeSymbolically(cfg);
    const tests = cfg.nodes.filter((node) => node.kind === "test");
    const inner = defined(tests[1]);

    expect(returnValues(result)).toContain(2);
    expect(hasConstantTestPrune(result, inner.id)).toBe(false);
  });

  it("does not merge distinct template literals in constraint terms", () => {
    const { cfg } = functionCfg(`
      function f(x) {
        if (\`\${x}a\` === "aa") {
          if (\`\${x}b\` === "ab") { return 1; }
        }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toContain(1);
  });

  it("does not trust object or array literal properties across spread", () => {
    const objectCfg = functionCfg(`
      function f(src) {
        const o = { x: 1, ...src };
        if (o.x === 1) { return 1; }
        return 2;
      }
    `).cfg;
    const objectResult = executeSymbolically(objectCfg);
    const objectTest = defined(firstNodeOfKind(objectCfg, "test"));

    expect(returnValues(objectResult)).toContain(2);
    expect(hasConstantTestPrune(objectResult, objectTest.id)).toBe(false);

    const arrayCfg = functionCfg(`
      function f(a) {
        const arr = [...a, 5];
        if (arr[1] === 5) { return 1; }
        return 2;
      }
    `).cfg;
    const arrayResult = executeSymbolically(arrayCfg);
    const arrayTest = defined(firstNodeOfKind(arrayCfg, "test"));

    expect(returnValues(arrayResult)).toContain(2);
    expect(hasConstantTestPrune(arrayResult, arrayTest.id)).toBe(false);
  });

  it("does not read inherited prototype members as literal properties", () => {
    const { cfg } = functionCfg(`
      function f() {
        const o = {};
        if (o.toString === undefined) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toEqual(expect.arrayContaining([1, 2]));
  });

  it("invalidates captured bindings across await and member getters", () => {
    const awaitCfg = functionCfg(`
      async function f() {
        let x = 1;
        const o = { then(resolve) { x = 2; resolve(); } };
        await o;
        if (x === 1) { return 1; }
        return 2;
      }
    `).cfg;
    const awaitResult = executeSymbolically(awaitCfg);

    expect(returnValues(awaitResult)).toContain(2);

    const getterCfg = functionCfg(`
      function f() {
        let x = 1;
        const o = { get p() { x = 2; return 0; } };
        const v = o.p;
        if (x === 1) { return 1; }
        return 2;
      }
    `).cfg;
    const getterResult = executeSymbolically(getterCfg);

    expect(returnValues(getterResult)).toContain(2);
    expect(getterResult.complete).toBe(false);
    expect(getterResult.limitations).toContain("implicit-effect");
  });

  it("does not return the RHS as the result of a member compound assignment", () => {
    const { cfg } = functionCfg(`
      function f() {
        const o = { x: 1 };
        if ((o.x += 1) === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);
    const test = defined(firstNodeOfKind(cfg, "test"));

    expect(returnValues(result)).toContain(2);
    expect(hasConstantTestPrune(result, test.id)).toBe(false);
  });

  it("short-circuits optional chains without evaluating arguments", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 1;
        const o = null;
        const v = o?.m(x = 2);
        if (x === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toEqual([1]);
    expect(
      result.paths.some((path) =>
        path.observations.some((entry) => entry.kind === "call")
      )
    ).toBe(false);
  });

  it("applies class static blocks and treats with statements fail-closed", () => {
    const classCfg = functionCfg(`
      function f() {
        let x = 1;
        class C { static { x = 2; } }
        if (x === 1) { return 1; }
        return 2;
      }
    `).cfg;
    const classResult = executeSymbolically(classCfg);

    expect(returnValues(classResult)).toContain(2);

    const withCfg = functionCfg(`
      function f(o) {
        let x = 1;
        with (o) { x = 2; }
        if (x === 1) { return 1; }
        return 2;
      }
    `).cfg;
    const withResult = executeSymbolically(withCfg);

    expect(returnValues(withResult)).toContain(2);
    expect(withResult.complete).toBe(false);
  });

  it("invalidates captured bindings when coercion may run user code", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 1;
        const o = { valueOf() { x = 2; return 1; } };
        const y = o + 1;
        if (x === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toContain(2);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("implicit-effect");
  });

  it("invalidates captured bindings when destructuring may run a getter", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 1;
        const o = { get p() { x = 2; return 0; } };
        const { p } = o;
        if (x === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toContain(2);
    expect(result.complete).toBe(false);
  });
});

describe("symbolic soundness: try/catch/finally and concolic inputs", () => {
  it("degrades bindings on catch entry and explores explicit throw into catch", () => {
    const stateCfg = functionCfg(`
      function f(o) {
        let x = 0;
        try { x = 1; const z = o.p; } catch (e) {
          if (x === 0) { return 1; }
          return 3;
        }
        return 2;
      }
    `).cfg;
    const stateResult = executeSymbolically(stateCfg);

    expect(returnValues(stateResult)).toContain(3);
    expect(stateResult.complete).toBe(false);
    expect(stateResult.limitations).toContain("implicit-throw");

    const throwCfg = functionCfg(`
      function f() {
        try { throw new Error("x"); } catch (e) { return 1; }
        return 2;
      }
    `).cfg;
    const throwResult = executeSymbolically(throwCfg);

    expect(returnValues(throwResult)).toContain(1);
  });

  it("executes finally before completing a return", () => {
    const { cfg } = functionCfg(`
      function f() {
        try { return 1; } finally { log(); }
      }
    `);
    const result = executeSymbolically(cfg);
    const path = result.paths.find(
      (entry) =>
        entry.termination === "return" &&
        entry.returnValue?.kind === "constant" &&
        entry.returnValue.value === 1
    );

    expect(path).toBeDefined();
    expect(
      result.paths.some((entry) =>
        entry.observations.some((o) => o.kind === "call" && o.target === "log")
      )
    ).toBe(true);
  });

  it("applies parameter defaults for missing concolic args", () => {
    const { cfg } = functionCfg(`
      function f(x = 5) {
        if (x === 5) { return 1; }
        return 2;
      }
    `);
    const test = defined(firstNodeOfKind(cfg, "test"));
    const result = executeConcolically(cfg, {
      inputs: { globals: { flag: true } },
    });

    expect(result.available).toBe(true);
    expect(result.branches).toEqual([{ nodeId: test.id, taken: "true" }]);
    expect(result.complete).toBe(true);
  });

  it("rejects cyclic or hostile concolic payloads and preserves __proto__ keys", () => {
    const cyclic = { args: [1] };
    Reflect.set(cyclic.args, 0, cyclic);

    expect(normalizeConcolicInputs(cyclic)).toBeNull();

    const hostile = { args: [1] };
    Reflect.defineProperty(hostile, "args", {
      get() {
        throw new Error("boom");
      },
    });

    expect(normalizeConcolicInputs(hostile)).toBeNull();

    const payload: ParsedPayload = JSON.parse(
      '{"globals":{"__proto__":{"polluted":true}}}'
    );
    const normalized = normalizeConcolicInputs({ globals: payload.globals });

    expect(normalized).not.toBeNull();
    expect(Object.hasOwn(defined(normalized).globals, "__proto__")).toBe(true);

    const probe: GlobalProbe = {};

    expect(probe.polluted).toBeUndefined();
  });
});

describe("feasibility and constraint solver hardening", () => {
  it("checks truthiness/typeof facts against ranges and rejects invalid type tags", () => {
    expect(
      isFeasible([
        { kind: "gt", left: sym("n"), right: constSym(5) },
        { kind: "falsy", left: sym("n") },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "falsy", left: sym("n") },
        { kind: "gt", left: sym("n"), right: constSym(5) },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "typeof", left: sym("n"), right: constSym("undefined") },
        { kind: "truthy", left: sym("n") },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([
        { kind: "truthy", left: sym("n") },
        { kind: "typeof", left: sym("n"), right: constSym("undefined") },
      ])
    ).toBe("unsat");
    expect(
      isFeasible([{ kind: "typeof", left: sym("n"), right: constSym("bogus") }])
    ).toBe("unsat");
    expect(
      isFeasible([{ kind: "gt", left: sym("n"), right: constSym(Infinity) }])
    ).toBe("unsat");
  });

  it("normalizes symmetric equality constraints and constant left terms", () => {
    const solved = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: constSym(1),
        right: sym("x"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: sym("x"),
        right: constSym(2),
      }),
    ]);

    expect(solved.contradictions).toHaveLength(1);
    expect(defined(solved.contradictions[0]).code).toBe(
      "constraint-value-conflict"
    );

    const truthyZero = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "truthy",
        left: constSym(0),
      }),
    ]);

    expect(truthyZero.contradictions).toHaveLength(1);
    expect(defined(truthyZero.contradictions[0]).code).toBe(
      "constraint-truthiness-conflict"
    );
  });

  it("detects cross-category type/nullish/NaN conflicts in one path", () => {
    const typeConflict = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "typeof",
        left: sym("x"),
        right: constSym("string"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: sym("x"),
        right: constSym(1),
      }),
    ]);

    expect(typeConflict.contradictions).toHaveLength(1);
    expect(defined(typeConflict.contradictions[0]).code).toBe(
      "constraint-type-value-conflict"
    );

    const nullishConflict = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "nullish",
        left: sym("x"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "eq",
        left: sym("x"),
        right: constSym(1),
      }),
    ]);

    expect(nullishConflict.contradictions).toHaveLength(1);
    expect(defined(nullishConflict.contradictions[0]).code).toBe(
      "constraint-nullish-conflict"
    );

    const nanConflict = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "eq",
        left: sym("x"),
        right: constSym(Number.NaN),
      }),
    ]);

    expect(nanConflict.contradictions).toHaveLength(1);

    const typeofTruthConflict = solveConstraints([
      symbolicConstraint({
        id: "c0",
        kind: "typeof",
        left: sym("x"),
        right: constSym("undefined"),
      }),
      symbolicConstraint({
        id: "c1",
        kind: "truthy",
        left: sym("x"),
      }),
    ]);

    expect(typeofTruthConflict.contradictions).toHaveLength(1);
  });

  it("keeps collected constraints complete for straight-line constant code", () => {
    const fixture = buildFixture(`
      function f(a) {
        const b = 1;
        if (a) { return b; }
        return b + 1;
      }
    `);
    const abstractResults = new Map<number, AbstractInterpretationResult>();
    const symbolicResults = new Map<
      number,
      ReturnType<typeof executeSymbolically>
    >();

    for (const cfg of fixture.functions) {
      const references = fixture.referencesFor(cfg);
      abstractResults.set(
        cfg.id,
        runAbstractInterpretation(cfg, { references, table: references.table })
      );
      symbolicResults.set(cfg.id, executeSymbolically(cfg));
    }

    const collected = collectConstraints({
      programCFG: fixture,
      abstractResults,
      symbolicResults,
    });

    expect(collected.truncated).toBe(false);
    expect(collected.complete).toBe(true);
    expect(solveConstraints(collected.constraints).complete).toBe(true);
  });
});

describe("abstract interpretation fail-closed boundaries", () => {
  it("degrades all bindings on with statements and direct eval", () => {
    const withRun = analyzeAbstract(`
      function f(o) {
        let x = 1;
        with (o) { x = 2; }
      }
    `);
    const withNode = defined(
      withRun.cfg.nodes.find(
        (node) =>
          node.kind === "statement" && node.node?.type === "WithStatement"
      )
    );
    const withKey = bindingKey(withRun.references, "x");
    const withState = defined(withRun.result.states.get(withNode.id)).after;

    expect(withState.get(withKey)).toEqual({ kind: "unknown" });

    const evalRun = analyzeAbstract(`
      function f() {
        let x = 1;
        eval("x = 2");
      }
    `);
    const evalNode = defined(
      evalRun.cfg.nodes.find(
        (node) =>
          node.kind === "statement" && node.node?.type === "ExpressionStatement"
      )
    );
    const evalKey = bindingKey(evalRun.references, "x");
    const evalState = defined(evalRun.result.states.get(evalNode.id)).after;

    expect(evalState.get(evalKey)).toEqual({ kind: "unknown" });
  });

  it("joins conditional static block effects instead of applying both blindly", () => {
    const { cfg, references, result } = analyzeAbstract(`
      function f(c) {
        let x = 1;
        class C { static { if (c) x = 2; } }
        if (x === 1) { let y = 1; }
      }
    `);
    const test = defined(firstNodeOfKind(cfg, "test"));
    const xKey = bindingKey(references, "x");
    const classNode = defined(
      cfg.nodes.find(
        (node) =>
          node.kind === "statement" && node.node?.type === "ClassDeclaration"
      )
    );
    const classState: AbstractState = defined(
      result.states.get(classNode.id)
    ).after;

    expect(result.branchFeasibility.get(test.id)).toBe("both");
    expect(classState.get(xKey)).not.toEqual({ kind: "constant", value: 2 });
  });

  it("detects eval inside class static blocks as a dynamic-code hazard", () => {
    const { result } = analyzeAbstract(`
      function f() {
        let x = 1;
        class C { static { eval("x = 2"); } }
        if (x === 1) { let y = 1; }
      }
    `);

    expect(result.complete).toBe(false);
    expect(
      result.limitations.some((entry) =>
        ["direct-eval", "dynamic-code"].includes(entry.code)
      )
    ).toBe(true);
  });

  it("invalidates captured bindings for computed object-method key coercion", () => {
    const { cfg, result } = analyzeAbstract(`
      function f() {
        let x = 1;
        const k = { toString() { x = 2; return "k"; } };
        const o = { [k]() {} };
        if (x === 1) { let y = 1; }
      }
    `);
    const test = defined(cfg.nodes.find((node) => node.kind === "test"));

    expect(result.branchFeasibility.get(test.id)).toBe("both");
  });

  it("applies return and throw expression effects before finally", () => {
    const { cfg, references, result } = analyzeAbstract(`
      function f() {
        let x = 1;
        function g() { x = 2; }
        try { return g(); } finally { let z = 1; }
      }
    `);
    const returnNode = defined(firstNodeOfKind(cfg, "return"));
    const xKey = bindingKey(references, "x");
    const after = defined(result.states.get(returnNode.id)).after;

    expect(after.get(xKey)).toEqual({ kind: "unknown" });
  });

  it("keeps a falsy refined value from being treated as non-nullish for ??", () => {
    const { cfg, references, result } = analyzeAbstract(`
      function f(x) {
        if (!x) { let y = x ?? 5; }
      }
    `);
    const yKey = bindingKey(references, "y");
    const yNode = defined(
      cfg.nodes.find(
        (node) =>
          node.kind === "declaration" &&
          node.node?.type === "VariableDeclaration" &&
          node.node.declarations.some(
            (declarator) =>
              declarator.id.type === "Identifier" && declarator.id.name === "y"
          )
      )
    );

    expect(defined(result.states.get(yNode.id)).after.get(yKey)).toEqual({
      kind: "unknown",
    });
  });

  it("keeps signed-zero equality ambiguous and rejects contradictory === refinements", () => {
    const { cfg, references, result } = analyzeAbstract(`
      function f(x) {
        if (x) {
          if (x === 0) { let y = 1; }
        }
      }
    `);
    const yKey = bindingKey(references, "y");
    const yNode = cfg.nodes.find(
      (node) =>
        node.kind === "declaration" &&
        node.node?.type === "VariableDeclaration" &&
        node.node.declarations.some(
          (declarator) =>
            declarator.id.type === "Identifier" && declarator.id.name === "y"
        )
    );

    expect(
      yNode ? result.states.get(yNode.id)?.before.get(yKey) : null
    ).toBeUndefined();

    const zeroRun = analyzeAbstract(`
      function f(x) {
        if (x === 0) { let y = 1 / x; }
      }
    `);
    const zeroKey = bindingKey(zeroRun.references, "y");
    const zeroNode = defined(
      zeroRun.cfg.nodes.find(
        (node) =>
          node.kind === "declaration" &&
          node.node?.type === "VariableDeclaration" &&
          node.node.declarations.some(
            (declarator) =>
              declarator.id.type === "Identifier" && declarator.id.name === "y"
          )
      )
    );

    expect(
      defined(zeroRun.result.states.get(zeroNode.id)).after.get(zeroKey)
    ).toEqual({ kind: "unknown" });
  });
});

describe("symbolic optional chain parentheses", () => {
  it("evaluates call arguments after a parenthesized optional chain", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 1;
        const o = null;
        (o?.m)(x = 2);
        if (x === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toContain(2);
  });

  it("evaluates computed keys after a parenthesized optional chain", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 1;
        const o = null;
        (o?.p)[x = 2];
        if (x === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toContain(2);
  });

  it("still short-circuits an unparenthesized optional call", () => {
    const { cfg } = functionCfg(`
      function f() {
        let x = 1;
        const o = null;
        const v = o?.m(x = 2);
        if (x === 1) { return 1; }
        return 2;
      }
    `);
    const result = executeSymbolically(cfg);

    expect(returnValues(result)).toEqual([1]);
  });
});
