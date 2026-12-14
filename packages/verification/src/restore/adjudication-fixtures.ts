import type { JsonObject } from "@cj/engine/hash.js";

/** Complete differential run with one reproducible mismatch. */
export function counterexampleResult(input: JsonObject | null = null) {
  const replay = input ?? { targetName: "f", args: [1] };

  return {
    engine: "cj-runtime-fuzz",
    status: "counterexample",
    differential: {
      planned: 1,
      executed: 1,
      skipped: 0,
      empty: 0,
      runs: 1,
      counterexamples: [
        {
          status: "different",
          input: replay,
          firstDifference: {
            field: "value",
            original: "one",
            candidate: "two",
          },
        },
      ],
      incomplete: 0,
      complete: true,
    },
  };
}
