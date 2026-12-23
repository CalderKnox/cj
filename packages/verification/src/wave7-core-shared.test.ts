import type { InputOptions } from "@babel/core";
import {
  MAX_POSITIVE_INTEGER,
  ROUND_BUDGETS,
  fixpointStopReason,
  positiveInteger,
} from "@cj/core/shared/budgets.js";
import {
  MAX_FIXPOINT_ROUNDS,
  iterateToFixpoint,
  iterateToFixpointAsync,
} from "@cj/core/shared/fixpoint.js";
import { transformSync } from "@cj/core/utils/babel.js";
import {
  assertTestHookAllowed,
  isTestProcess,
} from "@cj/core/utils/test-hooks.js";
import { afterEach, describe, expect, it, vi } from "vitest";

interface ThrowingOptions {
  readonly maxRounds: number;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("round budget guards", () => {
  it("prioritizes cycle over an inconsistent converged marker", () => {
    expect(fixpointStopReason({ converged: true, cycle: true })).toBe("cycle");
    expect(fixpointStopReason({ converged: true, cycle: false })).toBe(
      "converged"
    );
    expect(fixpointStopReason({ converged: false, cycle: true })).toBe("cycle");
    expect(fixpointStopReason({ converged: false })).toBe("max-rounds");
  });

  it("rejects non-object stop reason results", () => {
    // SAFETY: deliberately exercises the runtime guard with malformed input.
    expect(() => fixpointStopReason(null as never)).toThrow(TypeError);
  });

  it("bounds positive integers by the documented maximum", () => {
    expect(MAX_POSITIVE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
    expect(positiveInteger(5, 7, 4)).toBe(7);
    expect(positiveInteger(4, 7, 4)).toBe(4);
    expect(positiveInteger(3, 7, 0)).toBe(7);
    expect(positiveInteger(3, 7, Number.NaN)).toBe(7);
    expect(positiveInteger(3, 7, Number.MAX_SAFE_INTEGER + 1)).toBe(7);
    expect(positiveInteger(Number.MAX_SAFE_INTEGER, 7)).toBe(
      MAX_POSITIVE_INTEGER
    );
    expect(positiveInteger(Number.NaN, 7)).toBe(7);
    expect(positiveInteger(-1, 7)).toBe(7);
    expect(positiveInteger(0, 7)).toBe(7);
    expect(positiveInteger(1.5, 7)).toBe(7);
    expect(positiveInteger(Number.MAX_SAFE_INTEGER + 1, 7)).toBe(7);
  });

  it("keeps the frozen round budget table positive", () => {
    expect(Object.isFrozen(ROUND_BUDGETS)).toBe(true);

    for (const budget of Object.values(ROUND_BUDGETS)) {
      expect(Number.isSafeInteger(budget)).toBe(true);
      expect(budget).toBeGreaterThan(0);
    }
  });
});

describe("fixpoint hardening", () => {
  it("rejects out-of-range and malformed maxRounds", () => {
    for (const maxRounds of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_FIXPOINT_ROUNDS + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(() =>
        iterateToFixpoint("x", (state) => state, { maxRounds })
      ).toThrow(/maxRounds must be a positive integer/);
    }
  });

  it("rejects malformed options and key projections", async () => {
    // SAFETY: deliberately exercises runtime option validation with malformed input.
    expect(() =>
      iterateToFixpoint("x", (state) => state, null as never)
    ).toThrow(/options must be an object/);
    // SAFETY: deliberately exercises runtime key validation with malformed input.
    expect(() =>
      iterateToFixpoint("x", (state) => state, { key: "bad" as never })
    ).toThrow(/key must be a function/);

    // SAFETY: deliberately exercises runtime options validation with an array.
    const arrayOptions = [] as never;

    expect(() =>
      iterateToFixpoint("x", (state) => state, arrayOptions)
    ).toThrow(/options must be an object/);
    await expect(
      iterateToFixpointAsync("x", (state) => state, {
        maxRounds: MAX_FIXPOINT_ROUNDS + 1,
      })
    ).rejects.toThrow(/maxRounds must be a positive integer/);
    // SAFETY: deliberately exercises runtime key validation with malformed input.
    await expect(
      iterateToFixpointAsync("x", (state) => state, { key: "bad" as never })
    ).rejects.toThrow(/key must be a function/);
  });

  it("detects cycles for negative, large non-safe, and infinities", () => {
    for (const first of [
      -1,
      -2,
      Number.MAX_SAFE_INTEGER + 2,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_VALUE,
    ]) {
      const second = first === -2 ? -3 : first + 1;

      if (!Number.isFinite(first) || Object.is(second, first)) {
        continue;
      }

      const result = iterateToFixpoint(first, (state) =>
        state === first ? second : first
      );

      expect(result.cycle).toBe(true);
      expect(result.value).toBe(second);
      expect(result.repeated).toBe(first);
      expect(result.rounds).toBe(2);
    }

    const negativeCycle = iterateToFixpoint<number>(-1, (state) =>
      state === -1 ? -2 : -1
    );

    expect(negativeCycle.cycle).toBe(true);
    expect(negativeCycle.repeated).toBe(-1);
  });

  it("keeps NaN and symbol keys deterministic", () => {
    const nanCycle = iterateToFixpoint<number>(
      0,
      (state) => (state === 0 ? 1 : 0),
      {
        key: (state) => (state === 0 ? Number.NaN : state),
        maxRounds: 5,
      }
    );

    expect(nanCycle.cycle).toBe(true);
    expect(nanCycle.rounds).toBe(2);
    expect(nanCycle.value).toBe(1);
    expect(nanCycle.repeated).toBe(0);

    const first = Symbol("first");
    const second = Symbol("second");
    const symbolCycle = iterateToFixpoint<string>(
      "x",
      (state) => (state === "x" ? "y" : "x"),
      { key: (state) => (state === "x" ? first : second), maxRounds: 5 }
    );

    expect(symbolCycle.cycle).toBe(true);
    expect(symbolCycle.rounds).toBe(2);
    expect(symbolCycle.value).toBe("y");

    const freshSymbols = iterateToFixpoint<string>(
      "x",
      (state) => (state === "x" ? "y" : "x"),
      { key: Symbol, maxRounds: 3 }
    );

    expect(freshSymbols.cycle).toBe(false);
    expect(freshSymbols.converged).toBe(false);
    expect(freshSymbols.rounds).toBe(3);
  });

  it("snapshots getters once and propagates getter failures", () => {
    let maxRoundsReads = 0;
    let keyReads = 0;
    const options = {
      get maxRounds() {
        maxRoundsReads += 1;

        return 2;
      },
      get key() {
        keyReads += 1;

        return (state: string) => state;
      },
    };
    const result = iterateToFixpoint("a", () => "b", options);

    expect(result.rounds).toBe(2);
    expect(result.converged).toBe(true);
    expect(maxRoundsReads).toBe(1);
    expect(keyReads).toBe(1);

    let stepCalls = 0;
    const throwingOptions: ThrowingOptions = Object.create(null);

    Object.defineProperty(throwingOptions, "maxRounds", {
      get() {
        throw new Error("getter boom");
      },
    });

    expect(() =>
      iterateToFixpoint(
        "a",
        (state) => {
          stepCalls += 1;

          return state;
        },
        throwingOptions
      )
    ).toThrow("getter boom");
    expect(stepCalls).toBe(0);
  });
});

describe("Babel wrapper option validation", () => {
  it("rejects invalid sourceType values", () => {
    const topLevel: InputOptions = {};

    Reflect.set(topLevel, "sourceType", "bogus");

    expect(() => transformSync("var a = 1;", topLevel)).toThrow(/sourceType/);

    const parserLevel: InputOptions = {};

    Reflect.set(parserLevel, "parserOpts", { sourceType: "bogus" });

    expect(() => transformSync("var a = 1;", parserLevel)).toThrow(
      /parserOpts\.sourceType/
    );
  });

  it("rejects contradictory sourceType and parserOpts.sourceType", () => {
    expect(() =>
      transformSync("var a = 1;", {
        sourceType: "script",
        parserOpts: { sourceType: "module" },
      })
    ).toThrow(/sourceType conflict/);

    const result = transformSync("var a = 1;", {
      sourceType: "script",
      parserOpts: { sourceType: "script" },
    });

    expect(result?.code).toContain("var a = 1;");
  });

  it("normalizes parserOpts.sourceType and validates parserOpts", () => {
    const result = transformSync("return 1;", {
      parserOpts: {
        sourceType: "script",
        allowReturnOutsideFunction: true,
      },
    });

    expect(result?.code).toContain("return 1;");

    const malformed: InputOptions = {};

    Reflect.set(malformed, "parserOpts", []);

    expect(() => transformSync("var a = 1;", malformed)).toThrow(
      /parserOpts must be an object/
    );

    const badParserOpts = {};
    const badPlugins: InputOptions = { parserOpts: badParserOpts };

    Reflect.set(badParserOpts, "plugins", "jsx");

    expect(() => transformSync("var a = 1;", badPlugins)).toThrow(
      /parserOpts\.plugins must be an array/
    );

    for (const plugin of [1, [true, {}], ["jsx"], ["jsx", null], [""]]) {
      const parserOpts = {};
      const candidate: InputOptions = { parserOpts };

      Reflect.set(parserOpts, "plugins", [plugin]);

      expect(() => transformSync("var a = 1;", candidate)).toThrow(
        /parserOpts\.plugins\[0\]/
      );
    }

    const valid = transformSync("var x = <div />;", {
      parserOpts: { plugins: ["jsx"] },
    });

    expect(valid?.code).toContain("<div");
  });

  it("rejects malformed transform plugin entries", () => {
    const nonArray: InputOptions = {};

    Reflect.set(nonArray, "plugins", "invalid");

    expect(() => transformSync("var a = 1;", nonArray)).toThrow(
      /plugins must be an array/
    );

    for (const plugin of [
      null,
      undefined,
      42,
      "",
      {},
      { visitor: null },
      { visitor: [] },
      { pre: 1 },
      [],
      [() => ({})],
      [() => ({}), null],
      [() => ({}), {}, 1],
    ]) {
      const options: InputOptions = {};

      Reflect.set(options, "plugins", [plugin]);

      expect(() => transformSync("var a = 1;", options)).toThrow(/plugin/);
    }
  });

  it("accepts valid plugin functions, objects, and tuples", () => {
    const options: InputOptions = {};

    Reflect.set(options, "plugins", [
      () => ({ visitor: {} }),
      { name: "noop", visitor: {} },
      [() => ({ visitor: {} }), { marker: true }],
    ]);

    const result = transformSync("var a = 1;", options);

    expect(result?.code).toContain("var a = 1;");
  });
});

describe("test hook gate hardening", () => {
  it("requires an explicit test-runner signal outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VITEST", "true");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "");

    expect(isTestProcess()).toBe(true);
    expect(() => assertTestHookAllowed("__forceEquivalence")).not.toThrow();

    vi.stubEnv("VITEST", "1");

    expect(isTestProcess()).toBe(true);

    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "1");

    expect(isTestProcess()).toBe(true);
    expect(() => assertTestHookAllowed("__forceContractFailure")).not.toThrow();
  });

  it("rejects ambient NODE_ENV=test without a runner signal", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "");

    expect(isTestProcess()).toBe(false);
    expect(() => assertTestHookAllowed("__forceEquivalence")).toThrow(
      /test-only hook/
    );

    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "true");

    expect(isTestProcess()).toBe(false);
    expect(() => assertTestHookAllowed("__forceEquivalence")).toThrow(
      /test-only hook/
    );
  });

  it("rejects every signal in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "true");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "1");

    expect(isTestProcess()).toBe(false);
    expect(() => assertTestHookAllowed("__forceEquivalence")).toThrow(
      /test-only hook/
    );

    vi.stubEnv("NODE_ENV", " Production ");
    vi.stubEnv("VITEST", "1");

    expect(isTestProcess()).toBe(false);
    expect(() => assertTestHookAllowed("__forceContractFailure")).toThrow(
      /test-only hook/
    );
  });
});
