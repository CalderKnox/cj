import {
  iterateToFixpoint,
  iterateToFixpointAsync,
} from "@cj/core/shared/fixpoint.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

describe(iterateToFixpoint, () => {
  it("stops when the produced state equals the input state", () => {
    const result = iterateToFixpoint("stable", (state) => state);

    expect(result).toEqual({
      value: "stable",
      rounds: 1,
      converged: true,
      cycle: false,
      repeated: null,
    });
  });

  it("counts rounds until the state stops changing", () => {
    const result = iterateToFixpoint<string>("0", (state) =>
      Number(state) < 3 ? String(Number(state) + 1) : state
    );

    expect(result.value).toBe("3");
    expect(result.rounds).toBe(4);
    expect(result.converged).toBe(true);
  });

  it("detects an oscillation instead of exhausting the budget", () => {
    const result = iterateToFixpoint<string>("a", (state) =>
      state === "a" ? "b" : "a"
    );

    expect(result.value).toBe("b");
    expect(result.repeated).toBe("a");
    expect(result.rounds).toBe(2);
    expect(result.converged).toBe(false);
    expect(result.cycle).toBe(true);
  });

  it("returns the last state when maxRounds is exhausted", () => {
    const result = iterateToFixpoint<string>("", (state) => `${state}x`, {
      maxRounds: 3,
    });

    expect(result).toEqual({
      value: "xxx",
      rounds: 3,
      converged: false,
      cycle: false,
      repeated: null,
    });
  });

  it("compares states through the key projection", () => {
    const result = iterateToFixpoint(
      { code: "same" },
      () => ({ code: "same" }),
      { key: (state) => state.code }
    );

    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(1);
  });

  it("rejects a non-positive or fractional maxRounds", () => {
    for (const maxRounds of [0, -1, 1.5]) {
      expect(() =>
        iterateToFixpoint("x", (state) => state, { maxRounds })
      ).toThrow(/positive integer/);
    }
  });

  it("rejects non-finite and unsafe-integer round budgets", () => {
    for (const maxRounds of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_VALUE,
    ]) {
      expect(() =>
        iterateToFixpoint("x", (state) => state, { maxRounds })
      ).toThrow(/positive integer/);
    }
  });

  it("distinguishes positive and negative zero keys using Object.is", () => {
    const cycle = iterateToFixpoint(0, (state) =>
      Object.is(state, 0) ? -0 : 0
    );

    expect(cycle.cycle).toBe(true);
    expect(cycle.converged).toBe(false);
    expect(cycle.rounds).toBe(2);
    expect(Object.is(cycle.value, -0)).toBe(true);
    expect(Object.is(cycle.repeated, 0)).toBe(true);

    const settle = iterateToFixpoint(0, (state) =>
      Object.is(state, 0) ? -0 : state
    );

    expect(settle.converged).toBe(true);
    expect(settle.cycle).toBe(false);
    expect(settle.rounds).toBe(2);
    expect(Object.is(settle.value, -0)).toBe(true);
  });

  it("applies the same signed-zero key equality to projected keys", () => {
    const cycle = iterateToFixpoint(
      { value: 0 },
      (state) => ({ value: Object.is(state.value, 0) ? -0 : 0 }),
      { key: (state) => state.value }
    );

    expect(cycle.cycle).toBe(true);
    expect(cycle.rounds).toBe(2);
    expect(Object.is(cycle.value.value, -0)).toBe(true);
    expect(Object.is(cycle.repeated?.value, 0)).toBe(true);
  });

  it("converges NaN states under Object.is equality", () => {
    const result = iterateToFixpoint(Number.NaN, (state) => state);

    expect(result.converged).toBe(true);
    expect(result.cycle).toBe(false);
    expect(result.rounds).toBe(1);
  });

  it("keeps stop reasons, round counts and step calls consistent", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("a", "b", "c", "d"), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.integer({ min: 1, max: 10 }),
        fc.boolean(),
        (sequence, maxRounds, projected) => {
          let calls = 0;
          const options = projected
            ? { maxRounds, key: (state: string) => state }
            : { maxRounds };
          const result = iterateToFixpoint<string>(
            "a",
            (state) => {
              const next = sequence[calls % sequence.length] ?? state;
              calls += 1;

              return next;
            },
            options
          );

          expect(result.rounds).toBeGreaterThanOrEqual(1);
          expect(result.rounds).toBeLessThanOrEqual(maxRounds);
          expect(calls).toBe(result.rounds);
          expect(result.cycle).toBe(result.repeated !== null);

          if (result.converged) {
            expect(result.cycle).toBe(false);
            expect(result.repeated).toBeNull();
          }

          if (!result.converged && !result.cycle) {
            expect(result.rounds).toBe(maxRounds);
          }
        }
      ),
      { numRuns: 100, seed: 0x5f_1a_00 }
    );
  });
});

describe(iterateToFixpointAsync, () => {
  it("awaits each round and stops on state equality", async () => {
    const seen: string[] = [];

    const result = await iterateToFixpointAsync<string>("0", async (state) => {
      seen.push(state);

      return Number(state) < 2 ? String(Number(state) + 1) : state;
    });

    expect(seen).toEqual(["0", "1", "2"]);
    expect(result.value).toBe("2");
    expect(result.rounds).toBe(3);
    expect(result.converged).toBe(true);
  });

  it("detects an asynchronous oscillation", async () => {
    const result = await iterateToFixpointAsync<string>("a", async (state) =>
      state === "a" ? "b" : "a"
    );

    expect(result.cycle).toBe(true);
    expect(result.value).toBe("b");
    expect(result.repeated).toBe("a");
  });

  it("distinguishes signed zero keys asynchronously", async () => {
    const result = await iterateToFixpointAsync<number>(0, async (state) =>
      Object.is(state, 0) ? -0 : 0
    );

    expect(result.cycle).toBe(true);
    expect(result.rounds).toBe(2);
    expect(Object.is(result.value, -0)).toBe(true);
    expect(Object.is(result.repeated, 0)).toBe(true);
  });
});
