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

describe("callable resolution through nested members and spreads", () => {
  const accepted = [
    'var fns = [[function () { return String.prototype; }]]; var k = "x"; var p = fns[0][0](); p[k] = function () {};',
    'function make() { return [[function () { return String.prototype; }]]; } var k = "x"; var p = make()[0][0](); p[k] = function () {};',
    'var o = { a: [function () { return String.prototype; }] }; var k = "x"; var p = o.a[0](); p[k] = function () {};',
    'var base = [function () { return String.prototype; }]; var fns = [...base]; var k = "x"; var p = fns[0](); p[k] = function () {};',
    'var base = { get: function () { return String.prototype; } }; var h = { ...base }; var k = "x"; var p = h.get(); p[k] = function () {};',
    'function make() { return { fns: [function () { return String.prototype; }] }; } var k = "x"; var p = make().fns[0](); p[k] = function () {};',
    'var o = { inner: { get: function () { return String.prototype; } } }; var k = "x"; var p = o.inner.get(); p[k] = function () {};',
  ];

  it("resolves prototyped factories through nested containers and spreads", () => {
    for (const code of accepted) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("does not promote ordinary nested containers or spreads", () => {
    for (const code of [
      'var fns = [[function () { return {}; }]]; var k = "x"; var p = fns[0][0](); p[k] = function () {};',
      'var base = [function () { return {}; }]; var fns = [...base]; var k = "x"; var p = fns[0](); p[k] = function () {};',
      'var base = { get: function () { return {}; } }; var h = { ...base }; var k = "x"; var p = h.get(); p[k] = function () {};',
      'var o = { inner: { get: function () { return {}; } } }; var k = "x"; var p = o.inner.get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(false);
      expect(taint.prototypeTainted.has("x"), code).toBe(false);
    }
  });
});

describe("getter-local scoping and prototype getters", () => {
  it("resolves getter locals in their own scope", () => {
    for (const code of [
      'const h = { get g() { const x = globalThis; return x; } }; const k = "x"; h.g[k] = 1;',
      'const h = { get g() { let x; x = window; return x; } }; const k = "x"; h.g[k] = 1;',
      'var p = String.prototype; var h = { get p() { const q = p; return q; } }; var k = "x"; h.p[k] = function () {};',
      'var h = { get p() { const x = String.prototype; return x; } }; var k = "x"; h.p[k] = function () {};',
    ]) {
      if (code.includes("globalThis") || code.includes("window")) {
        expect(
          collectGlobalMemberWrites(programPathOf(code)).has("*"),
          code
        ).toBe(true);
      } else {
        expect(
          collectGlobalTaint(programPathOf(code)).prototypeTainted.has("*"),
          code
        ).toBe(true);
      }
    }
  });

  it("keeps shadowed getter locals from resolving through outer scopes", () => {
    const globalShadow = collectGlobalMemberWrites(
      programPathOf(
        'const x = globalThis; const h = { get g() { const x = {}; return x; } }; const k = "x"; h.g[k] = 1;'
      )
    );

    expect(globalShadow.has("*")).toBe(false);

    const prototypeShadow = collectGlobalTaint(
      programPathOf(
        'var p = String.prototype; var h = { get x() { var p = {}; return p; } }; var k = "x"; h.x[k] = function () {};'
      )
    );

    expect(prototypeShadow.prototypeTainted.has("*")).toBe(false);
  });

  it("resolves prototype getters through holders and aliases", () => {
    for (const code of [
      'var h = { get p() { return String.prototype; } }; var k = "x"; h.p[k] = function () {};',
      'var base = { get p() { return String.prototype; } }; var h = base; var k = "x"; h.p[k] = function () {};',
      'var h = { get p() { return String.prototype; } }; var k = "x"; var q = h.p; q[k] = function () {};',
      'var h = { get p() { return String.prototype; } }; var { p } = h; var k = "x"; p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("does not taint non-prototype getters through holders", () => {
    for (const code of [
      'var h = { get p() { return {}; } }; var k = "x"; h.p[k] = function () {};',
      'var h = { get p() { return {}; } }; var k = "x"; var q = h.p; q[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(false);
      expect(taint.prototypeTainted.has("x"), code).toBe(false);
    }
  });
});

describe("unbound destructuring aliases", () => {
  it("tracks global aliases bound by implicit destructuring assignments", () => {
    for (const code of [
      '({ x: g } = { x: globalThis }); var k = "a"; g[k] = 1;',
      '[g] = [globalThis]; var k = "a"; g[k] = 1;',
      '({ x: g } = { x: window }); var k = "a"; g[k] = 1;',
      '({ x: g } = { x: globalThis }); const e = g.eval; e("1");',
    ]) {
      if (code.includes("eval")) {
        expect(
          collectGlobalTaint(programPathOf(code)).hasDynamicCode,
          code
        ).toBe(true);
      } else {
        expect(
          collectGlobalMemberWrites(programPathOf(code)).has("*"),
          code
        ).toBe(true);
      }
    }
  });

  it("tracks prototype aliases bound by implicit destructuring assignments", () => {
    for (const code of [
      '({ prototype: p } = String); var k = "x"; p[k] = function () {};',
      '({ p: h } = { p: String.prototype }); var k = "x"; h[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("does not promote implicit destructuring of ordinary values", () => {
    for (const code of [
      '({ x: g } = { x: {} }); var k = "a"; g[k] = 1;',
      '({ prototype: p } = {}); var k = "x"; p[k] = function () {};',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
      expect(
        collectGlobalTaint(programPathOf(code)).prototypeTainted.has("*"),
        code
      ).toBe(false);
    }
  });
});

describe("global mutation channels and property deletion", () => {
  it("records builtin mutations through Reflect and Object helpers", () => {
    const reflectSet = collectGlobalTaint(
      programPathOf('Reflect.set(globalThis, "atob", function () {});')
    );

    expect(reflectSet.tainted.has("atob")).toBe(true);

    const reflectDefine = collectGlobalTaint(
      programPathOf('Reflect.defineProperty(globalThis, "atob", { value: 1 });')
    );

    expect(reflectDefine.tainted.has("atob")).toBe(true);

    const reflectDelete = collectGlobalTaint(
      programPathOf('Reflect.deleteProperty(globalThis, "atob");')
    );

    expect(reflectDelete.tainted.has("atob")).toBe(true);

    const deleted = collectGlobalTaint(
      programPathOf("delete globalThis.atob;")
    );

    expect(deleted.tainted.has("atob")).toBe(true);

    const assign = collectGlobalTaint(
      programPathOf("Object.assign(globalThis, { RegExp: function () {} });")
    );

    expect(assign.tainted.has("RegExp")).toBe(true);

    const defineProperties = collectGlobalTaint(
      programPathOf(
        "Object.defineProperties(globalThis, { RegExp: { value: 1 } });"
      )
    );

    expect(defineProperties.tainted.has("RegExp")).toBe(true);

    const dynamic = collectGlobalTaint(
      programPathOf(
        'var k = "RegExp"; Reflect.set(globalThis, k, function () {});'
      )
    );

    expect(dynamic.tainted.has("*")).toBe(true);

    const dynamicSource = collectGlobalTaint(
      programPathOf("var src = {}; Object.assign(globalThis, src);")
    );

    expect(dynamicSource.tainted.has("*")).toBe(true);
  });

  it("records global member writes and prototype deletions through Reflect", () => {
    const writes = collectGlobalMemberWrites(
      programPathOf('Reflect.deleteProperty(globalThis, "atob");')
    );

    expect(writes.has("atob")).toBe(true);

    const dynamicWrites = collectGlobalMemberWrites(
      programPathOf('var k = "atob"; Reflect.deleteProperty(globalThis, k);')
    );

    expect(dynamicWrites.has("*")).toBe(true);

    const deletedPrototype = collectGlobalTaint(
      programPathOf('Reflect.deleteProperty(String.prototype, "slice");')
    );

    expect(deletedPrototype.prototypeTainted.has("slice")).toBe(true);
    expect(deletedPrototype.unobservableWrites.length).toBeGreaterThan(0);
  });
});

describe("pure string method taint through builtin write helpers", () => {
  it("taints whitelisted method names written via Object and Reflect helpers", () => {
    for (const [code, method] of [
      [
        'function write(holder) { Reflect.set(holder, "slice", function () {}); }',
        "slice",
      ],
      [
        'function write(holder) { Reflect.defineProperty(holder, "charAt", { value: 1 }); }',
        "charAt",
      ],
      [
        'function write(holder) { Reflect.deleteProperty(holder, "trim"); }',
        "trim",
      ],
      [
        'function write(holder) { Object.defineProperty(holder, "repeat", { value: 1 }); }',
        "repeat",
      ],
      [
        "function write(holder) { Object.defineProperties(holder, { startsWith: { value: 1 } }); }",
        "startsWith",
      ],
      [
        "function write(holder) { Object.assign(holder, { includes: function () {} }); }",
        "includes",
      ],
      [
        "function write(holder) { Object.setPrototypeOf(holder, { endsWith: function () {} }); }",
        "endsWith",
      ],
    ] as const) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has(method), code).toBe(true);
      expect(taint.tainted.has(method), code).toBe(true);
    }
  });

  it("does not taint prototypes for ordinary names, plain objects or shadowed receivers", () => {
    for (const code of [
      'var holder = {}; Object.defineProperty(holder, "custom", { value: 1, enumerable: true });',
      'var holder = {}; Reflect.set(holder, "custom", 1);',
      "var holder = {}; Object.assign(holder, { custom: 1 });",
      'var holder = {}; Object.defineProperty(holder, "slice", { value: 1 });',
      'var holder = {}; Reflect.set(holder, "slice", 1);',
      "var holder = {}; Object.assign(holder, { slice: 1 });",
      'function f(Object) { Object.defineProperty({}, "slice", { value: 1 }); }',
      'const O = {}; O.defineProperty({}, "slice", { value: 1 });',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("custom"), code).toBe(false);
      expect(taint.prototypeTainted.has("slice"), code).toBe(false);
      expect(taint.prototypeTainted.has("*"), code).toBe(false);
    }
  });
});

describe("destructuring source override semantics", () => {
  it("uses the last matching object literal property for member targets", () => {
    const leaked = collectGlobalMemberWrites(
      programPathOf(
        'var h = {}; ({ x: h.y } = { x: {}, x: globalThis }); var k = "a"; h.y[k] = 1;'
      )
    );

    expect(leaked.has("*")).toBe(true);
    expect(
      collectGlobalTaint(
        programPathOf(
          'var h = {}; ({ x: h.y } = { x: {}, x: globalThis }); var k = "a"; h.y[k] = 1;'
        )
      ).tainted.has("*")
    ).toBe(true);

    for (const code of [
      'var h = {}; ({ x: h.y } = { x: globalThis, x: {} }); var k = "a"; h.y[k] = 1;',
      'var h = {}; ({ x: h.y } = { ...{ x: globalThis }, x: {} }); var k = "a"; h.y[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(false);
      expect(
        collectGlobalTaint(programPathOf(code)).tainted.has("*"),
        code
      ).toBe(false);
    }
  });

  it("treats getter sources, later spreads and dynamic keys as unknown", () => {
    for (const code of [
      'var h = {}; ({ x: h.y } = { get x() { return globalThis; } }); var k = "a"; h.y[k] = 1;',
      'var h = {}; ({ x: h.y } = { x: globalThis, ...{} }); var k = "a"; h.y[k] = 1;',
      'var h = {}; ({ x: h.y } = { x: {}, [key]: globalThis }); var k = "a"; h.y[k] = 1;',
    ]) {
      expect(
        collectGlobalMemberWrites(programPathOf(code)).has("*"),
        code
      ).toBe(true);
    }
  });
});

describe("destructured callable resolution", () => {
  it("resolves callables bound through object and array destructuring", () => {
    for (const code of [
      'var k = "x"; var { get } = { get: function () { return String.prototype; } }; var p = get(); p[k] = function () {};',
      'var k = "x"; var { get } = { get() { return String.prototype; } }; var p = get(); p[k] = function () {};',
      'var k = "x"; var [get] = [function () { return String.prototype; }]; var p = get(); p[k] = function () {};',
      'var k = "x"; var o = { get: function () { return String.prototype; } }; var { get } = o; var p = get(); p[k] = function () {};',
      'var k = "x"; function make() { return { get: function () { return String.prototype; } }; } var { get } = make(); var p = get(); p[k] = function () {};',
      'var k = "x"; var get; ({ get } = { get: function () { return String.prototype; } }); var p = get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(true);
      expect(taint.unobservableWrites.length, code).toBeGreaterThan(0);
    }
  });

  it("leaves ordinary destructured callables untainted", () => {
    for (const code of [
      'var k = "x"; var { get } = { get: function () { return {}; } }; var p = get(); p[k] = function () {};',
      'var k = "x"; var { get } = { get() { return {}; } }; var p = get(); p[k] = function () {};',
      'var k = "x"; var [get] = [function () { return {}; }]; var p = get(); p[k] = function () {};',
      'var k = "x"; var o = { get: function () { return {}; } }; var { get } = o; var p = get(); p[k] = function () {};',
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(taint.prototypeTainted.has("*"), code).toBe(false);
      expect(taint.prototypeTainted.has("x"), code).toBe(false);
    }
  });
});
