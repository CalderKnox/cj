import { restoreProgram } from "@cj/restore";
import { collectCandidates } from "@cj/restore/verified-reduction.js";
import { describe, expect, it } from "vitest";

const CODE = `
  function pick(flag) {
    if (flag) { return 1; }
    return 2;
  }
`;

describe("restore insight evidence", () => {
  it("attaches read-only insight evidence to the rebuild audit", async () => {
    const result = await restoreProgram(CODE, {
      insight: true,
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence.status).toBe("equivalent");

    const rebuild = result.audit.rebuild;

    expect(rebuild).not.toBeNull();

    if (rebuild === null) {
      throw new Error("verified restore must carry a rebuild view");
    }

    expect(rebuild.insight).toMatchObject({
      schemaVersion: 1,
      engine: "cj-restore-evidence",
    });

    const insight = rebuild.insight;

    if (insight === undefined || !("candidates" in insight)) {
      throw new Error("expected full insight evidence with candidates");
    }

    expect(insight.candidates).toBeTypeOf("object");
  });

  it("ranks reduction candidates with insight evidence", () => {
    const code = `
      function used() { return 1; }
      function orphan() { return 2; }
    `;
    const plain = collectCandidates(code, {
      reduction: { minBodyBytes: 1 },
    });
    const ranked = collectCandidates(code, {
      reduction: { minBodyBytes: 1 },
      evidence: {
        candidates: {
          unreachableFunctions: [{ name: "orphan" }],
        },
      },
    });

    expect(plain.length).toBeGreaterThan(1);

    const [firstRanked] = ranked;

    if (firstRanked === undefined) {
      throw new Error("expected ranked candidates");
    }

    expect(firstRanked.label).toBe("orphan");
  });
});
