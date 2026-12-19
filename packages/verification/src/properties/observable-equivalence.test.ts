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
});
