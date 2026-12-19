import { solveConstraints } from "@cj/analysis/constraints.js";
import { investigate } from "@cj/analysis/insight.js";
import { describe, it } from "vitest";

import {
  constraintObservationArbitrary,
  constraintObservationsFor,
  PROPERTY_SEEDS,
  publicDeductionArbitrary,
  renderPublicDeductionCase,
} from "./generators.js";
import type {
  ConstraintObservationCase,
  PublicDeductionCase,
} from "./generators.js";
import { propertyRequire, runProperty, safeStringify } from "./harness.js";

function checkConstraintObservationCase(input: ConstraintObservationCase) {
  const constraints = constraintObservationsFor(input);
  const options = {
    collectionTruncated: input.collectionTruncated,
    maxDeductions: input.maxDeductions,
  };
  const solved = solveConstraints(constraints, options);
  const reversed = solveConstraints([...constraints].reverse(), options);
  const label = JSON.stringify(input);

  propertyRequire(
    safeStringify(solved) === safeStringify(reversed),
    `observation order changed solver result for ${label}: ${safeStringify(solved)} != ${safeStringify(reversed)}`
  );
  propertyRequire(
    solved.deductions.length <= input.maxDeductions,
    `deductions exceeded maxDeductions for ${label}: ${safeStringify(solved.deductions)}`
  );
  propertyRequire(
    solved.stats.deductions === solved.deductions.length,
    `stats.deductions mismatch for ${label}: ${safeStringify(solved.stats)}`
  );
  propertyRequire(
    solved.stats.collectionComplete === !input.collectionTruncated,
    `stats.collectionComplete mismatch for ${label}: ${safeStringify(solved.stats)}`
  );

  if (input.collectionTruncated) {
    propertyRequire(
      solved.collectionTruncated === true &&
        solved.stats.collectionComplete === false,
      `truncated collection must be reported as incomplete for ${label}: ${safeStringify(solved)}`
    );
    propertyRequire(
      solved.complete === false,
      `truncated collection must not report a complete solution for ${label}: ${safeStringify(solved)}`
    );
    propertyRequire(
      solved.limitations.includes("constraints-collection-incomplete"),
      `truncated collection must disclose limitation for ${label}: ${safeStringify(solved.limitations)}`
    );
    propertyRequire(
      solved.deductions.length === 0,
      `collection truncated must not produce global deductions for ${label}: ${safeStringify(solved.deductions)}`
    );
    return;
  }

  if (input.unknownPosition !== "none") {
    propertyRequire(
      solved.deductions.length === 0,
      `unknown observation must suppress deductions for ${label}: ${safeStringify(solved.deductions)}`
    );
    return;
  }

  const uniqueValues = new Set(input.values);

  if (uniqueValues.size > 1) {
    propertyRequire(
      !solved.deductions.some((entry) => entry.kind === "value"),
      `disagreeing observations must not derive a value for ${label}: ${safeStringify(solved.deductions)}`
    );
    return;
  }

  const expectedValue = input.values[0];

  propertyRequire(
    expectedValue !== undefined,
    `generator must emit at least one observation for ${label}`
  );

  const valueDeduction = solved.deductions.find(
    (entry) => entry.kind === "value"
  );

  propertyRequire(
    valueDeduction !== undefined,
    `complete agreeing observations must derive a value for ${label}: ${safeStringify(solved.deductions)}`
  );
  propertyRequire(
    valueDeduction.value === expectedValue,
    `derived value mismatch for ${label}: expected ${String(expectedValue)}, got ${String(valueDeduction.value)}`
  );

  const expectedTruncated = input.maxDeductions < 2;

  propertyRequire(
    solved.truncated === expectedTruncated,
    `deduction output budget flag mismatch for ${label}: ${safeStringify(solved)}`
  );

  if (expectedTruncated) {
    propertyRequire(
      solved.complete === false,
      `deduction output budget must not report a complete solution for ${label}: ${safeStringify(solved)}`
    );
    propertyRequire(
      solved.limitations.includes("constraints-deduction-budget"),
      `deduction output budget must be disclosed for ${label}: ${safeStringify(solved.limitations)}`
    );
  } else {
    propertyRequire(
      solved.complete === true,
      `complete agreeing observations must remain complete for ${label}: ${safeStringify(solved)}`
    );
  }
}

function checkPublicDeductionCase(input: PublicDeductionCase) {
  const source = renderPublicDeductionCase(input);
  const report = investigate(source, {
    insight: {
      maxConstraints: input.maxConstraints,
      maxDeductions: input.maxDeductions,
    },
  });
  const full = investigate(source, {
    insight: { maxConstraints: 1000, maxDeductions: 1000 },
  });
  const label = `${JSON.stringify(input)}\nsource: ${source}`;
  const statsIncomplete = report.model.constraints.collectionComplete === false;
  const limitationIncomplete = report.limitations.includes(
    "constraints-collection-incomplete"
  );

  propertyRequire(
    statsIncomplete === limitationIncomplete,
    `constraint collection completeness must agree between stats and limitations: stats=${String(statsIncomplete)} limitation=${String(limitationIncomplete)}: ${label} ${safeStringify(report.limitations)}`
  );
  propertyRequire(
    report.model.constraints.deductions === report.deductions.length,
    `report constraint deduction stats mismatch: ${label} ${safeStringify(report.model.constraints)} got ${String(report.deductions.length)}`
  );
  propertyRequire(
    report.deductions.length <= input.maxDeductions,
    `report deductions exceeded maxDeductions: ${label} got ${safeStringify(report.deductions)}`
  );

  if (statsIncomplete) {
    propertyRequire(
      report.limitations.includes("constraints-collection-incomplete"),
      `incomplete collection must disclose limitation: ${label} ${safeStringify(report.limitations)}`
    );
    propertyRequire(
      report.deductions.length === 0,
      `incomplete collection must expose no global deductions: ${label} got ${safeStringify(report.deductions)}`
    );
    return;
  }

  if (report.limitations.includes("constraints-deduction-budget")) {
    propertyRequire(
      report.deductions.length > 0,
      `deduction output cap must retain a reliable subset: ${label}`
    );

    for (const deduction of report.deductions) {
      propertyRequire(
        full.deductions.some(
          (entry) => safeStringify(entry) === safeStringify(deduction)
        ),
        `budgeted deduction must come from full solution: ${label} ${safeStringify(deduction)}`
      );
    }
  } else {
    propertyRequire(
      safeStringify(report.deductions) === safeStringify(full.deductions),
      `complete collection must match full deductions: ${label} ${safeStringify(report.deductions)} != ${safeStringify(full.deductions)}`
    );
  }

  if (
    input.programKind === "const" &&
    !report.limitations.includes("constraints-deduction-budget")
  ) {
    propertyRequire(
      report.deductions.some(
        (entry) => entry.kind === "value" && entry.value === input.constant
      ),
      `complete constant input must keep value deduction: ${label} got ${safeStringify(report.deductions)}`
    );
  }

  if (
    input.programKind === "conditional" &&
    input.constant !== input.secondConstant
  ) {
    propertyRequire(
      full.deductions.some((entry) => entry.kind === "range"),
      `conditional range inference must remain available: ${label} got ${safeStringify(full.deductions)}`
    );
  }
}

describe("property: conservative deductions under truncation", () => {
  it("emits no global deductions when constraint collection was truncated", async () => {
    await runProperty({
      name: "truncation-deductions",
      seed: PROPERTY_SEEDS.truncationDeductions,
      arbitrary: constraintObservationArbitrary,
      sampleTimeoutMs: 1_000,
      predicate: checkConstraintObservationCase,
    });
  }, 60_000);

  it("keeps public investigate() deductions conservative at budget boundaries", async () => {
    await runProperty({
      name: "public-deductions",
      seed: PROPERTY_SEEDS.publicDeductions,
      arbitrary: publicDeductionArbitrary,
      sampleTimeoutMs: 5_000,
      totalBudgetMs: 90_000,
      predicate: checkPublicDeductionCase,
    });
  }, 120_000);
});
