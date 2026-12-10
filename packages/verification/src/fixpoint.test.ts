import {
  iterateToFixpoint,
  iterateToFixpointAsync,
} from "@cj/core/shared/fixpoint.js";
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
});
