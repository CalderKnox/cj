import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { PROPERTY_SEEDS } from "./generators.js";
import {
  checkProperty,
  EXTENDED_SAMPLES,
  FAST_SAMPLES,
  observableDiff,
  PropertyFailureError,
  replayProperty,
  resolvePropertyOptions,
  runMinimalCounterexample,
  runProperty,
} from "./harness.js";
import type { PropertyFailureReport, PropertySpec } from "./harness.js";

function withEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => T
) {
  const saved = new Map<string, string | undefined>();

  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);

    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function expectPropertyFailure<T>(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PropertyFailureError);

    // SAFETY: the instanceof check above establishes the harness failure type; the report is serialized evidence.
    return (error as PropertyFailureError<T>).report;
  }

  throw new Error("expected property to fail, but it passed");
}

describe("property harness infrastructure", () => {
  it("preserves seed, shrink path, minimal input, options and diff in reports and artifacts", async () => {
    const artifactDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-property-report-")
    );

    try {
      const spec: PropertySpec<number> = {
        name: "harness-self-test",
        seed: PROPERTY_SEEDS.harnessSelfTest,
        arbitrary: fc.integer({ min: 0, max: 100 }),
        predicate(value) {
          if (value > 5) {
            throw new Error(`value ${String(value)} > 5`);
          }
        },
      };
      const report = await expectPropertyFailure<number>(
        runProperty(spec, { numRuns: 100, artifactDirectory })
      );

      expect(report.property).toBe("harness-self-test");
      expect(report.kind).toBe("counterexample");
      expect(report.seed).toBe(PROPERTY_SEEDS.harnessSelfTest);
      expect(report.shrinkPath).toBeTruthy();
      expect(report.hasCounterexample).toBe(true);
      expect(report.counterexample).toBe(6);
      expect(report.counterexampleText).toBe("6");
      expect(report.numSkips).toBe(0);
      expect(report.options.numRuns).toBe(100);
      expect(report.options.seed).toBe(PROPERTY_SEEDS.harnessSelfTest);
      expect(report.difference).toContain("value 6 > 5");
      expect(report.artifactPath).toBeTruthy();

      const artifactPath = report.artifactPath ?? "";
      const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));

      expect(artifact.seed).toBe(report.seed);
      expect(artifact.shrinkPath).toBe(report.shrinkPath);
      expect(artifact.hasCounterexample).toBe(true);
      expect(artifact.counterexample).toBe(6);
      expect(artifact.counterexampleText).toBe("6");
      expect(artifact.options).toEqual(report.options);
      expect(artifact.difference).toBe(report.difference);

      const replay = await replayProperty(spec, report, { artifactDirectory });

      expect(replay.failed).toBe(true);
      expect(replay.seed).toBe(report.seed);
      expect(replay.shrinkPath).toBe(report.shrinkPath);
      expect(replay.hasCounterexample).toBe(true);
      expect(replay.counterexample).toEqual(report.counterexample);
      expect(replay.difference).toBe(report.difference);

      const minimal = await runMinimalCounterexample(
        spec,
        report.counterexample ?? 0
      );

      expect(minimal.passed).toBe(false);
      expect(minimal.kind).toBe("counterexample");
      expect(minimal.difference).toBe(report.difference);

      await expect(
        replayProperty(spec, { seed: report.seed, shrinkPath: null })
      ).rejects.toThrow(/shrink path/u);
    } finally {
      fs.rmSync(artifactDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports sample budget exhaustion explicitly instead of skipping", async () => {
    const spec: PropertySpec<string> = {
      name: "budget-self-test",
      seed: PROPERTY_SEEDS.harnessSelfTest + 1,
      arbitrary: fc.constant("hang"),
      sampleTimeoutMs: 25,
      async predicate() {
        // oxlint-disable-next-line promise/avoid-new -- deliberately never settles to exercise the sample budget
        await new Promise<void>(() => {});
      },
    };
    const report = await expectPropertyFailure<string>(
      runProperty(spec, { numRuns: 1, totalBudgetMs: 2_000 })
    );

    expect(report.kind).toBe("budget-exhausted");
    expect(report.counterexample).toBe("hang");
    expect(report.difference).toMatch(/budget/u);
    expect(report.options.sampleTimeoutMs).toBe(25);
    expect(report.options.numRuns).toBe(1);
  }, 15_000);

  it("fails on a single skipped sample by default", async () => {
    let skipped = false;
    const spec: PropertySpec<number> = {
      name: "single-skip-self-test",
      seed: PROPERTY_SEEDS.harnessSelfTest + 2,
      arbitrary: fc.integer({ min: 0, max: 10 }),
      predicate() {
        if (!skipped) {
          skipped = true;
          fc.pre(false);
        }
      },
    };
    const report = await expectPropertyFailure<number>(
      runProperty(spec, { numRuns: 1 })
    );

    expect(report.kind).toBe("too-many-skips");
    expect(report.hasCounterexample).toBe(false);
    expect(report.counterexample).toBeNull();
    expect(report.numSkips).toBeGreaterThanOrEqual(1);
    expect(report.difference).toMatch(/skip/u);
  }, 15_000);

  it("reports explicitly allowed skips instead of hiding them", async () => {
    let skipped = false;
    const spec: PropertySpec<number> = {
      name: "allowed-skip-self-test",
      seed: PROPERTY_SEEDS.harnessSelfTest + 3,
      arbitrary: fc.integer({ min: 0, max: 10 }),
      predicate() {
        if (!skipped) {
          skipped = true;
          fc.pre(false);
        }
      },
    };
    const result = await checkProperty(spec, { numRuns: 1, maxSkipsPerRun: 1 });

    expect(result.passed).toBe(true);
    expect(result.numSkips).toBe(1);
    expect(result.hasCounterexample).toBe(false);
    expect(result.counterexample).toBeNull();
  }, 15_000);

  it("reports skip-budget exhaustion explicitly when skips are configured", async () => {
    const spec: PropertySpec<number> = {
      name: "skip-self-test",
      seed: PROPERTY_SEEDS.harnessSelfTest + 4,
      arbitrary: fc.integer({ min: 0, max: 10 }),
      predicate() {
        fc.pre(false);
      },
    };
    const report = await expectPropertyFailure<number>(
      runProperty(spec, { numRuns: 1, maxSkipsPerRun: 1 })
    );

    expect(report.kind).toBe("too-many-skips");
    expect(report.hasCounterexample).toBe(false);
    expect(report.counterexample).toBeNull();
    expect(report.numSkips).toBeGreaterThanOrEqual(1);
    expect(report.difference).toMatch(/skip/u);
  }, 15_000);

  it("preserves null and undefined minimal counterexamples", async () => {
    const artifactDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-property-nullish-")
    );

    try {
      const nullSpec: PropertySpec<null> = {
        name: "nullish-null",
        seed: PROPERTY_SEEDS.harnessSelfTest + 5,
        arbitrary: fc.constant(null),
        predicate(input) {
          throw new Error(`rejected ${String(input)}`);
        },
      };
      const nullReport = await expectPropertyFailure<null>(
        runProperty(nullSpec, { numRuns: 1, artifactDirectory })
      );

      expect(nullReport.kind).toBe("counterexample");
      expect(nullReport.hasCounterexample).toBe(true);
      expect(nullReport.counterexample).toBeNull();
      expect(nullReport.counterexampleText).toBe("null");
      expect(nullReport.difference).toContain("rejected null");

      const nullReplay = await replayProperty(nullSpec, nullReport);

      expect(nullReplay.failed).toBe(true);
      expect(nullReplay.hasCounterexample).toBe(true);
      expect(nullReplay.counterexample).toBeNull();

      const undefinedSpec: PropertySpec<undefined> = {
        name: "nullish-undefined",
        seed: PROPERTY_SEEDS.harnessSelfTest + 6,
        arbitrary: fc.constant(undefined),
        predicate(input) {
          throw new Error(`rejected ${String(input)}`);
        },
      };
      const undefinedReport = await expectPropertyFailure<undefined>(
        runProperty(undefinedSpec, { numRuns: 1, artifactDirectory })
      );

      expect(undefinedReport.kind).toBe("counterexample");
      expect(undefinedReport.hasCounterexample).toBe(true);
      expect(undefinedReport.counterexample).toBeUndefined();
      expect(undefinedReport.counterexampleText).toBe("undefined");
      expect(undefinedReport.difference).toContain("rejected undefined");

      const artifact = JSON.parse(
        fs.readFileSync(undefinedReport.artifactPath ?? "", "utf8")
      );

      expect(artifact.hasCounterexample).toBe(true);
      expect(artifact.counterexampleText).toBe("undefined");

      const undefinedReplay = await replayProperty(
        undefinedSpec,
        undefinedReport
      );

      expect(undefinedReplay.failed).toBe(true);
      expect(undefinedReplay.hasCounterexample).toBe(true);
      expect(undefinedReplay.counterexample).toBeUndefined();
    } finally {
      fs.rmSync(artifactDirectory, { recursive: true, force: true });
    }
  }, 15_000);

  it("reports total-budget interruption explicitly", async () => {
    const spec: PropertySpec<number> = {
      name: "total-budget-self-test",
      seed: PROPERTY_SEEDS.harnessSelfTest + 7,
      arbitrary: fc.integer({ min: 0, max: 10 }),
      sampleTimeoutMs: 1_000,
      async predicate() {
        // oxlint-disable-next-line promise/avoid-new -- deliberately slow sample to trigger the total budget
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        });
      },
    };
    const report = await expectPropertyFailure<number>(
      runProperty(spec, { numRuns: 10, totalBudgetMs: 5 })
    );

    expect(report.kind).toBe("interrupted");
    expect(report.hasCounterexample).toBe(false);
    expect(report.counterexample).toBeNull();
    expect(report.difference).toMatch(/interrupted|total budget/u);
  }, 15_000);

  it("reports AbortSignal cancellation explicitly", async () => {
    const preAborted = new AbortController();

    preAborted.abort();

    const preSpec: PropertySpec<number> = {
      name: "abort-before-start",
      seed: PROPERTY_SEEDS.harnessSelfTest + 8,
      arbitrary: fc.integer({ min: 0, max: 10 }),
      predicate() {
        throw new Error("must not run after abort");
      },
    };
    const preReport = await expectPropertyFailure<number>(
      runProperty(preSpec, { signal: preAborted.signal })
    );

    expect(preReport.kind).toBe("interrupted");
    expect(preReport.numRuns).toBe(0);
    expect(preReport.difference).toMatch(/aborted/u);

    const controller = new AbortController();
    const midSpec: PropertySpec<number> = {
      name: "abort-during-sample",
      seed: PROPERTY_SEEDS.harnessSelfTest + 9,
      arbitrary: fc.constant(1),
      sampleTimeoutMs: 1_000,
      async predicate() {
        controller.abort();
        // oxlint-disable-next-line promise/avoid-new -- keep the sample alive so cancellation wins the race
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
      },
    };
    const midReport = await expectPropertyFailure<number>(
      runProperty(midSpec, { numRuns: 1, signal: controller.signal })
    );

    expect(midReport.kind).toBe("interrupted");
    expect(midReport.difference).toMatch(/aborted/u);
  }, 15_000);

  it("rejects invalid budgets and seeds before running", async () => {
    const spec: PropertySpec<number> = {
      name: "invalid-config",
      seed: 1,
      arbitrary: fc.integer(),
      predicate() {},
    };

    await expect(runProperty(spec, { numRuns: 0 })).rejects.toThrow(/numRuns/u);
    await expect(runProperty({ ...spec, seed: -1 })).rejects.toThrow(/seed/u);
    await expect(runProperty(spec, { sampleTimeoutMs: 0 })).rejects.toThrow(
      /sampleTimeoutMs/u
    );
  });

  it("fixes fast runs at 100 samples and supports 1000-sample extended validation", () => {
    const spec: PropertySpec<number> = {
      name: "sample-config",
      seed: 1,
      arbitrary: fc.integer(),
      predicate() {},
    };

    expect(FAST_SAMPLES).toBe(100);
    expect(EXTENDED_SAMPLES).toBe(1000);
    expect(
      resolvePropertyOptions(spec, { numRuns: EXTENDED_SAMPLES }).numRuns
    ).toBe(1000);
    expect(
      resolvePropertyOptions(spec, { sampleTimeoutMs: 123 }).sampleTimeoutMs
    ).toBe(123);
  });

  it("honors extended and explicit sample-count environment settings", () => {
    const spec: PropertySpec<number> = {
      name: "env-config",
      seed: 1,
      arbitrary: fc.integer(),
      predicate() {},
    };

    withEnv({ CJ_PROPERTY_EXTENDED: "1", CJ_PROPERTY_RUNS: undefined }, () => {
      const options = resolvePropertyOptions(spec);

      expect(options.extended).toBe(true);
      expect(options.numRuns).toBe(1000);
    });

    withEnv({ CJ_PROPERTY_EXTENDED: "0", CJ_PROPERTY_RUNS: "7" }, () => {
      const options = resolvePropertyOptions(spec);

      expect(options.extended).toBe(false);
      expect(options.numRuns).toBe(7);
    });

    withEnv({ CJ_PROPERTY_EXTENDED: "maybe" }, () => {
      expect(() => resolvePropertyOptions(spec)).toThrow(
        /CJ_PROPERTY_EXTENDED/u
      );
    });

    for (const bad of ["0", "abc", "1.5", "-2"]) {
      withEnv(
        { CJ_PROPERTY_EXTENDED: undefined, CJ_PROPERTY_RUNS: bad },
        () => {
          expect(() => resolvePropertyOptions(spec)).toThrow(
            /CJ_PROPERTY_RUNS/u
          );
        }
      );
    }
  });

  it("exposes failure reports as serializable evidence", async () => {
    const report: PropertyFailureReport<number> = {
      property: "serializable",
      kind: "counterexample",
      seed: 7,
      shrinkPath: "0:0",
      hasCounterexample: true,
      counterexample: 3,
      counterexampleText: "3",
      options: {
        numRuns: 100,
        sampleTimeoutMs: 2_000,
        totalBudgetMs: 60_000,
        maxSkipsPerRun: 0,
        extended: false,
        seed: 7,
        artifactDirectory: null,
      },
      difference: "3 != 2",
      numRuns: 4,
      numShrinks: 1,
      numSkips: 0,
    };

    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("distinguishes non-finite numbers and negative zero in observable diffs", () => {
    expect(observableDiff("value", Number.NaN, null)).not.toBeNull();
    expect(
      observableDiff("value", Number.POSITIVE_INFINITY, null)
    ).not.toBeNull();
    expect(
      observableDiff("value", Number.NEGATIVE_INFINITY, null)
    ).not.toBeNull();
    expect(observableDiff("value", -0, 0)).not.toBeNull();
    expect(
      observableDiff("value", { x: Number.NaN }, { x: null })
    ).not.toBeNull();
    expect(observableDiff("value", Number.NaN, Number.NaN)).toBeNull();
    expect(observableDiff("value", -0, -0)).toBeNull();
  });

  it("distinguishes undefined, missing keys, sparse arrays and dates in observable diffs", () => {
    expect(observableDiff("value", undefined, null)).not.toBeNull();
    expect(observableDiff("value", { a: undefined }, {})).not.toBeNull();
    expect(
      observableDiff("value", { a: undefined }, { b: undefined })
    ).not.toBeNull();
    expect(observableDiff("value", [undefined], [null])).not.toBeNull();

    const sparse: unknown[] = [];

    sparse.length = 1;

    expect(observableDiff("value", sparse, [])).not.toBeNull();
    expect(observableDiff("value", new Date(1), new Date(2))).not.toBeNull();
    expect(observableDiff("value", { b: 1, a: 2 }, { a: 2, b: 1 })).toBeNull();
    expect(
      observableDiff("value", { a: undefined }, { a: undefined })
    ).toBeNull();
    expect(observableDiff("value", undefined, undefined)).toBeNull();
  });

  it("compares enumerable Map fields and rejects unsupported keys", () => {
    const map = Object.assign(new Map(), { x: 1, y: 2 });

    expect(
      observableDiff("map", map, Object.assign(new Map(), { y: 2, x: 1 }))
    ).toBeNull();
    expect(
      observableDiff("map", map, Object.assign(new Map(), { x: 2, y: 2 }))
    ).not.toBeNull();

    const unsupported = Object.assign(new Map(), { [Symbol("x")]: 1 });

    expect(observableDiff("map", unsupported, unsupported)).toContain(
      "unable to compare"
    );
  });

  it("preserves map, set, boxed and error contents in observable diffs", () => {
    expect(
      observableDiff("value", new Map([["a", 1]]), new Map([["a", 1]]))
    ).toBeNull();
    expect(
      observableDiff("value", new Map([["a", 1]]), new Map([["a", 2]]))
    ).not.toBeNull();
    expect(
      observableDiff("value", new Map([["a", 1]]), new Map([["b", 1]]))
    ).not.toBeNull();
    expect(
      observableDiff(
        "value",
        new Map([
          ["a", 1],
          ["b", 2],
        ]),
        new Map([
          ["b", 2],
          ["a", 1],
        ])
      )
    ).not.toBeNull();
    expect(observableDiff("value", new Set([1]), new Set([1]))).toBeNull();
    expect(observableDiff("value", new Set([1]), new Set([2]))).not.toBeNull();
    expect(observableDiff("value", new Map(), new Set())).not.toBeNull();
    expect(
      observableDiff(
        "value",
        Reflect.construct(Number, [1]),
        Reflect.construct(Number, [2])
      )
    ).not.toBeNull();
    expect(
      observableDiff(
        "value",
        Reflect.construct(String, ["a"]),
        Reflect.construct(String, ["b"])
      )
    ).not.toBeNull();
    expect(
      observableDiff(
        "value",
        Reflect.construct(Boolean, [true]),
        Reflect.construct(Boolean, [false])
      )
    ).not.toBeNull();
    expect(observableDiff("value", new Error("a"), new Error("a"))).toBeNull();
    expect(
      observableDiff("value", new Error("a"), new Error("b"))
    ).not.toBeNull();
    expect(
      observableDiff("value", new Error("a"), new TypeError("a"))
    ).not.toBeNull();
  });
});
