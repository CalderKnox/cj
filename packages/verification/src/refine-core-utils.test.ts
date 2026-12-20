import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import type * as t from "@babel/types";
import { collectGlobalMemberWrites } from "@cj/core/utils/globals-dynamic-code.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";
import { describe, expect, it } from "vitest";

const traverse = _traverse;

function programPathOf(code: string) {
  const ast = parse(code, { sourceType: "script" });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  // SAFETY: the Program visitor runs before traverse returns; TypeScript does
  // not observe assignments performed inside the visitor callback.
  const result = programPath as NodePath<t.Program> | null;

  if (result === null) {
    throw new Error("fixture has no Program");
  }

  return result;
}

describe("__defineGetter__ / __defineSetter__ global taint", () => {
  it("records global object accessor keys as tainted globals", () => {
    for (const [code, key] of [
      ['globalThis.__defineGetter__("atob", function () {});', "atob"],
      ['globalThis.__defineSetter__("Object", function (value) {});', "Object"],
      [
        'var g = globalThis; g.__defineGetter__("JSON", function () {});',
        "JSON",
      ],
      ['window.__defineGetter__("RegExp", function () {});', "RegExp"],
    ] as const) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.tainted.has(key), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }

    const dynamic = collectGlobalTaint(
      programPathOf(
        'var key = "atob"; globalThis.__defineSetter__(key, function () {});'
      )
    );

    expect(dynamic.tainted.has("*")).toBe(true);
  });

  it("records static numeric and bigint accessor keys against prototypes", () => {
    const numeric = collectGlobalTaint(
      programPathOf("String.prototype.__defineGetter__(0, function () {});")
    );

    expect(numeric.prototypeTainted.has("0")).toBe(true);

    const bigint = collectGlobalTaint(
      programPathOf("String.prototype.__defineSetter__(1n, function () {});")
    );

    expect(bigint.prototypeTainted.has("1")).toBe(true);
  });

  it("keeps ordinary object accessors free of wildcard pollution", () => {
    const taint = collectGlobalTaint(
      programPathOf(
        'var holder = {}; holder.__defineGetter__("custom", function () {});'
      )
    );

    expect(taint.tainted.has("custom")).toBe(true);
    expect(taint.tainted.has("*")).toBe(false);
    expect(taint.prototypeTainted.has("custom")).toBe(false);
    expect(taint.prototypeTainted.has("*")).toBe(false);
    expect(taint.unobservableWrites.length).toBeGreaterThan(0);
  });
});

describe("unbound logical assignment global aliases", () => {
  it("treats unbound logical assignments to the global object as aliases", () => {
    for (const code of [
      'g ||= globalThis; var k = "x"; g[k] = 1;',
      'g ??= window; var k = "x"; g[k] = 1;',
      'g &&= globalThis; var k = "x"; g[k] = 1;',
    ]) {
      expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
        true
      );
    }

    const dynamic = collectGlobalTaint(
      programPathOf('g ||= globalThis; g.eval("1");')
    );

    expect(dynamic.hasDynamicCode).toBe(true);
  });

  it("does not alias unbound identifiers through non-aliasing operators", () => {
    const writes = collectGlobalMemberWrites(
      programPathOf('g += globalThis; var k = "x"; g[k] = 1;')
    );

    expect(writes.has("*")).toBe(false);

    const destructured = collectGlobalMemberWrites(
      programPathOf('({ x: g } = { x: globalThis }); var k = "x"; g[k] = 1;')
    );

    expect(destructured.has("*")).toBe(true);
  });

  it("propagates global aliases through value-producing logical assignments", () => {
    for (const code of [
      'var h; var q = (h ||= globalThis); var k = "x"; q[k] = 1;',
      'var h; var q = (h ??= window); var k = "x"; q[k] = 1;',
      'var h = {}; var q = (h &&= globalThis); var k = "x"; q[k] = 1;',
      'var g = globalThis; var h = {}; var q = (h ||= g); var k = "x"; q[k] = 1;',
      'function f(g) { var k = "x"; g[k] = 1; } var h; f(h ||= globalThis);',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);
    }

    const dynamic = collectGlobalTaint(
      programPathOf('var h; var q = (h ||= window); const e = q.eval; e("1");')
    );

    expect(dynamic.hasDynamicCode).toBe(true);
  });

  it("keeps non-global logical assignment values untainted", () => {
    for (const code of [
      'var h = 1; var q = (h ||= {}); var k = "x"; q[k] = 1;',
      'var h = {}; var q = (h &&= {}); var k = "x"; q[k] = 1;',
      'var h = null; var q = (h ??= {}); var k = "x"; q[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
    }
  });
});

describe("apply array binding stability", () => {
  const mutatedCases = [
    'function f(a, g) { var k = "x"; g[k] = 1; } var args = [{}]; args.push(globalThis); f.apply(null, args);',
    'function f(g) { var k = "x"; g[k] = 1; } const args = [{}]; args[0] = globalThis; f.apply(null, args);',
    'function f(g) { var k = "x"; g[k] = 1; } const args = [{}]; [args[0]] = [globalThis]; f.apply(null, args);',
    'function f(g) { var k = "x"; g[k] = 1; } const args = [{}]; for (args[0] of [[globalThis]]) {} f.apply(null, args);',
  ];

  it("fails closed when an apply array binding is mutated", () => {
    for (const code of mutatedCases) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);

      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.tainted.has("*"), code).toBe(true);
    }
  });

  it("keeps stable apply array bindings and read-only references accepted", () => {
    const stable = collectGlobalMemberWrites(
      programPathOf(
        'function f(g) { var k = "x"; g[k] = 1; } const args = [globalThis]; f.apply(null, args);'
      )
    );

    expect(stable.has("*")).toBe(true);

    for (const code of [
      'function f(a, g) { var k = "x"; g[k] = 1; } const args = [{}, {}]; f.apply(null, args);',
      'function f(a, g) { var k = "x"; g[k] = 1; } const args = [null, {}]; console.log(args.length); f.apply(null, args);',
      'function f(a, g) { var k = "x"; g[k] = 1; } const args = [{}, {}]; console.log(args[0]); f.apply(null, args);',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
    }
  });

  it("resolves apply array elements in the binding declaration scope", () => {
    const leaked = collectGlobalMemberWrites(
      programPathOf(
        'function f(g) { var k = "x"; g[k] = 1; } function outer() { const x = globalThis; const args = [x]; function inner() { const x = {}; f.apply(null, args); } inner(); } outer();'
      )
    );

    expect(leaked.has("*")).toBe(true);
    expect(
      collectGlobalTaint(
        programPathOf(
          'function f(g) { var k = "x"; g[k] = 1; } function outer() { const x = globalThis; const args = [x]; function inner() { const x = {}; f.apply(null, args); } inner(); } outer();'
        )
      ).tainted.has("*")
    ).toBe(true);

    const shadowed = collectGlobalMemberWrites(
      programPathOf(
        'function f(g) { var k = "x"; g[k] = 1; } function outer() { const x = {}; const args = [x]; function inner() { const x = globalThis; f.apply(null, args); } inner(); } outer();'
      )
    );

    expect(shadowed.has("*")).toBe(false);
    expect(
      collectGlobalTaint(
        programPathOf(
          'function f(g) { var k = "x"; g[k] = 1; } function outer() { const x = {}; const args = [x]; function inner() { const x = globalThis; f.apply(null, args); } inner(); } outer();'
        )
      ).tainted.has("*")
    ).toBe(false);
  });
});

describe("array destructuring pattern resolution", () => {
  it("fails closed when a spread occurs at or before the target member", () => {
    const spreadBefore = collectGlobalMemberWrites(
      programPathOf(
        'const src = [0, window]; let h = {}; let a; [a, h.x] = [...src, {}]; const k = "y"; h.x[k] = 1;'
      )
    );

    expect(spreadBefore.has("*")).toBe(true);

    const spreadAtTarget = collectGlobalMemberWrites(
      programPathOf(
        'const src = [window]; let h = {}; let a; [a, h.x] = [0, ...src]; const k = "y"; h.x[k] = 1;'
      )
    );

    expect(spreadAtTarget.has("*")).toBe(true);
  });

  it("fails closed for non-literal array RHS destructuring", () => {
    const windowArray = collectGlobalMemberWrites(
      programPathOf(
        'const arr = [0, window]; let h = {}; let a; [a, h.x] = arr; const k = "y"; h.x[k] = 1;'
      )
    );

    expect(windowArray.has("*")).toBe(true);

    const unknownArray = collectGlobalMemberWrites(
      programPathOf(
        'let arr; let h = {}; let a; [a, h.x] = arr; const k = "y"; h.x[k] = 1;'
      )
    );

    expect(unknownArray.has("*")).toBe(true);
  });

  it("accepts literal destructuring of a global member", () => {
    const writes = collectGlobalMemberWrites(
      programPathOf(
        'let h = {}; let a; [a, h.x] = [0, window]; const k = "y"; h.x[k] = 1;'
      )
    );

    expect(writes.has("*")).toBe(true);
  });

  it("keeps ordinary non-global destructuring untainted", () => {
    for (const code of [
      'let h = {}; let a; [a, h.x] = [0, {}]; const k = "y"; h.x[k] = 1;',
      'const arr = [0, {}]; let h = {}; let a; [a, h.x] = arr; const k = "y"; h.x[k] = 1;',
      'let h = { x: {} }; const k = "y"; ({ x: h.x } = { x: {} }); h.x[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
    }
  });
});

describe("assignment-expression callables and self-named functions", () => {
  it("resolves call sites and returned prototypes through assignment IIFEs", () => {
    const assignedCall = collectGlobalMemberWrites(
      programPathOf(
        'var f; (f = function (g) { var k = "x"; g[k] = 1; })(globalThis);'
      )
    );

    expect(assignedCall.has("*")).toBe(true);

    const taint = collectGlobalTaint(
      programPathOf(
        'var f; var k = "x"; var p = (f = function () { return String.prototype; })(); p[k] = function () {};'
      )
    );

    expect(taint.prototypeTainted.has("*")).toBe(true);
    expect(taint.unobservableWrites.length).toBeGreaterThan(0);
  });

  it("tracks recursive calls through named function expression bindings", () => {
    const recursive = collectGlobalMemberWrites(
      programPathOf(
        'var f = function g(x) { var k = "x"; x[k] = 1; g(globalThis); }; f({});'
      )
    );

    expect(recursive.has("*")).toBe(true);

    const ordinary = collectGlobalMemberWrites(
      programPathOf(
        'var f = function g(x) { var k = "x"; x[k] = 1; g({}); }; f({});'
      )
    );

    expect(ordinary.has("*")).toBe(false);
  });

  it("keeps direct assignment IIFEs with ordinary arguments untainted", () => {
    const taint = collectGlobalTaint(
      programPathOf(
        'var f; var k = "x"; var p = (f = function () { return {}; })(); p[k] = 1;'
      )
    );

    expect(taint.prototypeTainted.has("x")).toBe(false);
    expect(taint.prototypeTainted.has("*")).toBe(false);
  });
});
