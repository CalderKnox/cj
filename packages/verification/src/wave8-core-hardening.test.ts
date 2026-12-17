import fs from "node:fs";

import { parse } from "@babel/parser";
import type { Binding, NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import type * as t from "@babel/types";
import { boundaryValues } from "@cj/core/shared/boundary-values.js";
import { solveImmediateDominators } from "@cj/core/shared/dominators.js";
import { assertNoPathCollision } from "@cj/core/utils/fs.js";
import { isUnknownValueNode } from "@cj/core/utils/globals-alias-values.js";
import { getterReturnSources } from "@cj/core/utils/globals-getter-sources.js";
import {
  collectPrototypeAliases,
  isPrototypeValue,
  resolveBuiltinReceiverName,
  resolveBuiltinReceiverNames,
} from "@cj/core/utils/globals-prototypes.js";
import {
  collectGlobalTaint,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";
import { isGlobalBindingWritableByDynamicCode } from "@cj/core/utils/scope.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const traverse = _traverse;

afterEach(() => {
  vi.restoreAllMocks();
});

function programPathOf(
  code: string,
  sourceType: "script" | "module" = "script"
) {
  const ast = parse(code, { sourceType });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  // SAFETY: the Program visitor runs before traverse returns.
  const result = programPath as NodePath<t.Program> | null;

  if (result === null) {
    throw new Error("fixture has no Program");
  }

  return result;
}

function expressionOf(source: string) {
  const path = programPathOf(`(${source});`).get("body")[0];

  if (!path?.isExpressionStatement()) {
    throw new Error("fixture has no expression statement");
  }

  const expressionPath = path.get("expression");

  if (!expressionPath.node || !expressionPath.isExpression()) {
    throw new Error("fixture expression is missing");
  }

  return expressionPath;
}

function bindingOf(programPath: NodePath<t.Program>, name: string) {
  const binding: Binding | undefined = programPath.scope.getBinding(name);

  if (!binding) {
    throw new Error(`missing binding ${name}`);
  }

  return binding;
}

function getterSourcesOf(code: string) {
  const programPath = programPathOf(`var holder = { ${code} };`);
  let method: NodePath<t.ObjectMethod> | null = null;

  programPath.traverse({
    ObjectMethod(path: NodePath<t.ObjectMethod>) {
      if (path.node.kind === "get") {
        method = path;
        path.stop();
      }
    },
  });

  // SAFETY: the ObjectMethod visitor only assigns an ObjectMethod path or null.
  const result = method as NodePath<t.ObjectMethod> | null;

  if (!result) {
    throw new Error("fixture has no getter");
  }

  return getterReturnSources(result.node, result.scope);
}

function realPathOf(value: fs.PathLike) {
  return typeof value === "string" ? value : value.toString();
}

function taintOf(code: string) {
  return collectGlobalTaint(programPathOf(code));
}

describe("descriptor alias stability", () => {
  it("fails closed for mutated or escaping descriptor aliases", () => {
    for (const code of [
      'const d = { enumerable: true }; d.enumerable = false; Object.defineProperty(globalThis, "atob", d);',
      'const d = { enumerable: true }; delete d.enumerable; Object.defineProperty(globalThis, "atob", d);',
      'const d = { enumerable: true }; Object.assign(d, { enumerable: false }); Object.defineProperty(globalThis, "atob", d);',
      'const d = { enumerable: true }; mutate(d); Object.defineProperty(globalThis, "atob", d);',
      'const d = { enumerable: true }; const alias = d; Object.defineProperty(globalThis, "atob", d);',
      'const d = { enumerable: true }; returnValue(d); Object.defineProperty(globalThis, "atob", d);',
      "const d = { enumerable: true }; d.enumerable = false; Object.defineProperties(globalThis, { atob: d });",
    ]) {
      const taint = taintOf(code);

      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("keeps inline and provably read-only descriptor literals observable", () => {
    for (const code of [
      'Object.defineProperty(globalThis, "atob", { value: 1, enumerable: true });',
      'const d = { value: 1, enumerable: true }; Object.defineProperty(globalThis, "atob", d);',
      'const d = { value: 1, enumerable: true }; if (d.enumerable) {} Object.defineProperty(globalThis, "atob", d);',
    ]) {
      const taint = taintOf(code);

      expect(taint.unobservableWrites).toHaveLength(0);
    }
  });
});

describe("conditional and logical builtin resolution", () => {
  it("resolves prototype aliases through conditional, logical and sequence chains", () => {
    for (const code of [
      "var cond = true; var p = (cond ? String : Object).prototype; p.custom = function () {};",
      "var cond = true; (cond ? String : Object).prototype.custom = function () {};",
      "var cond = true; var S = cond ? String : Object; var p = S.prototype; p.custom = function () {};",
      "var p = (null || String).prototype; p.custom = function () {};",
      "var p = (0, String).prototype; p.custom = function () {};",
      'var cond = true; var p = (cond ? "x" : 1).constructor.prototype; p.custom = function () {};',
    ]) {
      const taint = taintOf(code);

      expect(taint.prototypeTainted.has("custom"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("resolves conditional and logical receiver name sets", () => {
    const conditional = expressionOf("cond ? String : Object");
    const names = resolveBuiltinReceiverNames(
      conditional.node,
      conditional.scope,
      collectPrototypeAliases(programPathOf("cond;"))
    );

    expect([...names].sort()).toEqual(["Object", "String"]);
    expect(
      resolveBuiltinReceiverName(
        conditional.node,
        conditional.scope,
        collectPrototypeAliases(programPathOf("cond;"))
      )
    ).not.toBeNull();

    const logical = expressionOf("cond && Reflect");
    const logicalNames = resolveBuiltinReceiverNames(
      logical.node,
      logical.scope,
      collectPrototypeAliases(programPathOf("cond;"))
    );

    expect(logicalNames.has("Reflect")).toBe(true);
  });

  it("does not taint ordinary conditional prototype writes", () => {
    const taint = taintOf(
      "var cond = true; var p = (cond ? {} : {}).prototype; p.custom = 1;"
    );

    expect(taint.prototypeTainted.has("custom")).toBe(false);
    expect(taint.prototypeTainted.has("*")).toBe(false);
  });
});

describe("optional call handling", () => {
  it("recognises optional getPrototypeOf and optional factory calls", () => {
    for (const code of [
      'var p = Object.getPrototypeOf?.("x"); p.custom = function () {};',
      "var p = Object.getPrototypeOf?.({}); p.custom = function () {};",
      'var p = Object?.getPrototypeOf("x"); p.custom = function () {};',
      'var cond = true; var p = (cond ? Object : null)?.getPrototypeOf?.("x"); p.custom = function () {};',
      "function get() { return String.prototype; } var p = get?.(); p.custom = function () {};",
      "var make = function () { return function () { return String.prototype; }; }; var f = make?.(); var p = f(); p.custom = function () {};",
    ]) {
      const taint = taintOf(code);

      expect(taint.prototypeTainted.has("custom"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("does not taint optional calls returning ordinary objects", () => {
    for (const code of [
      "function get() { return {}; } var p = get?.(); p.custom = 1;",
    ]) {
      const taint = taintOf(code);

      expect(taint.prototypeTainted.has("custom"), code).toBe(false);
      expect(taint.prototypeTainted.has("*"), code).toBe(false);
    }
  });
});

describe("global object member prototype aliases", () => {
  it("tracks unbound script globals assigned prototypes through global objects", () => {
    for (const code of [
      "globalThis.p = String.prototype; p.custom = function () {};",
      "window.p = String.prototype; p.custom = function () {};",
      "var g = globalThis; g.p = String.prototype; p.custom = function () {};",
      "var p; globalThis.p = String.prototype; p.custom = function () {};",
      'globalThis["p"] = String.prototype; p.custom = function () {};',
      "({ x: globalThis.p } = { x: String.prototype }); p.custom = function () {};",
    ]) {
      const taint = taintOf(code);

      expect(taint.prototypeTainted.has("custom"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("fails closed for computed global prototype property writes", () => {
    const taint = taintOf(
      'var k = "p"; globalThis[k] = String.prototype; Object.defineProperty(q, "custom", { value: 1 });'
    );

    expect(taint.prototypeTainted.has("custom")).toBe(true);
    expect(taint.unobservableWrites.length).toBeGreaterThan(0);
  });

  it("tracks unbound holder member writes and ignores non-prototype globals", () => {
    const holder = taintOf(
      "h2.p = String.prototype; h2.p.custom = function () {};"
    );

    expect(holder.prototypeTainted.has("custom")).toBe(true);

    const ordinary = taintOf(
      "globalThis.p = {}; p.custom = 1; var h = {}; h.p = {}; h.p.custom = 1;"
    );

    expect(ordinary.prototypeTainted.has("custom")).toBe(false);
    expect(ordinary.prototypeTainted.has("*")).toBe(false);
  });
});

describe("getter local value hardening", () => {
  it("fails closed for declared locals with no source and unmodelled writes", () => {
    for (const code of [
      "get p() { let x; return x; }",
      "get p() { let x = {}; x++; return x; }",
      "get p() { let x = {}; x += 1; return x; }",
      "get p() { let x = {}; for (const k in { a: 1 }) { x = k; } return x; }",
      "get p() { let x = {}; x.inner = String.prototype; return x; }",
    ]) {
      const sources = getterSourcesOf(code);

      expect(
        sources.some((source) => isUnknownValueNode(source.node)),
        code
      ).toBe(true);
    }
  });

  it("records destructuring, loop and update writes where feasible", () => {
    for (const code of [
      "get p() { let x; [x] = [String.prototype]; return x; }",
      "get p() { let x; ({ a: x } = { a: String.prototype }); return x; }",
      "get p() { const [x] = [String.prototype]; return x; }",
      "get p() { const { inner } = { inner: String.prototype }; return inner; }",
      "get p() { const h = { inner: String.prototype }; const { inner } = h; return inner; }",
      "get p() { let x; for (x of [String.prototype]) {} return x; }",
      "get p() { for (const x of [String.prototype]) { return x; } }",
      "get p() { let [x = String.prototype] = []; return x; }",
      "get p() { let x; [x = String.prototype] = []; return x; }",
    ]) {
      const taint = taintOf(
        `var h = { ${code} }; h.p.custom = function () {};`
      );

      expect(taint.prototypeTainted.has("custom"), code).toBe(true);
    }
  });

  it("keeps ordinary destructured and loop getter locals untainted", () => {
    for (const code of [
      "get p() { const { inner } = { inner: {} }; return inner; }",
      "get p() { let x; [x] = [{}]; return x; }",
      "get p() { let x; for (x of [{}]) {} return x; }",
      "get p() { let [x = {}] = []; return x; }",
    ]) {
      const taint = taintOf(`var h = { ${code} }; h.p.custom = 1;`);

      expect(taint.prototypeTainted.has("custom"), code).toBe(false);
      expect(taint.prototypeTainted.has("*"), code).toBe(false);
    }
  });
});

describe("spread prototype arguments", () => {
  it("marks prototype wildcards for literal and aliased spread arguments", () => {
    for (const code of [
      'function install(p) { Object.defineProperty(p, "custom", { value: 1 }); } install(...[String.prototype]);',
      'function install(p) { Object.defineProperty(p, "custom", { value: 1 }); } var args = [String.prototype]; install(...args);',
      'function install(p) { Object.defineProperty(p, "custom", { value: 1 }); } var base = [String.prototype]; install(...[...base]);',
      'function install(p) { Object.defineProperty(p, "custom", { value: 1 }); } install(...unknownArgs);',
      'function install(p) { Object.defineProperty(p, "custom", { value: 1 }); } var args = [{}]; args.push(String.prototype); install(...args);',
    ]) {
      const taint = taintOf(code);

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(isPrototypeTainted(taint, "custom"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("preserves ordinary spread calls without prototypes", () => {
    for (const code of [
      "function install(p) {} install(...[{}]);",
      "function install(p) {} install(...[1, 2]);",
      "function install(p) {} install(...[]);",
      "function install(p) {} var args = [{}]; install(...args);",
      "function install(p) {} install(...[globalThis]);",
      "function install(p) {} var args = [{}]; console.log(args.length); install(...args);",
    ]) {
      const taint = taintOf(code);

      expect(taint.prototypeTainted.has("*"), code).toBe(false);
    }
  });
});

describe("signed zero boundary values", () => {
  it("adds -0 for zero inputs without duplicating the input sign", () => {
    const positiveZero = boundaryValues(0);

    expect(positiveZero).toHaveLength(3);
    expect(positiveZero.some((candidate) => Object.is(candidate, -0))).toBe(
      true
    );
    expect(positiveZero.some((candidate) => Object.is(candidate, 0))).toBe(
      false
    );
    expect(positiveZero).toContain(1);
    expect(positiveZero).toContain(-1);

    const negativeZero = boundaryValues(-0);

    expect(negativeZero).toEqual([0, 1, -1]);
    expect(negativeZero.some((candidate) => Object.is(candidate, -0))).toBe(
      false
    );
    expect(boundaryValues(5)).toEqual([0, 1, -1, 4, 6]);
  });
});

describe("dominator work budget", () => {
  it("charges first predecessors and intersect hops", () => {
    const predecessors = new Map<string, string[]>([
      ["root", []],
      ["a", ["root"]],
      ["b", ["a"]],
      ["c", ["b"]],
    ]);
    const order = ["root", "a", "b", "c"];
    const solved = solveImmediateDominators(
      "root",
      order,
      (id) => predecessors.get(id) ?? [],
      Number.POSITIVE_INFINITY
    );

    expect(solved.converged).toBe(true);
    expect(solved.idom.get("c")).toBe("b");

    const exhausted = solveImmediateDominators(
      "root",
      order,
      (id) => predecessors.get(id) ?? [],
      Number.POSITIVE_INFINITY,
      0
    );

    expect(exhausted.converged).toBe(false);
    expect(exhausted.workExceeded).toBe(true);
    expect(exhausted.iterations).toBe(1);
  });
});

describe("path collision per-path case sensitivity", () => {
  it("rejects a case-only collision when only the write path is on a case-insensitive volume", () => {
    const stats = new Map<string, { dev: number; ino: number }>([
      ["/virtual/cs/input.js", { dev: 1, ino: 1 }],
      ["/virtual/cs", { dev: 1, ino: 10 }],
      ["/virtual", { dev: 1, ino: 11 }],
      ["/virtual/CS/INPUT.JS", { dev: 2, ino: 2 }],
      ["/virtual/CS/input.js", { dev: 2, ino: 2 }],
    ]);

    vi.spyOn(fs.realpathSync, "native").mockImplementation(realPathOf);
    vi.spyOn(fs, "statSync").mockImplementation((value: fs.PathLike) => {
      const key = realPathOf(value);
      const entry = stats.get(key);

      if (!entry) {
        throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
      }

      // SAFETY: only dev / ino are read from stat results by the collision guard.
      return { ...entry } as fs.Stats;
    });

    expect(() =>
      assertNoPathCollision("/virtual/cs/input.js", ["/virtual/CS/INPUT.JS"])
    ).toThrow(/input file/);
  });
});

describe("module direct eval binding writes", () => {
  it("marks module var and let bindings writable only under direct eval", () => {
    const moduleProgram = programPathOf(
      "var value = 1; let item = 2; const fixed = 3; function fn() {}",
      "module"
    );
    const directEval = { hasDirectEval: true, hasDynamicCode: false };
    const indirect = { hasDirectEval: false, hasDynamicCode: true };

    expect(
      isGlobalBindingWritableByDynamicCode(
        bindingOf(moduleProgram, "value"),
        directEval
      )
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(
        bindingOf(moduleProgram, "item"),
        directEval
      )
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(
        bindingOf(moduleProgram, "fn"),
        directEval
      )
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(
        bindingOf(moduleProgram, "fixed"),
        directEval
      )
    ).toBe(false);
    expect(
      isGlobalBindingWritableByDynamicCode(
        bindingOf(moduleProgram, "value"),
        indirect
      )
    ).toBe(false);
    expect(
      isGlobalBindingWritableByDynamicCode(
        bindingOf(moduleProgram, "item"),
        indirect
      )
    ).toBe(false);
  });

  it("still treats script dynamic code as writable and supports direct-only taint", () => {
    const script = programPathOf(
      "var value = 1; let item = 2; const fixed = 3;"
    );

    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "value"), {
        hasDirectEval: true,
      })
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "item"), {
        hasDynamicCode: true,
      })
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "fixed"), {
        hasDirectEval: true,
        hasDynamicCode: true,
      })
    ).toBe(false);
  });
});

describe("prototype value helper optional calls", () => {
  it("treats optional getPrototypeOf calls as prototype values", () => {
    const expression = expressionOf('Object.getPrototypeOf?.("x")');
    const aliases = collectPrototypeAliases(
      programPathOf('Object.getPrototypeOf?.("x");')
    );

    expect(isPrototypeValue(expression.node, expression.scope, aliases)).toBe(
      true
    );
  });
});
