import { createSandbox } from "@cj/engine";
import { describe, it } from "vitest";

import {
  asyncAttributionArbitrary,
  PROPERTY_SEEDS,
  renderAsyncAttributionCase,
} from "./generators.js";
import type { AsyncAttributionCase } from "./generators.js";
import { propertyRequire, runProperty } from "./harness.js";

const LIMITS = { timeoutMs: 500 };

async function checkAsyncAttributionCase(input: AsyncAttributionCase) {
  const sandbox = await createSandbox({
    runtime: "quickjs",
    limits: LIMITS,
  });

  try {
    const { source, expectation } = renderAsyncAttributionCase(input);
    const result = sandbox.evaluate(source);
    const label = `${JSON.stringify(input)}\nsource: ${source}\nresult: ${JSON.stringify({ asyncError: result.asyncError, truncated: result.truncated, asyncOnlyTruncated: result.asyncOnlyTruncated })}`;

    propertyRequire(result.ok === true, `evaluation failed: ${label}`);

    if (expectation.mode === "clean") {
      propertyRequire(
        result.asyncError === null,
        `expected no residual async error: ${label}`
      );

      if (expectation.forbidTruncated === true) {
        propertyRequire(
          result.truncated === false,
          `expected no false truncation: ${label}`
        );
        propertyRequire(
          result.asyncOnlyTruncated !== true,
          `expected no async-only false truncation: ${label}`
        );
      }

      return;
    }

    propertyRequire(
      result.asyncError !== null && result.asyncError !== undefined,
      `expected unhandled rejection ${JSON.stringify(expectation.message)} to stay visible: ${label}`
    );
    propertyRequire(
      result.asyncError.message === expectation.message,
      `expected unhandled rejection message ${JSON.stringify(expectation.message)}: ${label}`
    );

    if (expectation.requireTruncated === true) {
      propertyRequire(
        result.truncated === true,
        `expected multiple/unhandled rejection to retain truncated=true: ${label}`
      );
    }
  } finally {
    await sandbox.dispose();
  }
}

describe("property: async attribution stability", () => {
  it("clears only the notification belonging to the handled promise", async () => {
    await runProperty({
      name: "async-attribution",
      seed: PROPERTY_SEEDS.asyncAttribution,
      arbitrary: asyncAttributionArbitrary,
      sampleTimeoutMs: 3_000,
      totalBudgetMs: 90_000,
      predicate: checkAsyncAttributionCase,
    });
  }, 120_000);
});
