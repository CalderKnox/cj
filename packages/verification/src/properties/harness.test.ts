import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { PROPERTY_SEEDS } from "./generators.js";
import {
  EXTENDED_SAMPLES,
  FAST_SAMPLES,
  PropertyFailureError,
  replayProperty,
  resolvePropertyOptions,
  runMinimalCounterexample,
  runProperty,
} from "./harness.js";
import type { PropertyFailureReport, PropertySpec } from "./harness.js";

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

    try {
      const report = await expectPropertyFailure<number>(
        runProperty(spec, { numRuns: 100, artifactDirectory })
      );

      expect(report.property).toBe("harness-self-test");
      expect(report.kind).toBe("counterexample");
      expect(report.seed).toBe(PROPERTY_SEEDS.harnessSelfTest);
      expect(report.shrinkPath).toBeTruthy();
      expect(report.counterexample).toBe(6);
      expect(report.options.numRuns).toBe(100);
      expect(report.options.seed).toBe(PROPERTY_SEEDS.harnessSelfTest);
      expect(report.difference).toContain("value 6 > 5");
      expect(report.artifactPath).toBeTruthy();

      const artifactPath = report.artifactPath ?? "";
      const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));

      expect(artifact.seed).toBe(report.seed);
      expect(artifact.shrinkPath).toBe(report.shrinkPath);
      expect(artifact.counterexample).toBe(6);
      expect(artifact.options).toEqual(report.options);
      expect(artifact.difference).toBe(report.difference);

      const replay = await replayProperty(spec, report, { artifactDirectory });

      expect(replay.failed).toBe(true);
      expect(replay.seed).toBe(report.seed);
      expect(replay.shrinkPath).toBe(report.shrinkPath);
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

  it("reports skip-budget exhaustion explicitly", async () => {
    const spec: PropertySpec<number> = {
      name: "skip-self-test",
      seed: PROPERTY_SEEDS.harnessSelfTest + 2,
      arbitrary: fc.integer({ min: 0, max: 10 }),
      predicate() {
        fc.pre(false);
      },
    };
    const report = await expectPropertyFailure<number>(
      runProperty(spec, { numRuns: 1, maxSkipsPerRun: 1 })
    );

    expect(report.kind).toBe("too-many-skips");
    expect(report.counterexample).toBeNull();
    expect(report.difference).toMatch(/skip/u);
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

  it("exposes failure reports as serializable evidence", async () => {
    const report: PropertyFailureReport<number> = {
      property: "serializable",
      kind: "counterexample",
      seed: 7,
      shrinkPath: "0:0",
      counterexample: 3,
      options: {
        numRuns: 100,
        sampleTimeoutMs: 2_000,
        totalBudgetMs: 60_000,
        maxSkipsPerRun: 1,
        extended: false,
        seed: 7,
        artifactDirectory: null,
      },
      difference: "3 != 2",
      numRuns: 4,
      numShrinks: 1,
    };

    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });
});
