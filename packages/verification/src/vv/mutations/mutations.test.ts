import { describe, expect, it } from "vitest";

import { TARGETED_MUTATIONS } from "./catalog.js";
import { formatMutationReport, runMutationSuite } from "./harness.js";

const SUITE_TIMEOUT_MS = 300_000;

describe("WP11 targeted mutation verification", () => {
  it(
    "detects all six first-batch non-equivalent mutations in isolated workspaces",
    () => {
      const results = runMutationSuite(TARGETED_MUTATIONS, {
        repoRoot: process.cwd(),
      });

      expect(results.map((result) => result.id)).toEqual(
        TARGETED_MUTATIONS.map((mutation) => mutation.id)
      );

      for (const result of results) {
        expect(result.original.kind, result.diagnostic).toBe("passed");
        expect(
          result.original.executedTests,
          result.diagnostic
        ).toBeGreaterThan(0);
        expect(result.detected, result.diagnostic).toBe(true);
        expect(result.mutant.kind, result.diagnostic).toBe("assertion-failed");
        expect(result.mutant.executedTests, result.diagnostic).toBeGreaterThan(
          0
        );
        expect(result.mutant.fileErrors, result.diagnostic).toEqual([]);
      }

      expect(results.filter((result) => result.detected)).toHaveLength(6);
      expect(results.map(formatMutationReport).join("\n")).toContain(
        TARGETED_MUTATIONS[0]?.id ?? ""
      );
    },
    SUITE_TIMEOUT_MS
  );
});
