import type { JsonObject } from "@cj/engine/hash.js";
import type {
  FuzzCounterexample,
  RuntimeFuzzResult,
} from "@cj/restore/model/adjudication.js";
import { describe, expect, it, vi } from "vitest";

type FuzzResult = Awaited<
  ReturnType<typeof import("@cj/restore/runtime-fuzz.js").runFuzzing>
>;

/** 测试夹具额外携带的差分统计（生产类型只声明 adjudication 读取的字段）。 */
interface FuzzFixture extends RuntimeFuzzResult {
  readonly status?: string;
  readonly differential?: {
    readonly planned?: number;
    readonly executed?: number;
    readonly skipped?: number;
    readonly empty?: number;
    readonly runs?: number;
    readonly incomplete?: number;
    readonly complete?: boolean;
    readonly counterexamples?: readonly FuzzCounterexample[];
  };
}

// SAFETY: the hoisted slot starts empty and is populated by each fixture
// before the mocked runner is invoked; `null` is the declared empty state.
const fuzzResult = vi.hoisted(() => ({
  current: null as FuzzFixture | null,
}));

vi.mock(import("@cj/restore/runtime-fuzz.js"), () => ({
  runFuzzing: vi.fn<typeof import("@cj/restore/runtime-fuzz.js").runFuzzing>(
    async () => {
      if (fuzzResult.current === null) {
        throw new Error("fuzz result not configured");
      }

      // SAFETY: the adjudication layer only reads `engine` and
      // `differential.counterexamples`, which these fixtures supply; the fuzz
      // runner itself is never executed under the mock.
      return fuzzResult.current as FuzzResult;
    }
  ),
}));

const { fuzzRejection, trustedCounterexamples } =
  await import("@cj/restore/model/adjudication.js");
const { restoreProgram } = await import("cj");

function counterexampleResult(input: JsonObject | null = null) {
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
