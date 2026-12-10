import vm from "node:vm";

import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code: string) {
  return normalize(deobfuscate(code));
}

function run(code: string) {
  return vm.runInNewContext(code, {}, { timeout: 1000 });
}

function runOutcome(code: string) {
  try {
    return { ok: true, value: run(code) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    const failure = error as Error;

    return { ok: false, error: `${failure.name}:${failure.message}` };
  }
}

const PEELED = "KT0kPwUoNBUePTg=tqg5&WsW";

describe("right-hand-side folding", () => {
  it("collapses a self-referential assignment chain", () => {
    const code = `var a; a = (a = (a = "KT0kPwUoNBUePTg=tqg5&WsWjaBE4aNM").slice(0, a.length - 4)).slice(0, a.length - 4); a;`;
    const output = transform(code);

    expect(output).toBe(`var a = "${PEELED}"; "${PEELED}";`);
    expect(run(deobfuscate(code))).toBe(PEELED);
  });

  it("collapses a self-referential declarator initializer", () => {
    const code = `var a = (a = (a = "KT0kPwUoNBUePTg=tqg5&WsWjaBE4aNM").slice(0, a.length - 4)).slice(0, a.length - 4); a;`;

    expect(transform(code)).toBe(`var a = "${PEELED}"; "${PEELED}";`);
  });

  it("folds pure right-hand sides", () => {
    const output = transform(
      'var a = 1 + 2, b = "ab".toUpperCase(), c = b; [a, b, c];'
    );

    expect(output).toContain("var a = 3;");
    expect(output).toContain('var b = "AB";');
    expect(output).toContain('var c = "AB";');
  });

  it("keeps writes to other bindings and members", () => {
    const external = transform("var x = 0, y = 0; x = (y = 1, 2); [x, y];");
    const member = transform("var o = {}; o.x = (o.x = 1, 2); o.x;");

    expect(external).toContain("y = 1");
    expect(member).toContain("o.x = 1");
  });

  it("keeps reads that may throw (unbound global / TDZ)", () => {
    const unbound = "var b = (missingGlobal, 2); b;";
    const tdz = "var b = (a, 2); let a = 1; b;";

    expect(transform(unbound)).toContain("missingGlobal");
    expect(transform(tdz)).toContain("(a, 2)");
    expect(runOutcome(deobfuscate(unbound)).ok).toBe(false);
    expect(runOutcome(deobfuscate(tdz)).ok).toBe(false);
  });

  it("keeps compound assignments and updates inside a right-hand side", () => {
    const compound = "var a = 'x'; a = (a += 1, 2); a;";
    const update = "var a = 1; a = (a++, 2); a;";

    expect(transform(compound)).toContain("a += 1");
    expect(transform(update)).toContain("a++");
    expect(run(deobfuscate(compound))).toBe(2);
    expect(run(deobfuscate(update))).toBe(2);
  });

  it("keeps type errors from compound assignments", () => {
    const symbol = "var a = Symbol(); a = (a += 1, 2); a;";
    const bigint = "var a = 1n; a = (a += 1, 2); a;";

    expect(transform(symbol)).toContain("a += 1");
    expect(transform(bigint)).toContain("a += 1");
    expect(runOutcome(deobfuscate(symbol))).toEqual(runOutcome(symbol));
    expect(runOutcome(deobfuscate(bigint))).toEqual(runOutcome(bigint));
  });

  it("does not delete writes inside let/const initializers", () => {
    const code = "let a = (a = 1, 2); a;";

    expect(transform(code)).toContain("a = 1");
    expect(runOutcome(deobfuscate(code))).toEqual(runOutcome(code));
  });

  it("does not collapse a self-referential chain over a computed-key prototype override", () => {
    const code = `
      var key = "slice";
      String.prototype[key] = function () { return "X"; };
      var a;
      a = (a = "abcd").slice(0, 2);
      a;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("X");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("does not collapse a self-referential chain over a prototype alias override", () => {
    const code = `
      var p = String.prototype;
      p.slice = function () { return "A"; };
      var a;
      a = (a = "abcd").slice(0, 2);
      a;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("A");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("does not collapse a chain over an interprocedural computed-key prototype override", () => {
    const code = `
      var key = "slice";
      function f(p) { p[key] = function () { return "K"; }; }
      f(String.prototype);
      var a;
      a = (a = "abcd").slice(0, 2);
      a;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("K");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("does not collapse a chain over a prototype returned by a local factory", () => {
    const code = `
      var key = "slice";
      function get() { return String.prototype; }
      var p = get();
      p[key] = function () { return "F"; };
      var a;
      a = (a = "abcd").slice(0, 2);
      a;
    `;

    expect(transform(code)).toContain(".slice");
    expect(run(deobfuscate(code))).toBe("F");
    expect(run(deobfuscate(code))).toBe(run(code));
  });

  it("ignores unrelated prototype assignments when folding string methods", () => {
    const code =
      'function Foo() {} Foo.prototype = {}; var a; a = (a = (a = "abcd").slice(0, 3)).slice(0, 2); a;';

    expect(transform(code)).toContain('var a = "ab";');
    expect(run(deobfuscate(code))).toBe("ab");
  });
});
