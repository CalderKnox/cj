import {
  INSIGHT_CAPABILITIES,
  INSIGHT_VERBS,
  validateInsightTaxonomy,
} from "@cj/analysis/insight-taxonomy.js";
import { describe, expect, it } from "vitest";

describe(String(INSIGHT_VERBS), () => {
  it("defines the eight insight verbs once", () => {
    expect(INSIGHT_VERBS.map((verb) => verb.id)).toEqual([
      "investigate",
      "explore",
      "analyze",
      "mine",
      "model",
      "verify",
      "deduce",
      "judge",
    ]);
  });
});

describe(String(INSIGHT_CAPABILITIES), () => {
  it("is a valid, acyclic MECE capability partition", () => {
    const result = validateInsightTaxonomy();

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("assigns every capability to exactly one verb", () => {
    const verbs = new Set(INSIGHT_VERBS.map((verb) => verb.id));
    const ids = new Set();

    for (const capability of INSIGHT_CAPABILITIES) {
      expect(verbs.has(capability.verb), capability.id).toBe(true);
      expect(ids.has(capability.id), capability.id).toBe(false);

      ids.add(capability.id);

      expect(capability.modules.length).toBeGreaterThan(0);
    }
  });

  it("uses every verb at least once", () => {
    const used = new Set(
      INSIGHT_CAPABILITIES.map((capability) => capability.verb)
    );

    for (const verb of INSIGHT_VERBS) {
      expect(used.has(verb.id), verb.id).toBe(true);
    }
  });

  it("keeps dependencies pointing at declared capabilities", () => {
    const ids = new Set(
      INSIGHT_CAPABILITIES.map((capability) => capability.id)
    );

    for (const capability of INSIGHT_CAPABILITIES) {
      for (const dependency of capability.dependsOn) {
        expect(ids.has(dependency), `${capability.id} -> ${dependency}`).toBe(
          true
        );
      }
    }
  });
});
