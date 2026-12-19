import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  asyncAttributionArbitrary,
  observableRewriteArbitrary,
  renderAsyncAttributionCase,
  renderObservableRewriteCase,
} from "./properties/generators.js";
import { observeProgram } from "./properties/observe.js";

describe("refined property generators", () => {
  it("guarantees distinct messages for the different-message attribution case", () => {
    const samples = fc.sample(asyncAttributionArbitrary, {
      seed: 0x5e_ed03,
      numRuns: 400,
    });
    const different = samples.filter(
      (input) => input.kind === "different-message-one-caught"
    );

    expect(different.length).toBeGreaterThan(0);

    for (const input of different) {
      const { source, expectation } = renderAsyncAttributionCase(input);
      const caughtMessage =
        input.catchWhich === "first" ? input.messageA : input.messageB;

      expect(input.messageA).not.toBe(input.messageB);
      expect(expectation.message).not.toBe(caughtMessage);
      expect(source).toContain(JSON.stringify(expectation.message));
    }
  });

  it("keeps every generated observable rewrite case evaluable to a value", () => {
    const samples = fc.sample(observableRewriteArbitrary, {
      seed: 0x5e_ed01,
      numRuns: 400,
    });

    expect(new Set(samples.map((input) => input.injection)).size).toBe(8);
    expect(new Set(samples.map((input) => input.callOrder)).size).toBe(3);

    for (const input of samples) {
      const observation = observeProgram(
        renderObservableRewriteCase(input),
        "run()"
      );

      expect(observation.status).toBe("value");
    }

    // Rejection evidence: a throwing program must not be mistaken for a value.
    expect(
      observeProgram("function run() { throw new Error('boom'); }", "run()")
        .status
    ).toBe("throw");
  });
});
