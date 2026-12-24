import { rebuildBundle } from "@cj/restore/rebuild.js";
import { restoreProgram } from "@cj/restore/restore.js";
import { describe, expect, it } from "vitest";

import {
  observableRewriteArbitrary,
  PROPERTY_SEEDS,
  renderObservableRewriteCase,
} from "./generators.js";
import { propertyRequire, runProperty } from "./harness.js";
import { observationDiff, observeProgram } from "./observe.js";

describe("property: observable behavior equivalence", () => {
  it("preserves explicit invocation results before and after rewrite", async () => {
    await runProperty({
      name: "observable-equivalence",
      seed: PROPERTY_SEEDS.observableEquivalence,
      arbitrary: observableRewriteArbitrary,
      sampleTimeoutMs: 2_000,
      predicate(input) {
        const source = renderObservableRewriteCase(input);
        const candidate = rebuildBundle(source).code;
        const original = observeProgram(source, "run()");
        const rewritten = observeProgram(candidate, "run()");

        // The generator promises runnable programs; a comparison where both
        // sides throw the same error must not count as equivalence evidence.
        propertyRequire(
          original.status === "value",
          `generated program must evaluate to a value, got ${JSON.stringify(original)}\n--- input ---\n${source}`
        );

        const diff = observationDiff(
          `input ${JSON.stringify(input)}`,
          original,
          rewritten
        );

        propertyRequire(
          diff === null,
          `${diff}\n--- input ---\n${source}\n--- candidate ---\n${candidate}`
        );
      },
    });
  }, 60_000);

  it("preserves the minimal shorthand counterexample through default restoreProgram", async () => {
    const source =
      "function f() { const o = { x: 0, m: function () {} }; o.x = function () { return !!this.m.prototype; }; return o.x(); }";
    const result = await restoreProgram(source, { replays: 1 });
    const original = observeProgram(source, "f()");
    const rewritten = observeProgram(result.code, "f()");

    propertyRequire(
      original.status === "value" && original.value === "true",
      `minimal counterexample must return true on the original program: ${JSON.stringify(original)}`
    );

    const diff = observationDiff("default restoreProgram", original, rewritten);

    propertyRequire(
      diff === null,
      `${diff}\n--- input ---\n${source}\n--- candidate ---\n${result.code}`
    );
  }, 30_000);

  it("keeps host globals and host Function escapes out of observed programs", () => {
    expect(observeProgram("const leaked = typeof process;", "leaked")).toEqual({
      status: "value",
      value: '"undefined"',
    });
    expect(
      observeProgram(
        "const escaped = this.constructor.constructor('return typeof process')();",
        "escaped"
      )
    ).toEqual({ status: "value", value: '"undefined"' });
    expect(
      observeProgram(
        "function run() { return [1, 2].map((x) => x + 1).join('-'); }",
        "run()"
      )
    ).toEqual({ status: "value", value: '"2-3"' });
  });

  it("distinguishes negative zero, sparse arrays, cycles and hostile errors", () => {
    const negativeZero = observeProgram("1", "-0");
    const zero = observeProgram("1", "0");

    expect(negativeZero).toEqual({ status: "value", value: "-0" });
    expect(zero).toEqual({ status: "value", value: "0" });
    expect(observationDiff("zero-sign", negativeZero, zero)).not.toBeNull();
    expect(
      observationDiff("same-zero-sign", negativeZero, observeProgram("1", "-0"))
    ).toBeNull();

    const sparse = observeProgram("1", "Array(1)");
    const empty = observeProgram("1", "[]");

    expect(sparse).toEqual({ status: "value", value: "[<hole>]" });
    expect(observationDiff("sparse-array", sparse, empty)).not.toBeNull();

    const cyclic = observeProgram("const o = {}; o.self = o; o", "o");

    expect(cyclic).toEqual({
      status: "value",
      value: '{"self":[Circular]}',
    });

    const hostile = observeProgram(
      "throw { get name() { throw new Error('x'); } };",
      "1"
    );

    expect(hostile.status).toBe("throw");
    expect(hostile.errorName).toBe("Error");
  });

  it("compares guest Map fields", () => {
    const map = observeProgram("1", "Object.assign(new Map(), { x: 1 })");
    const same = observeProgram("1", "Object.assign(new Map(), { x: 1 })");
    const changed = observeProgram("1", "Object.assign(new Map(), { x: 2 })");

    expect(observationDiff("map", map, same)).toBeNull();
    expect(observationDiff("map", map, changed)).not.toBeNull();
  });

  it.each([
    "Object.defineProperty(new Map(), 'x', { enumerable: true, get() { return 1 } })",
    "Object.assign(new Map(), { [Symbol('x')]: 1 })",
  ])(
    "rejects unsupported Map observations separately from guest errors: %s",
    (expression) => {
      const first = observeProgram("1", expression);
      const second = observeProgram("1", expression);
      const guest = observeProgram(
        "throw new TypeError('Unsupported enumerable Map property')",
        "1"
      );

      expect(first.status).toBe("unserializable");
      expect(second.status).toBe("unserializable");
      expect(guest.status).toBe("throw");
      expect(observationDiff("map", first, second)).toContain(
        "unable to compare"
      );
      expect(observationDiff("map", first, guest)).toContain(
        "unable to compare"
      );
      expect(observationDiff("map", guest, second)).toContain(
        "unable to compare"
      );
    }
  );

  it("distinguishes guest maps, sets, dates, regexps, boxed values and errors", () => {
    const map = observeProgram("1", "new Map([['a', 1]])");
    const sameMap = observeProgram("1", "new Map([['a', 1]])");
    const otherMap = observeProgram("1", "new Map([['a', 2]])");

    expect(observationDiff("same-map", map, sameMap)).toBeNull();
    expect(observationDiff("map", map, otherMap)).not.toBeNull();
    expect(
      observationDiff(
        "set",
        observeProgram("1", "new Set([1])"),
        observeProgram("1", "new Set([2])")
      )
    ).not.toBeNull();
    expect(
      observationDiff(
        "date",
        observeProgram("1", "new Date(1)"),
        observeProgram("1", "new Date(2)")
      )
    ).not.toBeNull();
    expect(
      observationDiff(
        "regexp",
        observeProgram("1", "/a/g"),
        observeProgram("1", "/b/g")
      )
    ).not.toBeNull();
    expect(
      observationDiff(
        "boxed",
        observeProgram("1", "new Number(1)"),
        observeProgram("1", "new Number(2)")
      )
    ).not.toBeNull();
    expect(
      observationDiff(
        "error",
        observeProgram("1", "new Error('a')"),
        observeProgram("1", "new Error('b')")
      )
    ).not.toBeNull();
  });
});
