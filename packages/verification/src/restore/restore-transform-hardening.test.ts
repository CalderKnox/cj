import vm from "node:vm";

import { rebuildBundle } from "@cj/restore/rebuild.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "../fixture-execution.js";

function runWithRhsAccessor(code: string) {
  const hits: string[] = [];
  const context = vm.createContext({});

  Object.defineProperty(context, "rhs", {
    get() {
      hits.push("get");
      return 1;
    },
    configurable: true,
  });

  try {
    const value = vm.runInContext(code, context, { timeout: 1000 });

    return { ok: true, value, hits };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.name : String(error),
      hits,
    };
  }
}

describe("restore transform hardening: let initializer TDZ", () => {
  it("refuses to fold an unbound global read into the initializer", () => {
    const input = `(function () {
      var observe = function () {
        try { return typeof a; } catch (error) { return error.name; }
      };
      Object.defineProperty(globalThis, "rhs", {
        get: observe,
        configurable: true,
      });
      let a;
      a = rhs;
      return a;
    })()`;

    const output = deobfuscate(input);

    expect(runWithRhsAccessor(output)).toEqual(runWithRhsAccessor(input));
    expect(normalize(output)).toContain("let a;");
  });

  it("refuses to fold a unary-wrapped unbound global read into the initializer", () => {
    for (const rhs of ["!rhs", "typeof rhs", "[typeof rhs]"]) {
      const input = `(function () {
        var observed = "none";
        var observe = function () {
          try { observed = typeof a; } catch (error) { observed = error.name; }
          return 1;
        };
        Object.defineProperty(globalThis, "rhs", {
          get: observe,
          configurable: true,
        });
        let a;
        a = ${rhs};
        return observed + "|" + String(a);
      })()`;

      const output = deobfuscate(input);

      expect(normalize(output)).toContain("let a;");
      expect(runWithRhsAccessor(output)).toEqual(runWithRhsAccessor(input));
    }
  });

  it("refuses to fold a dynamically resolved read inside with", () => {
    const input = `(function () {
      var result;
      var o = {};
      with (o) {
        var observe = function () {
          try { return typeof a; } catch (error) { return error.name; }
        };
        Object.defineProperty(o, "rhs", {
          get: observe,
          configurable: true,
        });
        let a;
        a = rhs;
        result = a;
      }
      return result;
    })()`;

    const output = deobfuscate(input);

    expect(execute(output)).toEqual(execute(input));
    expect(normalize(output)).toContain("let a;");
  });

  it("still folds an initializer that reads a function-local binding", () => {
    const input = "function f(value) { let a; a = value; return a; } f(1);";
    const output = deobfuscate(input);

    expect(normalize(output)).toContain("let a = value");
    expect(execute(output)).toEqual(execute(input));
  });
});

describe("restore transform hardening: observable global typeof", () => {
  it("keeps a dead binding whose typeof initializer reads a script-global var", () => {
    const input = `var rhs;
      (function () {
        var dead = typeof rhs;
        return 1;
      })()`;

    const result = rebuildBundle(input, { transforms: { es6Syntax: false } });

    expect(runWithRhsAccessor(result.code)).toEqual(runWithRhsAccessor(input));
    expect(result.audit.transforms.deadBindingRemoval).toBe(0);
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(
      "effectful-initializer"
    );
    expect(normalize(result.code)).toContain("var dead = typeof rhs");
  });

  it("still removes a dead binding whose typeof initializer reads a local var", () => {
    const input =
      "(function () { var local; var dead = typeof local; return local; })()";

    const result = rebuildBundle(input, { transforms: { es6Syntax: false } });

    expect(result.audit.transforms.deadBindingRemoval).toBe(1);
    expect(execute(result.code)).toEqual(execute(input));
  });

  it("keeps module-level var typeof reads removable", () => {
    const input =
      "var rhs; (function () { var dead = typeof rhs; return 1; })()";

    const result = rebuildBundle(input, {
      sourceType: "module",
      transforms: { es6Syntax: false },
    });

    expect(result.audit.transforms.deadBindingRemoval).toBe(1);
  });

  it("keeps a pure typeof statement over a script-global var", () => {
    const input = `var rhs;
      (function () {
        typeof rhs;
        return 1;
      })()`;

    const result = rebuildBundle(input, { transforms: { es6Syntax: false } });

    expect(runWithRhsAccessor(result.code)).toEqual(runWithRhsAccessor(input));
    expect(result.audit.transforms.pureStatementRemoval).toBe(0);
    expect(normalize(result.code)).toContain("typeof rhs;");
  });

  it("still removes a pure typeof statement over a local var", () => {
    const input = "(function () { var local; typeof local; return 1; })()";

    const result = rebuildBundle(input, { transforms: { es6Syntax: false } });

    expect(result.audit.transforms.pureStatementRemoval).toBe(1);
    expect(execute(result.code)).toEqual(execute(input));
  });
});

describe("restore transform hardening: literal table method calls", () => {
  it("does not fold object table reads after a prototype method call", () => {
    const input = `Object.prototype.join = function () {
        this.a = 2;
        return "x";
      };
      const pool = { a: 1 };
      pool.join();
      pool.a;`;

    const output = deobfuscate(input);

    expect(execute(output)).toEqual(execute(input));
    expect(normalize(output)).toContain("pool.a");
  });

  it("does not fold aliased object table reads after a prototype method call", () => {
    const input = `Object.prototype.join = function () {
        this.a = 2;
        return "x";
      };
      const base = { a: 1 };
      const pool = base;
      pool.join();
      pool.a;`;

    const output = deobfuscate(input);

    expect(execute(output)).toEqual(execute(input));
  });

  it("still folds read-only array method calls through an alias", () => {
    const input =
      'const T = ["a", "b"]; const U = T; console.log(U.join("-"));';
    const output = deobfuscate(input);

    expect(normalize(output)).toContain('"a-b"');
  });
});
