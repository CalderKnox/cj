import { describe, expect, it, vi } from "vitest";

const fuzzResult = vi.hoisted(() => ({ current: null }));

vi.mock(import("../../src/restore/runtime-fuzz.js"), () => ({
  runFuzzing: vi.fn(async () => fuzzResult.current),
}));

const { fuzzRejection, trustedCounterexamples } =
  await import("../../src/restore/model/adjudication.js");
const { restoreProgram } = await import("../../src/index.js");

function counterexampleResult(input) {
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

describe("differential adjudication · trusted counterexamples", () => {
  it("accepts only complete, differing fuzz counterexamples", () => {
    expect(trustedCounterexamples(null)).toEqual([]);
    expect(trustedCounterexamples({ engine: "other" })).toEqual([]);
    expect(
      trustedCounterexamples({
        engine: "cj-runtime-fuzz",
        differential: {
          counterexamples: [
            { status: "different", firstDifference: { field: "value" } },
            { status: "different", firstDifference: null },
            { status: "incomplete" },
          ],
        },
      })
    ).toHaveLength(1);
  });

  it("builds a differential rejection from the first trusted example", () => {
    const rejection = fuzzRejection(counterexampleResult());

    expect(rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "differential",
      counterexamples: 1,
      input: { targetName: "f", args: [1] },
    });
    expect(fuzzRejection({ engine: "cj-runtime-fuzz" })).toBeNull();
  });
});

describe("differential adjudication · restore wiring", () => {
  it("reverts a candidate whose fuzz differential finds a trusted counterexample", async () => {
    fuzzResult.current = counterexampleResult();
    const code = "var a = 1 + 2 * 3; a;";

    const result = await restoreProgram(code, {
      replays: 1,
      fuzz: { cases: [{ targetName: "f", args: [1] }] },
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(code);
    expect(result.audit.rejection).toMatchObject({
      check: "differential",
      code: "behavior-mismatch",
    });
    expect(result.audit.guarantees).toEqual([]);
  });

  it("keeps verified status when the fuzz differential has no counterexample", async () => {
    fuzzResult.current = {
      engine: "cj-runtime-fuzz",
      status: "completed",
      differential: {
        planned: 1,
        executed: 1,
        skipped: 0,
        empty: 0,
        runs: 1,
        counterexamples: [],
        incomplete: 0,
        complete: true,
      },
    };
    const code = "var a = 1 + 2 * 3; a;";

    const result = await restoreProgram(code, {
      replays: 1,
      fuzz: { cases: [{ targetName: "f", args: [1] }] },
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.rejection).toBeNull();
  });
});
