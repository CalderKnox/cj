import vm from "node:vm";

import { rebuildBundle } from "@cj/restore/rebuild.js";
import { deobfuscate } from "cj";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { expectSameBehavior } from "../rebuild/helpers.js";

const squeeze = (code: string) => code.replaceAll(/\s+/g, " ").trim();

describe("sequence splitting: hoist leading elements into statements", () => {
  it("splits a return argument", () => {
    const input = "function f() { return (g(), 1); }";

    expect(squeeze(deobfuscate(input))).toBe("function f() { g(); return 1; }");
  });

  it("splits an if test", () => {
    const input = "function f(a) { if ((g(a), a)) return 1; return 0; }";

    expect(squeeze(deobfuscate(input))).toBe(
      "function f(a) { g(a); if (a) return 1; return 0; }"
    );
  });

  it("splits a var initializer", () => {
    const input = "function f() { var x = (g(), 2); return x; }";

    expect(squeeze(deobfuscate(input))).toBe(
      "function f() { g(); var x = 2; return 2; }"
    );
  });

  it("splits a let initializer without changing behavior", () => {
    const input = "function f() { let x = (g(), 2); return x; }";
    const output = deobfuscate(input);

    expect(squeeze(output)).toBe("function f() { g(); let x = 2; return 2; }");

    expectSameBehavior(input, output, "let-initializer");
  });

  it("refuses anonymous function and class initializers to preserve inferred names", () => {
    const variants = [
      {
        name: "arrow",
        input:
          "function f() { let n = 0; const x = (++n, ((() => 1))); return [n, x.name]; }",
        expected: [1, ""],
      },
      {
        name: "function",
        input:
          "function f() { let n = 0; const x = (++n, ((function () {}))); return [n, x.name]; }",
        expected: [1, ""],
      },
      {
        name: "class",
        input:
          "function f() { let n = 0; const x = (++n, ((class { static label = this.name; }))); return [n, x.label]; }",
        expected: [1, ""],
      },
    ] as const;

    for (const variant of variants) {
      const outputs = [
        deobfuscate(variant.input),
        rebuildBundle(variant.input).code,
      ];

      for (const output of outputs) {
        const normalized = squeeze(output);

        // Structural refusal proves the name-preserving guard, not only the
        // runtime result (a faulty rewrite could otherwise hide behind a
        // different name-preserving transform).
        expect(normalized).toContain("++n,");
        expect(normalized).not.toContain("++n;");
        expect(vm.runInNewContext(`${output}\nf();`), variant.name).toEqual(
          variant.expected
        );
      }
    }
  });

  it("refuses TypeScript and Flow assertion wrappers around inferred names", () => {
    const variants = [
      {
        parserPlugins: ["typescript"],
        input:
          "function f() { let n = 0; const x = (++n, (() => 1) as any); return [n, x.name]; }",
      },
      {
        parserPlugins: ["flow"],
        input:
          "function f() { let n = 0; const x = (++n, ((): any => 1)); return [n, x.name]; }",
      },
    ] as const;

    for (const variant of variants) {
      const output = deobfuscate(variant.input, {
        parserPlugins: variant.parserPlugins,
      });

      expect(squeeze(output)).toContain("++n,");
      expect(squeeze(output)).not.toContain("++n;");

      const executable = output
        .replaceAll(" as any", "")
        .replaceAll("(): any =>", "() =>");

      expect(vm.runInNewContext(`${executable}\nf();`)).toEqual([1, ""]);
    }
  });

  it("splits const scalar initializers while preserving declaration order", () => {
    const input =
      "function f() { const x = (g(), 2), y = (h(), 3); return [x, y]; }";
    const output = deobfuscate(input);

    expectSameBehavior(input, output, "const-order");

    expect(squeeze(output)).toContain("g();");
    expect(squeeze(output)).toContain("h();");
  });

  it("protects nested inferred names while the fixpoint splits safe prefixes", () => {
    const input =
      "function f() { let n = 0; const x = (++n, (n++, () => 1)); return [n, x.name]; }";
    const onePass = deobfuscate(input, { maxRounds: 1 });
    const fixedPoint = deobfuscate(input);

    for (const output of [onePass, fixedPoint]) {
      const normalized = squeeze(output);

      expect(normalized).toContain("++n;");
      expect(normalized).toContain("n++,");
      expect(vm.runInNewContext(`${output}\nf();`)).toEqual([2, ""]);
    }

    expect(deobfuscate(fixedPoint)).toBe(fixedPoint);
  });

  it("continues nested scalar splitting at the fixpoint", () => {
    const input = "function f() { const x = (g(), (h(), 2)); return x; }";
    const onePass = deobfuscate(input, { maxRounds: 1 });
    const fixedPoint = deobfuscate(input);

    expect(squeeze(onePass)).toContain("g();");
    expect(squeeze(onePass)).toContain("h(), 2");
    expect(squeeze(fixedPoint)).toContain("g(); h();");
    expect(squeeze(fixedPoint)).toContain("const x = 2;");

    expectSameBehavior(input, fixedPoint, "nested-scalar-fixpoint");
  });

  it("splits a for-init sequence", () => {
    const input = "function f(a) { for ((g(a), a); false;) {} }";

    expect(squeeze(deobfuscate(input))).toBe(
      "function f(a) { g(a); for (a; false;) {} }"
    );
  });

  it("does not split a labeled for-init", () => {
    const input = "function f() { L: for ((g(), 0); false;) {} }";

    expectSameBehavior(input, deobfuscate(input), "labeled-for");
  });

  it("splits a throw argument", () => {
    const input =
      "function f() { throw (g(), 3); } var out; try { f(); } catch (e) { out = e; } out;";
    const output = deobfuscate(input);

    expect(squeeze(output)).toContain("g(); throw 3;");

    expectSameBehavior(input, output, "throw");
  });

  it("runs on the rebuild path and stays idempotent", () => {
    const input = "function f() { return (g(), 1); }";
    const first = rebuildBundle(input);

    expect(first.audit.status).toBe("verified");
    expect(squeeze(first.code)).toBe("function f() { g(); return 1; }");
    expect(squeeze(rebuildBundle(first.code).code)).toBe(squeeze(first.code));
  });

  it("keeps a directive-shaped leading string", () => {
    // Counterfactual mutant: splitting inserts `"use strict";` as the first
    // statement of f, making f strict and changing `this`.
    const input =
      'var r = (function () { function f() { return ("use strict", this); } return f() === globalThis; })(); r;';
    const output = deobfuscate(input);

    expect(squeeze(output)).toContain("use strict");

    expectSameBehavior(input, output, "directive-guard");
  });

  it("keeps Program-level sequences so the completion value is unchanged", () => {
    // Counterfactual mutant: hoisting `x = 2;` would change the script
    // completion value observed by vm.runInNewContext from 1 to 2.
    const input = "var x = 0; 1; if ((x = 2, false)) {}";
    const output = deobfuscate(input);

    expect(vm.runInNewContext(output)).toBe(vm.runInNewContext(input));
  });

  it("does not hoist out of a single-statement if body", () => {
    const input = "function f(a) { if (a) if ((g(), a)) return 1; }";

    expectSameBehavior(input, deobfuscate(input), "nested-if");
  });

  it("nested sequences converge deterministically", () => {
    const input = "function f() { return ((g(), h()), 4); }";
    const first = deobfuscate(input);

    expect(deobfuscate(input)).toBe(first);
    expect(deobfuscate(first)).toBe(first);

    expectSameBehavior(input, first, "nested-sequence");
  });

  it("preserves behavior for random sequence placements", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer(), (left, right) => {
        const input = `(function () {
          var log = [];
          function g(v) { log.push(v); return v; }
          function f() {
            var x = (g(${left}), g(${right}));
            if ((g(0), x === ${right})) return (g(1), x);
            return -1;
          }
          return [f(), log.join(",")];
        })()`;

        const output = deobfuscate(input);

        expectSameBehavior(input, output, `random:${left},${right}`);
      }),
      { numRuns: 20, seed: 0x5e_9 }
    );
  });
});
