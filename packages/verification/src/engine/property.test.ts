import {
  buildEnvironmentSource,
  hashJson,
  mulberry32,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { withSandbox } from "./sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000 };

function performanceOf(value: DecodedValue) {
  if (typeof value !== "number") {
    throw new TypeError("expected a numeric performance reading");
  }

  return value;
}

describe("property-based engine invariants", () => {
  it("mulberry32 is deterministic and stays in [0, 1)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 0xff_ff_ff_ff }),
        fc.array(fc.nat({ max: 64 }), { maxLength: 32 }),
        (seed, drawCounts) => {
          const first = mulberry32(seed);
          const second = mulberry32(seed);

          for (const draws of drawCounts) {
            for (let index = 0; index <= draws; index++) {
              const sample = first();

              expect(sample).toBe(second());
              expect(sample).toBeGreaterThanOrEqual(0);
              expect(sample).toBeLessThan(1);
            }
          }
        }
      ),
      { numRuns: 80 }
    );
  });

  it("normalizeLimits is idempotent and clamps to integers", () => {
    fc.assert(
      fc.property(
        fc.record(
          {
            timeoutMs: fc.integer({ min: 1, max: 1_000_000 }),
            memoryLimitBytes: fc.integer({ min: 0, max: 1_000_000_000 }),
            maxResultDepth: fc.integer({ min: 1, max: 100 }),
            maxResultEntries: fc.integer({ min: 1, max: 100_000 }),
          },
          { requiredKeys: [] }
        ),
        (input) => {
          const once = normalizeLimits(input);
          const twice = normalizeLimits(once);

          expect(twice).toEqual(once);

          for (const value of Object.values(once)) {
            expect(Number.isInteger(value)).toBe(true);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it("hashJson is invariant under object key order", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), fc.integer()),
        (dictionary) => {
          const reversed: Record<string, number> = {};

          for (const key of Object.keys(dictionary).reverse()) {
            const value = dictionary[key];

            if (value !== undefined) {
              reversed[key] = value;
            }
          }

          expect(hashJson(reversed)).toBe(hashJson(dictionary));
        }
      ),
      { numRuns: 80 }
    );
  });

  it("environment source depends on the resolved seed and ignores ambient state", () => {
    const limits = normalizeLimits(LIMITS);
    const baselineSeed = 7;
    const baseline = buildEnvironmentSource(
      resolveConfig({ seed: baselineSeed }),
      limits
    );

    expect(
      baseline.startsWith('(function () {\n"use strict";\nvar __cj_config = ')
    ).toBe(true);
    expect(baseline.endsWith("\n})();")).toBe(true);
    expect(baseline).toContain(`"seed":${baselineSeed}`);
    expect(baseline).toContain('"profile":"chrome-120-macos"');
    expect(baseline).not.toContain("__MULBERRY_SOURCE__");

    const ambientKeys = [
      "CJ_PROVENANCE",
      "CJ_ENVIRONMENT_PROVENANCE",
      "CJ_SEED",
      "CJ_PROFILE",
      "CJ_CONFIG",
      "CI",
      "GITHUB_SHA",
      "NODE_ENV",
      "TZ",
    ] as const;
    const previous = new Map<string, string | undefined>(
      ambientKeys.map((key) => [key, process.env[key]])
    );

    try {
      for (const key of ambientKeys) {
        process.env[key] = `ambient-${key.toLowerCase()}`;
      }

      const underAmbientEnv = buildEnvironmentSource(
        resolveConfig({ seed: baselineSeed }),
        limits
      );

      expect(underAmbientEnv).toBe(baseline);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = value;
        }
      }
    }

    expect(
      buildEnvironmentSource(resolveConfig({ seed: baselineSeed }), limits)
    ).toBe(baseline);

    const seedOne = buildEnvironmentSource(resolveConfig({ seed: 1 }), limits);
    const seedTwo = buildEnvironmentSource(resolveConfig({ seed: 2 }), limits);

    expect(seedOne).toContain('"seed":1');
    expect(seedTwo).toContain('"seed":2');
    expect(seedTwo).not.toBe(seedOne);

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xff_ff_ff_ff }), (seed) => {
        const source = buildEnvironmentSource(resolveConfig({ seed }), limits);
        const otherSeed = (seed + 1) >>> 0;
        const other = buildEnvironmentSource(
          resolveConfig({ seed: otherSeed }),
          limits
        );

        expect(source).toContain(`"seed":${seed}`);
        expect(other).toContain(`"seed":${otherSeed}`);
        expect(other).not.toBe(source);
      }),
      { numRuns: 20 }
    );
  });

  it("virtual clock is monotonic for arbitrary advance sequences", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const random = mulberry32(0xc0_ff_ee);
      let elapsed = 0;
      let previousWall = sandbox.now();
      let previousPerformance = performanceOf(
        sandbox.evaluate("performance.now()").value
      );

      for (let index = 0; index < 60; index++) {
        const delta = Math.floor(random() * 500);
        sandbox.advance(delta);
        elapsed += delta;

        const wall = sandbox.now();
        const performanceNow = performanceOf(
          sandbox.evaluate("performance.now()").value
        );

        expect(wall).toBe(previousWall + delta);
        expect(performanceNow).toBe(previousPerformance + delta);

        previousWall = wall;
        previousPerformance = performanceNow;
      }

      const clock = sandbox.config.clock;

      if (!clock) {
        throw new Error("expected a resolved clock config");
      }

      // SAFETY: the resolved config carries `startEpochMs` at runtime; the
      // public `RuntimeConfigView` narrows the clock shape to `mode`.
      const startEpochMs = (clock as { startEpochMs: number }).startEpochMs;

      expect(sandbox.now()).toBe(startEpochMs + elapsed);
    });
  });
});
