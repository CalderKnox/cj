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
});
