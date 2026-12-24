import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalMemberWrites } from "@cj/core/utils/globals-dynamic-code.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";
import { functionBindingOf } from "@cj/core/utils/scope.js";
import fc from "fast-check";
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

function functionDeclarationPaths(programPath: NodePath<t.Program>) {
  const paths: NodePath<t.FunctionDeclaration>[] = [];

  programPath.traverse({
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      paths.push(path);
    },
  });

  return paths;
}

describe("global object aliases", () => {
  it("recognises stable aliases of the global object as global receivers", () => {
    for (const code of [
      'const g = globalThis; const k = "x"; g[k] = 2;',
      'var g; g = globalThis; var k = "x"; g[k] = 2;',
      'var root = window; var g = root; var k = "x"; g[k] = 2;',
      'var g = (0, globalThis); var k = "x"; g[k] = 2;',
    ]) {
      expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
        true
      );
    }

    const nested = collectGlobalMemberWrites(
      programPathOf("var g = globalThis; g.P.m = 1;")
    );

    expect(nested.has("P")).toBe(true);
    expect(nested.has("m")).toBe(true);
  });

  it("detects dynamic code through aliased global eval and Function", () => {
    const alias = collectGlobalTaint(
      programPathOf('const g = globalThis; const e = g.eval; e("1");')
    );

    expect(alias.hasDynamicCode).toBe(true);

    const constructorAlias = collectGlobalTaint(
      programPathOf('const g = globalThis; new g.Function("return 1")();')
    );

    expect(constructorAlias.hasDynamicCode).toBe(true);
  });

  it("does not treat shadowed or non-global aliases as the global object", () => {
    for (const code of [
      'const g = {}; const k = "x"; g[k] = 2;',
      'const g = location; var k = "x"; g[k] = 2;',
      'function f(globalThis) { var k = "x"; globalThis[k] = 2; }',
      "const g = (globalThis, {}); var k = 'x'; g[k] = 2;",
    ]) {
      expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
        false
      );
    }

    const shadowed = collectGlobalTaint(
      programPathOf('function f(g) { const e = g.eval; e("1"); }')
    );

    expect(shadowed.hasDynamicCode).toBe(false);
  });

  it("tracks destructuring writes, object-property aliases and parameter aliases", () => {
    for (const code of [
      'var g; ({ x: g } = { x: globalThis }); var k = "a"; g[k] = 1;',
      'var g; ({ a: { b: g } } = { a: { b: window } }); var k = "a"; g[k] = 1;',
      'var g; ({ x: g = globalThis } = {}); var k = "a"; g[k] = 1;',
      'var g; [g] = [globalThis]; var k = "a"; g[k] = 1;',
      'const holder = { g: globalThis }; const k = "a"; holder.g[k] = 1;',
      'const holder = {}; holder.g = globalThis; const k = "a"; holder.g[k] = 1;',
      'const holder = []; holder[0] = window; const g = holder[0]; const k = "a"; g[k] = 1;',
      'const holder = { inner: { g: window } }; const g = holder.inner.g; const k = "a"; g[k] = 1;',
      'const holder = { g: globalThis }; const { g } = holder; const k = "a"; g[k] = 1;',
      'function f(g = globalThis) { var k = "a"; g[k] = 1; }',
      'function f({ x: g } = { x: globalThis }) { var k = "a"; g[k] = 1; }',
      'function f(g) { var k = "a"; g[k] = 1; } f(globalThis);',
      '(function (g) { var k = "a"; g[k] = 1; })(window);',
      'function f({ x: g }) { var k = "a"; g[k] = 1; } f({ x: globalThis });',
    ]) {
      expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
        true
      );
    }
  });

  it("detects dynamic code through destructured and parameter global aliases", () => {
    for (const code of [
      'var g; ({ x: g } = { x: globalThis }); const e = g.eval; e("1");',
      'function f(g = globalThis) { const e = g.eval; e("1"); }',
      'function f(g) { const e = g.eval; e("1"); } f(globalThis);',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.hasDynamicCode, code).toBe(true);
    }
  });

  it("does not promote non-global object properties, writes or parameters", () => {
    for (const code of [
      'const holder = { g: {} }; const k = "a"; holder.g[k] = 1;',
      'const holder = {}; holder.g = {}; const k = "a"; holder.g[k] = 1;',
      'const holder = {}; holder.g = globalThis; holder.other = {}; const k = "a"; holder.other[k] = 1;',
      'const holder = { g: globalThis, other: {} }; const k = "a"; holder.other[k] = 1;',
      'var g; ({ x: g } = { x: {} }); var k = "a"; g[k] = 1;',
      'function f(g = {}) { var k = "a"; g[k] = 1; }',
      'function f(g) { var k = "a"; g[k] = 1; } f({});',
    ]) {
      expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
        false
      );
    }

    const nonGlobalCall = collectGlobalTaint(
      programPathOf('function f(g) { const e = g.eval; e("1"); } f({});')
    );

    expect(nonGlobalCall.hasDynamicCode).toBe(false);
  });

  it("tracks object-property alias chains as generated", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        fc.boolean(),
        (depth, global) => {
          const declarations: string[] = [];
          let expression = global ? "globalThis" : "({})";

          for (let index = 0; index < depth; index += 1) {
            declarations.push(`var o${index} = { g: ${expression} };`);
            expression = `o${index}.g`;
          }

          const code = `${declarations.join("")} var k = "x"; ${expression}[k] = 2;`;

          expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
            global
          );
        }
      ),
      { numRuns: 50, seed: 0xa1_01 }
    );
  });

  it("resolves alias chains to a global or non-global target as generated", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.boolean(),
        (depth, targetIsGlobal) => {
          const names = Array.from(
            { length: depth },
            (_, index) => `g${index}`
          );
          const declarations = names.map(
            (name, index) =>
              `var ${name} = ${
                index === 0
                  ? targetIsGlobal
                    ? "globalThis"
                    : "({})"
                  : names[index - 1]
              };`
          );
          const code = `${declarations.join("")} var k = "x"; ${names.at(
            -1
          )}[k] = 2;`;

          expect(collectGlobalMemberWrites(programPathOf(code)).has("*")).toBe(
            targetIsGlobal
          );
        }
      ),
      { numRuns: 50, seed: 0xa1_00 }
    );
  });
});

describe("global-qualified and aliased intrinsic prototypes", () => {
  it("taints prototypes obtained through global object members", () => {
    for (const code of [
      'var p = window.String.prototype; var k = "x"; p[k] = function () {};',
      'const g = globalThis; var p = g.Array.prototype; var k = "x"; p[k] = function () {};',
      'var { prototype: p } = globalThis.String; var k = "x"; p[k] = function () {};',
      'var p = window.Object.getPrototypeOf({}); var k = "x"; p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*")).toBe(true);
      expect(taint.unobservableWrites.length).toBeGreaterThan(0);
    }
  });

  it("does not confuse a global-qualified constructor with its prototype", () => {
    const taint = collectGlobalTaint(
      programPathOf(
        'var C = window.String; var k = "x"; C[k] = function () {};'
      )
    );

    expect(taint.prototypeTainted.has("*")).toBe(false);
    expect(taint.prototypeTainted.has("x")).toBe(false);
  });

  it("does not taint a lexical constructor masked by a local binding", () => {
    const taint = collectGlobalTaint(
      programPathOf(
        'function f(window) { var p = window.String.prototype; var k = "x"; p[k] = function () {}; }'
      )
    );

    expect(taint.prototypeTainted.has("*")).toBe(false);
  });
});

describe("prototype aliases from defaults and value-producing expressions", () => {
  it("collects aliases introduced by destructuring defaults and logical assignments", () => {
    for (const code of [
      'var k = "x"; var [p = String.prototype] = []; p[k] = function () {};',
      'var k = "x"; var { a: p = String.prototype } = {}; p[k] = function () {};',
      'var k = "x"; var p; [p = String.prototype] = []; p[k] = function () {};',
      'var k = "x"; var p; p ||= String.prototype; p[k] = function () {};',
      'var k = "x"; var p; p ??= String.prototype; p[k] = function () {};',
      'var flag = true; var k = "x"; var p = flag ? String.prototype : null; p[k] = function () {};',
      'var flag = true; var k = "x"; var p = flag && String.prototype; p[k] = function () {};',
      'var { S = globalThis.String } = {}; var p = S.prototype; var k = "x"; p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*")).toBe(true);
      expect(taint.unobservableWrites.length).toBeGreaterThan(0);
    }
  });

  it("collects aliases from parameter defaults and factory chains", () => {
    for (const code of [
      'var k = "x"; function f(p = String.prototype) { p[k] = function () {}; }',
      'var k = "x"; const f = (p = String.prototype) => { p[k] = function () {}; };',
      'var k = "x"; function f({ prototype: p } = String) { p[k] = function () {}; }',
      'var k = "x"; function f({ x: p = String.prototype } = {}) { p[k] = function () {}; }',
      'var k = "x"; function get(p = String.prototype) { return p; } var p = get(); p[k] = function () {};',
      'var flag = true; var k = "x"; var get = flag ? () => String.prototype : () => null; var p = get(); p[k] = function () {};',
      'var flag = true; var k = "x"; var get; get = flag ? function () { return String.prototype; } : function () { return null; }; var p = get(); p[k] = function () {};',
      'var flag = true; var k = "x"; var p = (flag ? function () { return String.prototype; } : function () { return null; })(); p[k] = function () {};',
      'function make() { return function () { return String.prototype; }; } var k = "x"; var p = make()(); p[k] = function () {};',
      'var flag = true; function make() { if (flag) return function () { return String.prototype; }; return function () { return null; }; } var k = "x"; var p = make()(); p[k] = function () {};',
      'const holder = { get() { return String.prototype; } }; var k = "x"; var p = holder.get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*")).toBe(true);
      expect(taint.unobservableWrites.length).toBeGreaterThan(0);
    }
  });

  it("leaves non-prototype parameter defaults and factories untainted", () => {
    for (const code of [
      'var k = "x"; function f(p = {}) { p[k] = function () {}; }',
      'var flag = true; var k = "x"; var get = flag ? () => ({}) : () => null; var p = get(); p[k] = function () {};',
      'var k = "x"; function make() { return function () { return {}; }; } var p = make()(); p[k] = function () {};',
      'const holder = { get() { return {}; } }; var k = "x"; var p = holder.get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*")).toBe(false);
      expect(taint.prototypeTainted.has("x")).toBe(false);
    }
  });

  it("leaves non-prototype defaults and branches untainted", () => {
    for (const code of [
      'var k = "x"; var [p = {}] = []; p[k] = function () {};',
      'var k = "x"; var p; p = {}; p[k] = function () {};',
      'var flag = true; var k = "x"; var p = flag ? {} : null; p[k] = function () {};',
      'var flag = false; var k = "x"; var p = flag && {}; p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*")).toBe(false);
      expect(taint.prototypeTainted.has("x")).toBe(false);
    }
  });
});

describe(functionBindingOf, () => {
  it("returns the declaration binding even when the body shadows its name", () => {
    const program = programPathOf("function f() { var f = 1; return f; }");
    const functionPath = functionDeclarationPaths(program)[0];
    const outer = program.scope.getBinding("f");

    expect(functionPath).toBeTruthy();
    expect(outer?.kind).toBe("hoisted");
    expect(functionPath && functionBindingOf(functionPath)).toBe(outer);
  });

  it("handles nested function declarations and expression bindings", () => {
    const program = programPathOf(`
      function outer() {
        function target() { var target = 1; return target; }
        return target;
      }
      var expression = function named() { return named; };
    `);
    const [outerPath, targetPath] = functionDeclarationPaths(program);
    const outerBinding = program.scope.getBinding("outer");
    const targetBinding = outerPath?.scope.getBinding("target");

    expect(outerPath && functionBindingOf(outerPath)).toBe(outerBinding);
    expect(targetPath && functionBindingOf(targetPath)).toBe(targetBinding);

    const expressionPath = program.scope.getBinding("expression")?.path;

    expect(expressionPath?.node.type).toBe("VariableDeclarator");

    let functionExpressionPath: NodePath<t.FunctionExpression> | null = null;

    program.traverse({
      FunctionExpression(path: NodePath<t.FunctionExpression>) {
        if (
          path.parentPath?.isVariableDeclarator() &&
          t.isIdentifier(path.parentPath.node.id, { name: "expression" })
        ) {
          functionExpressionPath = path;
        }
      },
    });

    expect(
      functionExpressionPath && functionBindingOf(functionExpressionPath)
    ).toBe(program.scope.getBinding("expression"));
  });

  it("returns null for function expressions without a declaration binding", () => {
    const program = programPathOf("use(function () { return 1; });");
    let functionPath: NodePath<t.FunctionExpression> | null = null;

    program.traverse({
      FunctionExpression(path: NodePath<t.FunctionExpression>) {
        functionPath = path;
      },
    });

    expect(functionPath && functionBindingOf(functionPath)).toBeNull();
  });
});

describe("global alias soundness through mutation chains, getters and call sites", () => {
  it("propagates property writes through local alias chains", () => {
    for (const code of [
      'const h = {}; const a = h; a.g = globalThis; const k = "x"; h.g[k] = 1;',
      'const h = {}; h.g = globalThis; const a = h; const k = "x"; a.g[k] = 1;',
      'const h = {}; const a = h; const b = a; b.g = globalThis; const k = "x"; h.g[k] = 1;',
      'var flag = true; const h = {}; const a = flag ? h : {}; a.g = globalThis; const k = "x"; h.g[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);
    }
  });

  it("does not promote non-global property writes through alias chains", () => {
    for (const code of [
      'const h = {}; const a = h; a.g = {}; const k = "x"; h.g[k] = 1;',
      'const h = {}; const a = h; a.g = globalThis; const k = "x"; h.other[k] = 1;',
      'var flag = true; const h = {}; const a = flag ? h : {}; a.g = {}; const k = "x"; h.g[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
    }
  });

  it("tracks alias mutation chains at arbitrary depth as generated", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        (depth, targetIsGlobal) => {
          const aliases = Array.from(
            { length: depth },
            (_, index) => `a${index}`
          );
          const declarations = [
            "const h = {};",
            ...aliases.map(
              (name, index) =>
                `const ${name} = ${index === 0 ? "h" : aliases[index - 1]};`
            ),
            `${aliases.at(-1)}.g = ${targetIsGlobal ? "globalThis" : "({})"};`,
            'const k = "x";',
            "h.g[k] = 1;",
          ];

          expect(
            collectGlobalMemberWrites(
              programPathOf(declarations.join(" "))
            ).has("*")
          ).toBe(targetIsGlobal);
        }
      ),
      { numRuns: 40, seed: 0xa1_02 }
    );
  });

  it("resolves call sites through aliases, call/apply, new and array spreads", () => {
    for (const code of [
      'function f(g) { const k = "x"; g[k] = 1; } f.call(null, globalThis);',
      'function f(g) { const k = "x"; g[k] = 1; } f.apply(null, [globalThis]);',
      'function f(g) { const k = "x"; g[k] = 1; } const h = f; h(globalThis);',
      'function f(g) { const k = "x"; g[k] = 1; } const h = f; h.call(null, globalThis);',
      'function f(g) { const k = "x"; g[k] = 1; } f(...[globalThis]);',
      'function f(g) { const k = "x"; g[k] = 1; } f?.(globalThis);',
      'function f(g) { const k = "x"; g[k] = 1; } new f(globalThis);',
      'function f(g) { const k = "x"; g[k] = 1; } f.apply(null, [globalThis, 1]);',
      'function f(a, g) { const k = "x"; g[k] = 1; } f(0, globalThis);',
      'function f({ x: g }) { const k = "x"; g[k] = 1; } f.apply(null, [{ x: globalThis }]);',
      '(function (g) { const k = "x"; g[k] = 1; }).call(null, globalThis);',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);
    }

    const dynamic = collectGlobalTaint(
      programPathOf(
        'function f(g) { const e = g.eval; e("1"); } f.call(null, globalThis);'
      )
    );

    expect(dynamic.hasDynamicCode).toBe(true);
  });

  it("does not promote non-global call-site arguments", () => {
    for (const code of [
      'function f(g) { const k = "x"; g[k] = 1; } f.call(null, {});',
      'function f(g) { const k = "x"; g[k] = 1; } f.apply(null, [{}]);',
      'function f(g) { const k = "x"; g[k] = 1; } const h = f; h({});',
      'function f(g) { const k = "x"; g[k] = 1; } const h = f; h.call(null, {});',
      'function f(g) { const k = "x"; g[k] = 1; } f(...[{}]);',
      'function f(g) { const k = "x"; g[k] = 1; } new f({});',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
    }

    const nonGlobal = collectGlobalTaint(
      programPathOf(
        'function f(g) { const e = g.eval; e("1"); } const h = f; h({});'
      )
    );

    expect(nonGlobal.hasDynamicCode).toBe(false);
  });

  it("reads object getter return values while rejecting mismatched keys", () => {
    for (const code of [
      'const h = { get g() { return globalThis; } }; const k = "x"; h.g[k] = 1;',
      'var flag = true; const h = { get g() { if (flag) return window; return null; } }; const k = "x"; h.g[k] = 1;',
      'const key = "g"; const h = { get [key]() { return globalThis; } }; const k = "x"; h.g[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);
    }

    for (const code of [
      'const h = { get g() { return {}; } }; const k = "x"; h.g[k] = 1;',
      'const h = { get g() { return globalThis; } }; const k = "x"; h.other[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
    }
  });
});

describe("prototype alias holder writes and factory lookups", () => {
  it("taints prototypes reached through post-initialization holder writes", () => {
    for (const code of [
      'var h = {}; h.p = String.prototype; var k = "x"; h.p[k] = function () {};',
      'var h = {}; var a = h; a.p = String.prototype; var k = "x"; h.p[k] = function () {};',
      'var h = {}; h.p = String.prototype; var k = "x"; var q = h.p; q[k] = function () {};',
      'var h = {}; h.p ||= String.prototype; var k = "x"; h.p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("leaves non-prototype holder writes untainted", () => {
    for (const code of [
      'var h = {}; h.p = {}; var k = "x"; h.p[k] = function () {};',
      'var h = {}; var a = h; a.p = {}; var k = "x"; h.p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(false);
      expect(taint.prototypeTainted.size, code).toBe(0);
    }
  });

  it("resolves prototype factories through arrays, returned objects and post-init members", () => {
    for (const code of [
      'var fns = [function () { return String.prototype; }]; var k = "x"; var p = fns[0](); p[k] = function () {};',
      'var fns = [...[], function () { return String.prototype; }]; var k = "x"; var p = fns[0](); p[k] = function () {};',
      'function make() { return { get: function () { return String.prototype; } }; } var k = "x"; var p = make().get(); p[k] = function () {};',
      'function make() { return [function () { return String.prototype; }]; } var k = "x"; var p = make()[0](); p[k] = function () {};',
      'var h = {}; h.get = function () { return String.prototype; }; var k = "x"; var p = h.get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("leaves non-prototype factories untainted", () => {
    for (const code of [
      'var fns = [function () { return {}; }]; var k = "x"; var p = fns[0](); p[k] = function () {};',
      'function make() { return { get: function () { return {}; } }; } var k = "x"; var p = make().get(); p[k] = function () {};',
      'function make() { return [function () { return {}; }]; } var k = "x"; var p = make()[0](); p[k] = function () {};',
      'var h = {}; h.get = function () { return {}; }; var k = "x"; var p = h.get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(false);
      expect(taint.prototypeTainted.has("x"), code).toBe(false);
    }
  });
});
