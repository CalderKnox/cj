import { parse, parseExpression } from "@babel/parser";
import type { NodePath, Scope } from "@babel/traverse";
import _traverse from "@babel/traverse";
import * as t from "@babel/types";
import { isWritePosition } from "@cj/core/shared/ast-predicates.js";
import {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
  isPrimitiveConstant,
} from "@cj/core/shared/constant-eval.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";
import {
  collectPatternNames,
  functionBindingOf,
  isGlobalBindingWritableByDynamicCode,
  isImmutableExpressionNameBinding,
  isNonWritableGlobalBinding,
  isSameBinding,
} from "@cj/core/utils/scope.js";
import { deobfuscate } from "cj";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { execute } from "./fixture-execution.js";

const traverse = _traverse;

function programPathOf(
  code: string,
  sourceType: "script" | "module" = "script",
  createParenthesizedExpressions = false
) {
  const ast = parse(code, { sourceType, createParenthesizedExpressions });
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

function bindingOf(programPath: NodePath<t.Program>, name: string) {
  const binding = programPath.scope.getBinding(name);

  if (!binding) {
    throw new Error(`missing binding ${name}`);
  }

  return binding;
}

function attempt<Result>(operation: () => Result) {
  let value: Result | undefined;

  try {
    value = operation();

    return { ok: true, value };
  } catch {
    return { ok: false, value };
  }
}

function runNative(source: string) {
  return attempt(() => new Function(`"use strict"; return (${source});`)());
}

const primitiveCases = [
  { source: "void 0", value: undefined },
  { source: "null", value: null },
  { source: "true", value: true },
  { source: "false", value: false },
  { source: "0", value: 0 },
  { source: "-0", value: -0 },
  { source: "1", value: 1 },
  { source: "-1", value: -1 },
  { source: "2.5", value: 2.5 },
  { source: "0 / 0", value: Number.NaN },
  { source: "1 / 0", value: Number.POSITIVE_INFINITY },
  { source: "-1 / 0", value: Number.NEGATIVE_INFINITY },
  { source: "0n", value: 0n },
  { source: "1n", value: 1n },
  { source: "-1n", value: -1n },
  { source: "16n", value: 16n },
  ...[
    "",
    " ",
    "0",
    "1",
    "-0",
    "2.0",
    "2",
    "0x10",
    "0b10",
    "0o10",
    "+2",
    "  -3  ",
    "abc",
    "NaN",
    "Infinity",
    "1e2",
    "foo",
  ].map((value) => ({ source: JSON.stringify(value), value })),
];

const compositeSources = [
  "[]",
  "[1, 2]",
  '["a", "b"]',
  "[1n]",
  "[[]]",
  "({})",
  "({a: 1})",
  "({toString: 5})",
  "({valueOf: 5})",
];

const binaryOperators = [
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "<<",
  ">>",
  ">>>",
  "&",
  "|",
  "^",
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
];

const unaryOperators = ["+", "-", "~", "!", "void", "typeof"];

describe("constant evaluation against JavaScript semantics", () => {
  it("concatenates strings with BigInt and compares StringToBigInt radix strings", () => {
    expect(applyBinaryOperator("+", "x", 1n)).toBe("x1");
    expect(applyBinaryOperator("+", 1n, "x")).toBe("1x");
    expect(applyBinaryOperator("<", 1n, "0x10")).toBe(true);
    expect(applyBinaryOperator("<=", 16n, "0x10")).toBe(true);
    expect(applyBinaryOperator(">", "0b10", 1n)).toBe(true);
    expect(applyBinaryOperator(">=", "0o10", 8n)).toBe(true);
    expect(applyBinaryOperator("<", 1n, "2.0")).toBe(false);
    expect(applyBinaryOperator("<", 1n, "-0x10")).toBe(false);
    expect(
      applyBinaryOperator("<", 9007199254740992n, "9007199254740993")
    ).toBe(true);
    expect(() => applyBinaryOperator("-", 1n, "2")).toThrow(TypeError);
    expect(() => applyBinaryOperator(">>>", 1n, 1n)).toThrow(TypeError);
  });

  it("keeps unary and binary primitive operators aligned with JS", () => {
    expect(applyUnaryOperator("+", "0x10")).toBe(16);
    expect(applyUnaryOperator("+", "  ")).toBe(0);
    expect(applyUnaryOperator("-", true)).toBe(-1);
    expect(applyUnaryOperator("~", 1n)).toBe(-2n);
    expect(applyUnaryOperator("typeof", null)).toBe("object");
    expect(applyUnaryOperator("void", "ignored")).toBeUndefined();
    expect(() => applyUnaryOperator("+", 1n)).toThrow(TypeError);
    expect(() => applyUnaryOperator("delete", null)).toThrow(/unsupported/);
    expect(Object.is(applyBinaryOperator("-", -0, 0), -0)).toBe(true);
    expect(Object.is(applyBinaryOperator("+", -0, 0), 0)).toBe(true);
    expect(Object.is(applyBinaryOperator("*", -1, 0), -0)).toBe(true);
    expect(Number.isNaN(applyBinaryOperator("/", 0, 0))).toBe(true);
  });

  it("matches native JS for generated unary and binary literal expressions", () => {
    const atoms = [
      ...primitiveCases.map(({ source }) => source),
      ...compositeSources,
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...atoms),
        fc.constantFrom(...primitiveCases),
        fc.constantFrom(...binaryOperators),
        (leftSource, right, operator) => {
          const source = `(${leftSource}) ${operator} (${right.source})`;
          const got = evaluateConstant(parseExpression(source), {
            assumeCleanPrototypes: true,
          });
          const native = runNative(source);

          expect(got.ok).toBe(native.ok);

          if (got.ok && native.ok) {
            expect(Object.is(got.value, native.value)).toBe(true);
          }
        }
      ),
      { numRuns: 250, seed: 0xce_11_00 }
    );
  });

  it("matches native JS for direct primitive operators", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...primitiveCases),
        fc.constantFrom(...primitiveCases),
        fc.constantFrom(...binaryOperators),
        fc.constantFrom(...unaryOperators),
        (left, right, binaryOperator, unaryOperator) => {
          const binarySource = `(${left.source}) ${binaryOperator} (${right.source})`;
          const unarySource = `(${unaryOperator} (${left.source}))`;
          const binary = attempt(() =>
            applyBinaryOperator(binaryOperator, left.value, right.value)
          );
          const unary = attempt(() =>
            applyUnaryOperator(unaryOperator, left.value)
          );
          const nativeBinary = runNative(binarySource);
          const nativeUnary = runNative(unarySource);

          expect(binary.ok).toBe(nativeBinary.ok);
          expect(unary.ok).toBe(nativeUnary.ok);

          if (binary.ok && nativeBinary.ok) {
            expect(Object.is(binary.value, nativeBinary.value)).toBe(true);
          }

          if (unary.ok && nativeUnary.ok) {
            expect(Object.is(unary.value, nativeUnary.value)).toBe(true);
          }
        }
      ),
      { numRuns: 250, seed: 0xce_13_00 }
    );
  });

  it("matches native JS for generated unary literal expressions", () => {
    const atoms = [
      ...primitiveCases.map(({ source }) => source),
      ...compositeSources,
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...atoms),
        fc.constantFrom(...unaryOperators),
        (operandSource, operator) => {
          const source = `(${operator} (${operandSource}))`;
          const got = evaluateConstant(parseExpression(source), {
            assumeCleanPrototypes: true,
          });
          const native = runNative(source);

          expect(got.ok).toBe(native.ok);

          if (got.ok && native.ok) {
            expect(Object.is(got.value, native.value)).toBe(true);
          }
        }
      ),
      { numRuns: 150, seed: 0xce_12_00 }
    );
  });

  it("folds literal arrays, objects, templates and own members", () => {
    const cases: readonly (readonly [string, unknown])[] = [
      ['"false"[0]', "f"],
      ["[1, 2].length", 2],
      ["({k: 'v'}).k", "v"],
      ["({0: 'z'})[0]", "z"],
      ["[] + []", ""],
      ["+[]", 0],
      ["[1, [2, 3]] + ''", "1,2,3"],
      ["[null, void 0] + ''", ","],
      ["({}) + ''", "[object Object]"],
      ["`x${[]}`", "x"],
      ["`${1n}`", "1"],
      ["void ({toString: 5})", undefined],
      ["[1n] + ''", "1"],
      ["-0", -0],
      ["1 / 0", Number.POSITIVE_INFINITY],
    ];

    for (const [source, expected] of cases) {
      const result = evaluateConstant(parseExpression(source), {
        assumeCleanPrototypes: true,
      });

      expect(result.ok).toBe(true);

      if (result.ok) {
        expect(Object.is(result.value, expected)).toBe(true);
      }
    }
  });

  it("refuses prototype-dependent coercion unless prototypes are clean", () => {
    for (const source of [
      "[] + []",
      "+[]",
      "`${[]}`",
      '[] == ""',
      '({}) + ""',
      "({})[[]]",
      "[][[]]",
    ]) {
      expect(evaluateConstant(parseExpression(source)).ok).toBe(false);
      expect(
        evaluateConstant(parseExpression(source), {
          assumeCleanPrototypes: true,
        }).ok
      ).toBe(true);
    }

    expect(evaluateConstant(parseExpression("![]")).ok).toBe(true);
    expect(evaluateConstant(parseExpression("void []")).ok).toBe(true);
    expect(evaluateConstant(parseExpression("typeof []"))).toEqual({
      ok: true,
      value: "object",
    });
    expect(evaluateConstant(parseExpression("[] === []"))).toEqual({
      ok: true,
      value: false,
    });
    expect(evaluateConstant(parseExpression("[] == []"))).toEqual({
      ok: true,
      value: false,
    });
  });

  it("refuses literal coercion that would throw or read inherited properties", () => {
    for (const source of [
      '({toString: 5}) + ""',
      "+({toString: 5})",
      "`${({toString: 5})}`",
      '({toString: 5}) == ""',
      "({toString: 5}) < 1",
      "[1, 2][5]",
      "({}).toString",
      "({ __proto__: { x: 1 } }).x",
      "[1, , 3]",
      "1n + 1",
      "1n / 0n",
      "2n ** -1n",
    ]) {
      expect(
        evaluateConstant(parseExpression(source), {
          assumeCleanPrototypes: true,
        }).ok
      ).toBe(false);
    }

    expect(
      evaluateConstant(parseExpression('({valueOf: 5}) + ""'), {
        assumeCleanPrototypes: true,
      })
    ).toEqual({ ok: true, value: "[object Object]" });
    expect(evaluateConstant(parseExpression("({}).toString"), {}).ok).toBe(
      false
    );
  });

  it("validates primitive constants", () => {
    for (const value of [
      undefined,
      null,
      "x",
      1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1n,
      false,
    ]) {
      expect(isPrimitiveConstant(value)).toBe(true);
    }

    for (const value of [{}, [], Symbol("x"), () => 1]) {
      expect(isPrimitiveConstant(value)).toBe(false);
    }
  });

  it("evaluates missing AST nodes and sequence edge cases fail-closed", () => {
    expect(evaluateConstant(null).ok).toBe(false);
    expect(evaluateConstant(undefined).ok).toBe(false);
    expect(evaluateConstant(parseExpression("x")).ok).toBe(false);
  });
});

function pathsByName(programPath: NodePath<t.Program>) {
  const identifiers = new Map<string, NodePath<t.Identifier>[]>();
  const members = new Map<string, NodePath<t.MemberExpression>[]>();

  programPath.traverse({
    Identifier(path: NodePath<t.Identifier>) {
      const list = identifiers.get(path.node.name) ?? [];
      list.push(path);
      identifiers.set(path.node.name, list);
    },
    MemberExpression(path: NodePath<t.MemberExpression>) {
      const property = path.node.property;
      const name =
        !path.node.computed && t.isIdentifier(property) ? property.name : null;

      if (name) {
        const list = members.get(name) ?? [];
        list.push(path);
        members.set(name, list);
      }
    },
  });

  return { identifiers, members };
}

function firstPath<Path extends NodePath>(
  map: ReadonlyMap<string, Path[]>,
  name: string
) {
  const path = map.get(name)?.[0];

  if (!path) {
    throw new Error(`missing path ${name}`);
  }

  return path;
}

describe("write position predicate", () => {
  it("recognises direct and destructuring write targets while rejecting reads", () => {
    const program = programPathOf(`
      target = 1;
      ({ a: destructured, b: [slot = fallback, holder.member] } = source);
      [arrayItem, ...rest] = list;
      for (holder.inKey in iterable) {}
      for (items.item of iterable) {}
      holder.updated++;
      delete holder.deleted;
      read = holder.read;
    `);
    const { identifiers, members } = pathsByName(program);

    expect(isWritePosition(firstPath(identifiers, "target"))).toBe(true);
    expect(isWritePosition(firstPath(identifiers, "destructured"))).toBe(true);
    expect(isWritePosition(firstPath(identifiers, "slot"))).toBe(true);
    expect(isWritePosition(firstPath(identifiers, "fallback"))).toBe(false);
    expect(isWritePosition(firstPath(identifiers, "arrayItem"))).toBe(true);
    expect(isWritePosition(firstPath(identifiers, "rest"))).toBe(true);
    expect(isWritePosition(firstPath(identifiers, "a"))).toBe(false);

    const destructuredMember = firstPath(members, "member");

    expect(isWritePosition(destructuredMember)).toBe(true);
    expect(isWritePosition(destructuredMember.get("object"))).toBe(false);

    expect(isWritePosition(firstPath(members, "inKey"))).toBe(true);
    expect(isWritePosition(firstPath(members, "item"))).toBe(true);
    expect(isWritePosition(firstPath(members, "updated"))).toBe(true);
    expect(isWritePosition(firstPath(members, "deleted"))).toBe(true);
    expect(isWritePosition(firstPath(members, "read"))).toBe(false);
  });
});

describe("scope and declaration helpers", () => {
  it("treats script top-level hoisted declarations as dynamic-code writable but not module bindings", () => {
    const script = programPathOf(
      "function f() { return 1; } let x = 1; var y = 2; const z = 3;"
    );
    const taint = { hasDynamicCode: true };

    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "f"), taint)
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "x"), taint)
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "y"), taint)
    ).toBe(true);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "z"), taint)
    ).toBe(false);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(script, "f"), {
        hasDynamicCode: false,
      })
    ).toBe(false);

    const moduleProgram = programPathOf("function f() {} var y = 1;", "module");

    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(moduleProgram, "f"), taint)
    ).toBe(false);
    expect(
      isGlobalBindingWritableByDynamicCode(bindingOf(moduleProgram, "y"), taint)
    ).toBe(false);

    const inner = programPathOf("function g() { var local = 1; }");
    const scopes: Scope[] = [];

    inner.traverse({
      FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
        scopes.push(path.scope);
      },
    });

    const localBinding = scopes[0]?.getBinding("local");

    expect(localBinding).toBeTruthy();

    if (localBinding) {
      expect(isGlobalBindingWritableByDynamicCode(localBinding, taint)).toBe(
        false
      );
    }
  });

  it("detects read-only global and immutable expression-name bindings", () => {
    const program = programPathOf(
      'var undefined = "x"; var holder = function named() { return named; };'
    );

    expect(isNonWritableGlobalBinding(bindingOf(program, "undefined"))).toBe(
      true
    );
    expect(isNonWritableGlobalBinding(bindingOf(program, "holder"))).toBe(
      false
    );
    expect(isImmutableExpressionNameBinding(bindingOf(program, "holder"))).toBe(
      false
    );
    expect(
      isSameBinding(program.scope, "holder", bindingOf(program, "holder"))
    ).toBe(true);
    expect(isSameBinding(program.scope, "holder", null)).toBe(false);

    const functionBindings: ReturnType<typeof program.scope.getBinding>[] = [];
    const functionPaths: NodePath<t.FunctionExpression>[] = [];

    program.traverse({
      FunctionExpression(path: NodePath<t.FunctionExpression>) {
        functionPaths.push(path);
        functionBindings.push(path.scope.getBinding("named"));
      },
    });

    expect(functionBindings[0]).toBeTruthy();

    if (functionBindings[0]) {
      expect(isImmutableExpressionNameBinding(functionBindings[0])).toBe(true);
    }

    const functionPath = functionPaths[0];

    expect(functionPath).toBeTruthy();

    if (functionPath) {
      expect(functionBindingOf(functionPath)).toBe(
        bindingOf(program, "holder")
      );
    }

    const innerProgram = programPathOf("function g() { var NaN = 2; }");
    const innerScopes: Scope[] = [];

    innerProgram.traverse({
      FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
        innerScopes.push(path.scope);
      },
    });
    const innerNaN = innerScopes[0]?.getBinding("NaN");

    expect(innerNaN).toBeTruthy();

    if (innerNaN) {
      expect(isNonWritableGlobalBinding(innerNaN)).toBe(false);
    }
  });

  it("collects all names in nested, defaulted and rest patterns", () => {
    const program = programPathOf("var {a, b: [c = 1, ...d]} = source;");
    const patterns: t.Node[] = [];

    program.traverse({
      VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
        patterns.push(path.node.id);
      },
    });

    const pattern = patterns[0];

    if (!pattern) {
      throw new Error("missing pattern");
    }

    const names = collectPatternNames(pattern);

    expect([...names].sort()).toEqual(["a", "c", "d"]);

    const existing = new Set<string>(["kept"]);

    expect(collectPatternNames(pattern, existing)).toBe(existing);
    expect(existing.has("kept")).toBe(true);
    expect(existing.has("a")).toBe(true);
  });
});

describe("global taint helpers", () => {
  it("tracks prototype taint through destructuring and optional member access", () => {
    const destructured = collectGlobalTaint(
      programPathOf("[String.prototype.slice] = [function () {}];")
    );

    expect(destructured.prototypeTainted.has("slice")).toBe(true);
    expect(destructured.unobservableWrites.length).toBeGreaterThan(0);

    const optionalPrototype = collectGlobalTaint(
      programPathOf(
        'var key = "charCodeAt"; var h = { p: String.prototype }; function f(p) { p[key] = function () {}; } f(h?.p);'
      )
    );

    expect(optionalPrototype.prototypeTainted.has("*")).toBe(true);

    const sequencePrototype = collectGlobalTaint(
      programPathOf(
        'var key = "charCodeAt"; var h = { p: String.prototype }; function f(p) { p[key] = function () {}; } f((0, h).p);'
      )
    );

    expect(sequencePrototype.prototypeTainted.has("*")).toBe(true);

    const optionalFactory = collectGlobalTaint(
      programPathOf(
        'var flag = true; var key = "x"; function get() { if (flag) return String.prototype; return null; } var p = get(); p[key] = function () {};'
      )
    );

    expect(optionalFactory.prototypeTainted.has("*")).toBe(true);
  });

  it("detects optional global eval aliases and optional Reflect prototype writes", () => {
    const alias = collectGlobalTaint(
      programPathOf('const e = globalThis?.eval; e("1");')
    );

    expect(alias.hasDynamicCode).toBe(true);

    const sequenceAlias = collectGlobalTaint(
      programPathOf('const e = (0, globalThis).eval; e("1");')
    );

    expect(sequenceAlias.hasDynamicCode).toBe(true);

    const reflect = collectGlobalTaint(
      programPathOf(
        'Reflect?.defineProperty(String.prototype, "x", { value: 1 });'
      )
    );

    expect(reflect.prototypeTainted.has("x")).toBe(true);

    const write = collectGlobalMemberWrites(
      programPathOf(
        'Object?.defineProperty(globalThis, "w", { enumerable: true });'
      )
    );

    expect(write.has("w")).toBe(true);
    expect(
      isPrototypeTainted({ prototypeTainted: reflect.prototypeTainted }, "x")
    ).toBe(true);
    expect(
      isPrototypeTainted({ prototypeTainted: new Set(["slice"]) }, "join")
    ).toBe(false);
    expect(isPrototypeTainted(null, "slice")).toBe(false);
  });

  it("collects global member writes nested in destructuring patterns", () => {
    const patternWrites = collectGlobalMemberWrites(
      programPathOf("({ x: globalThis.P.m } = obj);")
    );

    expect(patternWrites.has("P")).toBe(true);
    expect(patternWrites.has("m")).toBe(true);

    const arrayWrites = collectGlobalMemberWrites(
      programPathOf("[globalThis.q] = arr;")
    );

    expect(arrayWrites.has("q")).toBe(true);
  });

  it("recognizes sequence and parenthesized global receivers", () => {
    const computed = collectGlobalMemberWrites(
      programPathOf('var k = "a"; (0, window)[k] = "new";')
    );

    expect(computed.has("*")).toBe(true);

    const named = collectGlobalMemberWrites(
      programPathOf("(0, window).a.b = 1;")
    );

    expect(named.has("a")).toBe(true);
    expect(named.has("b")).toBe(true);

    const nestedComputed = collectGlobalMemberWrites(
      programPathOf('var k = "m"; globalThis.a[k] = 1;')
    );

    expect(nestedComputed.has("*")).toBe(true);
    expect(nestedComputed.has("a")).toBe(true);

    const optionalDelete = collectGlobalMemberWrites(
      programPathOf('var k = "a"; delete (0, window)?.[k];')
    );

    expect(optionalDelete.has("*")).toBe(true);

    const optionalCall = collectGlobalMemberWrites(
      programPathOf('(0, window)?.assign?.(globalThis, { a: "new" });')
    );

    expect(optionalCall.has("a")).toBe(true);

    const parenthesized = collectGlobalMemberWrites(
      programPathOf('var k = "a"; ((0, window))[k] = "new";', "script", true)
    );

    expect(parenthesized.has("*")).toBe(true);

    const nestedParenthesized = collectGlobalMemberWrites(
      programPathOf("((0, window).a).b = 1;", "script", true)
    );

    expect(nestedParenthesized.has("a")).toBe(true);
    expect(nestedParenthesized.has("b")).toBe(true);
  });

  it("does not fold bindings mutated through sequence-wrapped global receivers", () => {
    const cases = [
      'var a = "old"; var k = "a"; (0, globalThis)[k] = "new"; a;',
      'var a = "old"; var k = "a"; (0, globalThis)[`${k}`] = "new"; a;',
      'var a = "old"; var k = "a"; [(0, globalThis)[k]] = ["new"]; a;',
      'var a = "old"; (0, Object)?.assign?.(globalThis, { a: "new" }); a;',
    ];

    for (const code of cases) {
      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(execute(output)).toEqual({ ok: true, value: "new" });
    }
  });
});
