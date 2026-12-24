import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import type * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  descriptorIsObservable,
  descriptorsHaveUnobservable,
} from "@cj/core/utils/globals-dynamic-code.js";
import {
  collectGlobalTaint,
  isGlobalObjectAliasRisk,
  isPrototypeTainted,
  isUnshadowedGlobal,
} from "@cj/core/utils/globals.js";
import {
  PURE_STRING_METHOD_NAMES,
  PURE_STRING_METHOD_NAME_SET,
  isPureStringMethodName,
  pureStringMethodNameSet,
} from "@cj/core/utils/string-method-names.js";
import { describe, expect, it } from "vitest";

const traverse = _traverse;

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

function referencedIdentifierPathOf(
  programPath: NodePath<t.Program>,
  name: string
) {
  let found: NodePath<t.Identifier> | null = null;

  programPath.traverse({
    Identifier(path: NodePath<t.Identifier>) {
      if (path.node.name === name && path.isReferencedIdentifier()) {
        found = path;
      }
    },
  });

  // SAFETY: the traversal callback assigns only an Identifier path or null.
  const result = found as NodePath<t.Identifier> | null;

  if (result === null) {
    throw new Error(`fixture has no reference to ${name}`);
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

describe("dynamic code prototype taint", () => {
  it("treats direct eval and Function as prototype wildcards", () => {
    for (const code of [
      'eval("String.prototype.slice = function () {}");',
      'Function("String.prototype.slice = function () {}")();',
      '(0, eval)("String.prototype.slice = function () {}");',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(isPrototypeTainted(taint, "slice"), code).toBe(true);
      expect(isPrototypeTainted(taint, "unrelated"), code).toBe(true);
    }
  });

  it("accepts explicit flag-only taint inputs and leaves clean taint unaffected", () => {
    expect(
      isPrototypeTainted(
        { prototypeTainted: new Set(), hasDirectEval: true },
        "slice"
      )
    ).toBe(true);
    expect(
      isPrototypeTainted(
        { prototypeTainted: new Set(), hasDynamicCode: true },
        "slice"
      )
    ).toBe(true);
    expect(
      isPrototypeTainted({ prototypeTainted: new Set(["slice"]) }, "join")
    ).toBe(false);
    expect(isPrototypeTainted(null, "slice")).toBe(false);
  });
});

describe("unshadowed global fail-closed", () => {
  it("rejects globals when Function-built code or with can rewrite them", () => {
    const dynamic = programPathOf('Function("atob = function () {}")(); atob;');
    const dynamicTaint = collectGlobalTaint(dynamic);

    expect(dynamicTaint.hasDynamicCode).toBe(true);
    expect(
      isUnshadowedGlobal(
        referencedIdentifierPathOf(dynamic, "atob"),
        "atob",
        dynamicTaint
      )
    ).toBe(false);

    const withProgram = programPathOf("with ({}) { atob; }");
    const withTaint = collectGlobalTaint(withProgram);

    expect(withTaint.hasWith).toBe(true);
    expect(
      isUnshadowedGlobal(
        referencedIdentifierPathOf(withProgram, "atob"),
        "atob",
        withTaint
      )
    ).toBe(false);
  });

  it("rejects partial taint flags and accepts a clean unbound global", () => {
    const clean = programPathOf("atob;");
    const cleanTaint = collectGlobalTaint(clean);
    const path = referencedIdentifierPathOf(clean, "atob");

    expect(isUnshadowedGlobal(path, "atob", cleanTaint)).toBe(true);
    expect(
      isUnshadowedGlobal(path, "atob", {
        ...cleanTaint,
        hasDynamicCode: true,
      })
    ).toBe(false);
    expect(
      isUnshadowedGlobal(path, "atob", { ...cleanTaint, hasWith: true })
    ).toBe(false);
  });
});

describe("computed builtin method names", () => {
  it("marks wildcards for computed calls on builtin receivers", () => {
    for (const code of [
      'Object["define" + "Property"](globalThis, "atob", { value: 1 });',
      'var method = "defineProperty"; Reflect[method](globalThis, "atob", 1);',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.tainted.has("*"), code).toBe(true);
      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("marks global member write wildcards for computed builtin calls", () => {
    for (const code of [
      'Object["define" + "Property"](globalThis, "atob", { value: 1 });',
      'var method = "defineProperty"; Reflect[method](globalThis, "atob", 1);',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);
    }
  });

  it("accepts computed calls on ordinary receivers", () => {
    const code = 'const receiver = {}; receiver["run" + "Task"]();';
    const taint = collectGlobalTaint(programPathOf(code));

    expect(taint.tainted.has("*")).toBe(false);
    expect(taint.prototypeTainted.has("*")).toBe(false);
    expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(false);
  });

  it("marks computed calls on prototype targets as prototype wildcards", () => {
    const taint = collectGlobalTaint(
      programPathOf(
        'String.prototype["__define" + "Getter__"]("slice", function () {});'
      )
    );

    expect(taint.prototypeTainted.has("*")).toBe(true);
  });
});

describe("builtin receiver aliases", () => {
  it("resolves Object and Reflect aliases including simple chains", () => {
    for (const code of [
      'const O = Object; O.defineProperty(globalThis, "atob", { value: 1 });',
      'const A = Object; const O = A; O.defineProperty(globalThis, "atob", { value: 1 });',
      "const O = Object; O.defineProperties(globalThis, { atob: { value: 1 } });",
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.tainted.has("atob"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }

    const assign = collectGlobalTaint(
      programPathOf(
        "const O = window.Object; O.assign(globalThis, { atob: function () {} });"
      )
    );

    expect(assign.tainted.has("atob")).toBe(true);

    for (const code of [
      'const R = Reflect; R.set(globalThis, "atob", function () {});',
      'const R = Reflect; R.defineProperty(globalThis, "atob", { value: 1 });',
      'const R = window.Reflect; R.deleteProperty(globalThis, "atob");',
    ]) {
      expect(
        collectGlobalTaint(programPathOf(code)).tainted.has("atob"),
        code
      ).toBe(true);
    }
  });

  it("resolves aliased prototype writes through Reflect and Object", () => {
    for (const code of [
      'const R = Reflect; R.defineProperty(String.prototype, "slice", { value: function () {} });',
      'const R = Reflect; R.set(String.prototype, "slice", function () {});',
      'const R = Reflect; R.deleteProperty(String.prototype, "slice");',
      'const O = Object; O["define" + "Property"](String.prototype, "slice", { value: function () {} });',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(
        taint.prototypeTainted.has("slice") || taint.prototypeTainted.has("*"),
        code
      ).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("accepts shadowed or ordinary aliases as builtin receivers", () => {
    for (const code of [
      'function f(Object) { Object.defineProperty(globalThis, "atob", { value: 1 }); }',
      'const O = {}; O.defineProperty(globalThis, "atob", { value: 1 });',
    ]) {
      expect(
        collectGlobalTaint(programPathOf(code)).tainted.has("atob"),
        code
      ).toBe(false);
    }
  });
});

describe("descriptor observability", () => {
  it("accepts only own enumerable data descriptors", () => {
    const accepted = expressionOf("{ value: 1, enumerable: true }");

    expect(descriptorIsObservable(accepted.node, accepted.scope)).toBe(true);

    const descriptors = expressionOf(
      "{ atob: { value: 1, enumerable: true } }"
    );

    expect(
      descriptorsHaveUnobservable(descriptors.node, descriptors.scope)
    ).toBe(false);
  });

  it("rejects __proto__ inheritance, accessors and dynamic keys", () => {
    const rejectedDescriptors = [
      "{ __proto__: { get: function () { return 1; } }, value: 1, enumerable: true }",
      '{ ["__proto__"]: { enumerable: true }, value: 1, enumerable: true }',
      "{ get enumerable() { return true; } }",
      "{ [dynamicKey]: true, value: 1, enumerable: true }",
      "{ value: 1, enumerable: false }",
    ];

    for (const source of rejectedDescriptors) {
      const expression = expressionOf(source);

      expect(
        descriptorIsObservable(expression.node, expression.scope),
        source
      ).toBe(false);
    }

    const rejectedTables = [
      "({ [dynamicKey]: { value: 1, enumerable: true } })",
      '({ ["__proto__"]: { value: 1, enumerable: true } })',
      "({ atob: { __proto__: { get: function () { return 1; } }, value: 1, enumerable: true } })",
      "({ atob: { value: 1, enumerable: false } })",
    ];

    for (const source of rejectedTables) {
      const expression = expressionOf(source);

      expect(
        descriptorsHaveUnobservable(expression.node, expression.scope),
        source
      ).toBe(true);
    }
  });

  it("marks descriptor writes with inherited accessors as unobservable", () => {
    const taint = collectGlobalTaint(
      programPathOf(
        'Object.defineProperty(globalThis, "atob", { __proto__: { get: function () { return 1; } }, value: 1, enumerable: true });'
      )
    );

    expect(taint.unobservableWrites.length).toBeGreaterThan(0);
  });
});

describe("prototype alias convergence", () => {
  function reversedAliasChain(length: number) {
    const names = Array.from({ length }, (_, index) => `alias${index}`);
    const declarations = names.map((name, index) =>
      index === length - 1
        ? `var ${name} = String.prototype;`
        : `var ${name} = ${names[index + 1]};`
    );

    return `${declarations.join(" ")} var k = "x"; ${names[0]}[k] = function () {};`;
  }

  it("iterates beyond eight passes for reversed alias chains", () => {
    const taint = collectGlobalTaint(programPathOf(reversedAliasChain(12)));

    expect(taint.prototypeTainted.has("*")).toBe(true);
    expect(taint.unobservableWrites.length).toBeGreaterThan(0);
  });

  it("fails closed with a wildcard when the pass cap is hit", () => {
    const taint = collectGlobalTaint(programPathOf(reversedAliasChain(70)));

    expect(taint.prototypeTainted.has("*")).toBe(true);
    expect(taint.unobservableWrites.length).toBeGreaterThan(0);
  });
});

describe("global object alias risk for unbound script identifiers", () => {
  it("treats unbound script reads matching member writes as risky", () => {
    const script = programPathOf("globalThis.x = 1; x;");
    const writes = collectGlobalMemberWrites(script);

    expect(writes.has("x")).toBe(true);
    expect(
      isGlobalObjectAliasRisk(referencedIdentifierPathOf(script, "x"), writes)
    ).toBe(true);
  });

  it("treats wildcard member writes as risky for unbound script reads", () => {
    const script = programPathOf("globalThis[key] = 1; y;");
    const writes = collectGlobalMemberWrites(script);

    expect(writes.has("*")).toBe(true);
    expect(
      isGlobalObjectAliasRisk(referencedIdentifierPathOf(script, "y"), writes)
    ).toBe(true);
  });

  it("accepts module, local and non-matching unbound identifiers", () => {
    const moduleProgram = programPathOf("globalThis.x = 1; x;", "module");
    const moduleWrites = collectGlobalMemberWrites(moduleProgram);

    expect(
      isGlobalObjectAliasRisk(
        referencedIdentifierPathOf(moduleProgram, "x"),
        moduleWrites
      )
    ).toBe(false);

    const local = programPathOf(
      "globalThis.x = 1; function f(x) { return x; }"
    );
    const localWrites = collectGlobalMemberWrites(local);

    expect(
      isGlobalObjectAliasRisk(
        referencedIdentifierPathOf(local, "x"),
        localWrites
      )
    ).toBe(false);

    const unmatched = programPathOf("globalThis.x = 1; z;");
    const unmatchedWrites = collectGlobalMemberWrites(unmatched);

    expect(
      isGlobalObjectAliasRisk(
        referencedIdentifierPathOf(unmatched, "z"),
        unmatchedWrites
      )
    ).toBe(false);
  });
});

describe("immutable pure string method name set", () => {
  it("exposes a frozen read-only compatibility view", () => {
    expect(PURE_STRING_METHOD_NAME_SET.size).toBe(
      PURE_STRING_METHOD_NAMES.length
    );
    expect(Object.isFrozen(PURE_STRING_METHOD_NAME_SET)).toBe(true);
    expect(Reflect.get(PURE_STRING_METHOD_NAME_SET, "add")).toBeTypeOf(
      "function"
    );
    expect(Reflect.set(PURE_STRING_METHOD_NAME_SET, "size", 0)).toBe(false);
    expect(PURE_STRING_METHOD_NAME_SET.size).toBe(
      PURE_STRING_METHOD_NAMES.length
    );
    expect(() =>
      Set.prototype.add.call(PURE_STRING_METHOD_NAME_SET, "evil")
    ).toThrow(/incompatible receiver/);

    // SAFETY: verifying at runtime that mutating through a Set-like cast is a no-op.
    (PURE_STRING_METHOD_NAME_SET as Set<string>).add("evil");

    expect(PURE_STRING_METHOD_NAME_SET.has("evil")).toBe(false);
    expect(PURE_STRING_METHOD_NAME_SET.size).toBe(
      PURE_STRING_METHOD_NAMES.length
    );
    expect([...PURE_STRING_METHOD_NAME_SET]).toEqual([
      ...PURE_STRING_METHOD_NAMES,
    ]);
  });

  it("returns fresh snapshots and keeps internal predicates isolated", () => {
    const first = pureStringMethodNameSet();

    first.add("evil");

    expect(first.has("evil")).toBe(true);
    expect(isPureStringMethodName("evil")).toBe(false);
    expect(PURE_STRING_METHOD_NAME_SET.has("evil")).toBe(false);
    expect(pureStringMethodNameSet()).not.toBe(first);
    expect(isPureStringMethodName("slice")).toBe(true);
  });
});

describe("getter expansion budgets", () => {
  function productObject(propertyCount: number) {
    return Array.from(
      { length: propertyCount },
      (_, index) => `p${index}: flag ? ${index} : ${index + 1}`
    ).join(", ");
  }

  it("accepts small Cartesian getter expansions", () => {
    const code = `var flag = true; var h = { get g() { return { ${productObject(2)} }; } }; var k = "x"; h.g[k] = 1;`;

    expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(false);
  });

  it("fails closed to unknown on Cartesian overflow", () => {
    const props = productObject(9);
    const globalCode = `var flag = true; var h = { get g() { return { ${props} }; } }; var k = "x"; h.g[k] = 1;`;
    const prototypeCode = `var flag = true; var h = { get p() { return { ${props} }; } }; var k = "x"; h.p[k] = function () {};`;

    expect(collectGlobalMemberWrites(programPathOf(globalCode)).has("*")).toBe(
      true
    );
    expect(
      collectGlobalTaint(programPathOf(prototypeCode)).prototypeTainted.has("*")
    ).toBe(true);
  });

  it("fails closed to unknown on excessive getter depth", () => {
    const chain = `({})${".x".repeat(40)}`;
    const code = `var h = { get g() { return ${chain}; } }; var k = "x"; h.g[k] = 1;`;

    expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(true);
  });
});
